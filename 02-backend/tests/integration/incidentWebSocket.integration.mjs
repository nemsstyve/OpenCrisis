import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const require = createRequire(import.meta.url);
const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;
const url = process.env.DATABASE_URL;

if (
  !dist ||
  process.env.OPENCRISIS_INTEGRATION_TEST !== '1' ||
  process.env.OPENCRISIS_HTTP_TEST_ISOLATED !== '1' ||
  !url ||
  new URL(url).hostname !== 'ci-postgres' ||
  new URL(url).pathname !== '/opencrisis_ci' ||
  process.env.REDIS_URL !== 'redis://ci-redis:6379'
) {
  throw new Error('Laboratoire WebSocket isole obligatoire');
}

const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { pubsub, TOPICS } = require(path.join(dist, 'pubsub.js'));

const prisma = new PrismaClient();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startBackend(port) {
  const child = spawn(
    process.execPath,
    [path.join(dist, 'server.js')],
    {
      cwd: path.dirname(dist),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        CORS_ORIGIN: 'http://localhost:5173',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', data => {
      logs = (logs + data.toString()).slice(-8000);
    });
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`Backend arrete : ${logs}`);
    }

    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/health`,
        { signal: AbortSignal.timeout(1000) },
      );
      if (response.ok) return child;
    } catch {
      // Attendre uniquement le demarrage du serveur isole.
    }

    await sleep(100);
  }

  child.kill('SIGTERM');
  throw new Error(`Demarrage backend impossible : ${logs}`);
}

function websocketMessages(ws) {
  const queue = [];
  const waiters = [];

  ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    const waiter = waiters.shift();

    if (waiter) waiter(message);
    else queue.push(message);
  });

  async function next(timeout = 5000) {
    if (queue.length) return queue.shift();

    return Promise.race([
      new Promise(resolve => waiters.push(resolve)),
      sleep(timeout).then(() => {
        throw new Error('Timeout WebSocket sans message');
      }),
    ]);
  }

  return { next };
}

test(
  'WebSocket reel : connexion MFA et evenement du tenant',
  { timeout: 45000 },
  async () => {
    const tenantId = randomUUID();
    const foreignTenantId = randomUUID();
    const userId = randomUUID();

    let backend;
    let ws;
    let sessionId;
    let roleId;

    try {
      await prisma.tenant.createMany({
        data: [
          {
            id: tenantId,
            name: 'WS integration A',
            slug: `ws-a-${tenantId}`,
            mfaRequired: true,
          },
          {
            id: foreignTenantId,
            name: 'WS integration B',
            slug: `ws-b-${foreignTenantId}`,
          },
        ],
      });

      const user = await prisma.user.create({
        data: {
          id: userId,
          tenantId,
          email: `ws-${userId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'Test',
          lastName: 'WebSocket',
          isActive: true,
          mustChangePassword: false,
        },
      });

      const role = await prisma.role.create({
        data: {
          tenantId,
          name: `ws-reader-${randomUUID()}`,
          isSystem: false,
        },
      });
      roleId = role.id;

      const permission = await prisma.permission.upsert({
        where: {
          resource_action: {
            resource: 'DASHBOARD',
            action: 'READ',
          },
        },
        update: {},
        create: {
          resource: 'DASHBOARD',
          action: 'READ',
        },
      });

      await prisma.roleAssignment.create({
        data: { userId, roleId },
      });
      await prisma.rolePermission.create({
        data: { roleId, permissionId: permission.id },
      });

      const enabledAt = new Date(Date.now() - 60000);

      await prisma.totpCredential.create({
        data: { userId, enabledAt },
      });

      const session = await prisma.authSession.create({
        data: {
          userId,
          expiresAt: new Date(Date.now() + 3600000),
          mfaVerifiedAt: new Date(),
        },
      });
      sessionId = session.id;

      assert.ok(session.mfaVerifiedAt >= enabledAt);

      const token = jwt.sign(
        {
          userId,
          email: user.email,
          sessionVersion: user.sessionVersion,
          sessionId,
        },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '15m' },
      );

      const port = await freePort();
      backend = await startBackend(port);

      ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/graphql`,
        'graphql-transport-ws',
      );

      const messages = websocketMessages(ws);

      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      ws.send(JSON.stringify({
        type: 'connection_init',
        payload: { Authorization: `Bearer ${token}` },
      }));

      const ack = await messages.next();
      assert.equal(ack.type, 'connection_ack');

      // WS_MFA_INITIAL_DENIAL_NEGATIVE
      // Le JWT reste valide, mais la session
      // ne possede aucune preuve MFA.
      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: null },
      });

      ws.send(JSON.stringify({
        id: 'incident-mfa-initial-denied',
        type: 'subscribe',
        payload: {
          query: 'subscription { incidentCreated { id name } }',
        },
      }));

      const initialDenial = await messages.next();

      assert.equal(
        initialDenial.id,
        'incident-mfa-initial-denied',
      );

      assert.ok(
        initialDenial.type === 'error' ||
          initialDenial.type === 'next',
        'Type de refus WebSocket inattendu : ' +
          JSON.stringify(initialDenial),
      );

      const initialErrors =
        initialDenial.type === 'error'
          ? initialDenial.payload
          : initialDenial.payload?.errors;

      assert.ok(
        Array.isArray(initialErrors),
        'Erreurs GraphQL attendues',
      );

      assert.ok(
        initialErrors.some(
          error => error.extensions?.code === 'MFA_REQUIRED',
        ),
        'Code MFA_REQUIRED absent : ' +
          JSON.stringify(initialDenial),
      );

      assert.equal(
        initialDenial.payload?.data?.incidentCreated,
        undefined,
        'SECURITE : donnees incident exposees sans MFA',
      );

      // WS_MFA_INITIAL_DENIAL_COMPLETE
      // Le refus initial a produit une erreur MFA.
      // Consommer ensuite la cloture de cette operation
      // avant de demarrer un nouvel abonnement.
      const initialDenialComplete = await messages.next();

      assert.equal(
        initialDenialComplete.id,
        'incident-mfa-initial-denied',
        'Identifiant de cloture MFA inattendu : ' +
          JSON.stringify(initialDenialComplete),
      );

      assert.equal(
        initialDenialComplete.type,
        'complete',
        'Cloture du refus MFA attendue : ' +
          JSON.stringify(initialDenialComplete),
      );

      assert.equal(
        initialDenialComplete.payload,
        undefined,
        'SECURITE : donnees presentes dans la cloture MFA',
      );

      console.log(
        'PASS : abonnement initial refuse sans preuve MFA',
      );

      console.log(
        'PASS : cloture du refus MFA consommee sans fuite',
      );

      // Restaurer la preuve sur la session de test.
      // Le meme JWT sera ensuite utilise.
      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: new Date() },
      });

      ws.send(JSON.stringify({
        id: 'incident-subscription',
        type: 'subscribe',
        payload: {
          query: 'subscription { incidentCreated { id name } }',
        },
      }));

      // Attendre l'enregistrement de l'abonnement Redis.
      await sleep(500);

      const incidentId = randomUUID();

      const foreignFixtureUserId = randomUUID();

      await prisma.user.create({
        data: {
          id: foreignFixtureUserId,
          tenantId: foreignTenantId,
          email: `${foreignFixtureUserId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'CI',
          lastName: 'Foreign',
          isActive: true,
          mustChangePassword: false,
        },
      });



      await prisma.incident.create({
        data: {
          id: incidentId,
          tenantId: tenantId,
          name: 'Evenement WebSocket autorise A',
          createdById: userId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: incidentId,
          name: 'Evenement WebSocket autorise A',
          tenantId,
          createdById: userId,
        },
      });

      const received = await messages.next();

      assert.equal(
        received.type,
        'next',
        JSON.stringify(received),
      );

      assert.equal(
        received.payload?.data?.incidentCreated?.id,
        incidentId,
        JSON.stringify(received),
      );

      console.log(
        'PASS : evenement GraphQL WebSocket recu avec MFA valide',
      );

      // WS_TENANT_ISOLATION_NEGATIVE
      // Un abonnement du tenant A ne doit jamais
      // recevoir un evenement appartenant au tenant B.
      const foreignIncidentId = randomUUID();
      const secondOwnIncidentId = randomUUID();


      await prisma.incident.create({
        data: {
          id: foreignIncidentId,
          tenantId: foreignTenantId,
          name: 'Evenement prive du tenant B',
          createdById: foreignFixtureUserId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: foreignIncidentId,
          name: 'Evenement prive du tenant B',
          tenantId: foreignTenantId,
          createdById: foreignFixtureUserId,
        },
      });

      // Publier ensuite un evenement autorise.
      // Si B fuit, il sera recu avant celui de A.

      await prisma.incident.create({
        data: {
          id: secondOwnIncidentId,
          tenantId: tenantId,
          name: 'Second evenement autorise du tenant A',
          createdById: userId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: secondOwnIncidentId,
          name: 'Second evenement autorise du tenant A',
          tenantId,
          createdById: userId,
        },
      });

      const isolatedMessage = await messages.next();

      assert.equal(
        isolatedMessage.type,
        'next',
        JSON.stringify(isolatedMessage),
      );

      assert.equal(
        isolatedMessage.payload?.data?.incidentCreated?.id,
        secondOwnIncidentId,
        'FUITE INTER-TENANT : evenement inattendu',
      );

      assert.notEqual(
        isolatedMessage.payload?.data?.incidentCreated?.id,
        foreignIncidentId,
      );

      console.log(
        'PASS : evenement B filtre, evenement A recu',
      );

      // WS_MFA_PROOF_REMOVAL_NEGATIVE
      // Le JWT reste valide : seule la preuve MFA
      // de la session est retiree.
      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: null },
      });

      const deniedMfaEventId = randomUUID();


      await prisma.incident.create({
        data: {
          id: deniedMfaEventId,
          tenantId: tenantId,
          name: 'Evenement interdit sans preuve MFA',
          createdById: userId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: deniedMfaEventId,
          name: 'Evenement interdit sans preuve MFA',
          tenantId,
          createdById: userId,
        },
      });

      const afterMfaRemoval = await messages.next();

      assert.equal(
        afterMfaRemoval.type,
        'complete',
        'SECURITE : evenement transmis sans MFA : ' +
          JSON.stringify(afterMfaRemoval),
      );

      assert.equal(
        afterMfaRemoval.id,
        'incident-subscription',
      );

      console.log(
        'PASS : retrait MFA, abonnement termine sans fuite',
      );

      // Restaurer la preuve MFA uniquement dans
      // la session fictive du laboratoire.
      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: new Date() },
      });

      // Un nouvel abonnement est indispensable :
      // le precedent a ete termine par le serveur.
      const renewedSubscriptionId = 'incident-subscription-renewed';

      ws.send(JSON.stringify({
        id: renewedSubscriptionId,
        type: 'subscribe',
        payload: {
          query: 'subscription { incidentCreated { id name } }',
        },
      }));

      await sleep(500);

      const renewedEventId = randomUUID();


      await prisma.incident.create({
        data: {
          id: renewedEventId,
          tenantId: tenantId,
          name: 'Evenement autorise apres nouveau MFA',
          createdById: userId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: renewedEventId,
          name: 'Evenement autorise apres nouveau MFA',
          tenantId,
          createdById: userId,
        },
      });

      const renewedMessage = await messages.next();

      assert.equal(
        renewedMessage.type,
        'next',
        JSON.stringify(renewedMessage),
      );

      assert.equal(
        renewedMessage.id,
        renewedSubscriptionId,
      );

      assert.equal(
        renewedMessage.payload?.data?.incidentCreated?.id,
        renewedEventId,
        JSON.stringify(renewedMessage),
      );

      console.log(
        'PASS : nouvel abonnement autorise avec MFA restaure',
      );

      // WS_SESSION_REVOCATION_NEGATIVE
      // La connexion reste ouverte pendant la revocation.
      // Aucun evenement ulterieur ne doit etre diffuse.
      await prisma.authSession.update({
        where: { id: sessionId },
        data: { revokedAt: new Date() },
      });

      const revokedSessionEventId = randomUUID();


      await prisma.incident.create({
        data: {
          id: revokedSessionEventId,
          tenantId: tenantId,
          name: 'Evenement interdit apres revocation',
          createdById: userId,
        },
      });

      await pubsub.publish(TOPICS.INCIDENT_CREATED, {
        incidentCreated: {
          id: revokedSessionEventId,
          name: 'Evenement interdit apres revocation',
          tenantId,
          createdById: userId,
        },
      });

      // authorizedIterator doit arreter le flux
      // apres la nouvelle verification de session.
      const afterRevocation = await messages.next();

      assert.equal(
        afterRevocation.type,
        'complete',
        'SECURITE : abonnement non termine apres revocation : ' +
          JSON.stringify(afterRevocation),
      );

      assert.equal(
        afterRevocation.id,
        renewedSubscriptionId,
      );

      console.log(
        'PASS : session revoquee, abonnement termine sans fuite',
      );
    } finally {
      if (ws) ws.terminate();

      if (backend) {
        const exited = new Promise(resolve => {
          if (backend.exitCode !== null) resolve();
          else backend.once('exit', resolve);
        });

        backend.kill('SIGTERM');

        const stopped = await Promise.race([
          exited.then(() => true),
          sleep(5000).then(() => false),
        ]);

        if (!stopped) {
          backend.kill('SIGKILL');
          await exited;
        }
      }

      if (roleId) {
        await prisma.roleAssignment.deleteMany({ where: { userId } });
        await prisma.rolePermission.deleteMany({ where: { roleId } });
        await prisma.role.delete({ where: { id: roleId } });
      }

      if (sessionId) {
        await prisma.authSession.deleteMany({
          where: { id: sessionId },
        });
      }

      await prisma.totpCredential.deleteMany({ where: { userId } });
      await prisma.incident.deleteMany({
        where: {
          tenantId: { in: [tenantId, foreignTenantId] },
        },
      });

      await prisma.user.deleteMany({
        where: {
          tenantId: { in: [tenantId, foreignTenantId] },
        },
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantId, foreignTenantId] } },
      });

      await pubsub.close();
      await prisma.$disconnect();
    }
  },
);
