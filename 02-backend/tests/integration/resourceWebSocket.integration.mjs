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
  'WebSocket reel : suppression logique et revalidation des ressources',
  { timeout: 45000 },
  async () => {
    const tenantId = randomUUID();
    const foreignTenantId = randomUUID();
    const userId = randomUUID();

    let backend;
    let ws;
    let sessionId;
    let roleId;
    let incidentId;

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

      const documentPermission = await prisma.permission.upsert({
        where: {
          resource_action: {
            resource: 'DOCUMENTS',
            action: 'READ',
          },
        },
        update: {},
        create: {
          resource: 'DOCUMENTS',
          action: 'READ',
        },
      });

      await prisma.rolePermission.create({
        data: {
          roleId,
          permissionId: documentPermission.id,
        },
      });

      const incident = await prisma.incident.create({
        data: {
          tenantId,
          name: 'WS resource integration',
          createdById: userId,
        },
      });

      incidentId = incident.id;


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

      // WS_RESOURCE_SOFT_DELETE

      const Redis = require('ioredis');
      const redisCheck = new Redis(process.env.REDIS_URL);

      const scenarios = [
        {
          id: 'resource-status',
          field: 'incidentStatusChanged',
          topic: TOPICS.INCIDENT_STATUS_CHANGED(incidentId),
          query: `
            subscription TestResource($incidentId: ID!) {
              incidentStatusChanged(incidentId: $incidentId) {
                id
              }
            }
          `,
          eventId: incidentId,
        },
        {
          id: 'resource-document',
          field: 'documentUploaded',
          topic: TOPICS.DOCUMENT_UPLOADED(incidentId),
          query: `
            subscription TestResource($incidentId: ID!) {
              documentUploaded(incidentId: $incidentId) {
                id
              }
            }
          `,
          eventId: randomUUID(),
        },
      ];

      async function waitForSubscriber(topic) {
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await redisCheck.pubsub('NUMSUB', topic);

          if (Number(result[1]) > 0) return;

          await sleep(50);
        }

        throw new Error(
          'Abonnement Redis absent : ' + topic,
        );
      }

      for (const item of scenarios) {
        if (item.field !== 'documentUploaded') continue;

        await prisma.document.create({
          data: {
            id: item.eventId,
            tenantId,
            incidentId,
            uploadedById: userId,
            name: 'CI document fixture',
            filePath: '/app/uploads/fixture-' + item.eventId,
            mimeType: 'text/plain',
            sizeBytes: 1,
            category: 'OTHER',
          },
        });
      }

      async function publishEvent(item) {
        await pubsub.publish(item.topic, {
          [item.field]: {
            id: item.eventId,
            tenantId,
            incidentId,
            name: 'Evenement synthetique de test',
          },
        });
      }

      try {
        for (const item of scenarios) {
          ws.send(JSON.stringify({
            id: item.id,
            type: 'subscribe',
            payload: {
              query: item.query,
              variables: { incidentId },
            },
          }));

          await waitForSubscriber(item.topic);

          await publishEvent(item);

          const positive = await messages.next();

          assert.equal(positive.type, 'next');
          assert.equal(positive.id, item.id);

          assert.ok(
            !positive.payload?.errors,
            JSON.stringify(positive.payload?.errors),
          );

          assert.equal(
            positive.payload?.data?.[item.field]?.id,
            item.eventId,
          );

          console.log(
            'PASS : reception autorisee ' + item.field,
          );
        }

        await prisma.incident.update({
          where: { id: incidentId },
          data: { deletedAt: new Date() },
        });

        const deleted = await prisma.incident.findUnique({
          where: { id: incidentId },
          select: { deletedAt: true },
        });

        assert.ok(deleted?.deletedAt);

        console.log('PASS : suppression logique confirmee');

        for (const item of scenarios) {
          await publishEvent(item);
        }

        const failures = [];
        const received = new Map();

        for (let index = 0; index < scenarios.length; index++) {
          const message = await messages.next();

          assert.ok(
            scenarios.some(item => item.id === message.id),
            'Message inattendu : ' + JSON.stringify(message),
          );

          assert.ok(
            !received.has(message.id),
            'Message duplique : ' + message.id,
          );

          received.set(message.id, message);
        }

        for (const item of scenarios) {
          const message = received.get(item.id);

          if (
            message?.type !== 'complete' ||
            message?.payload !== undefined
          ) {
            failures.push(item.field);

            console.error(
              'FAIL SECURITE : ' + item.field +
              ' apres suppression : ' +
              JSON.stringify(message),
            );
          } else {
            console.log(
              'PASS : flux ferme sans donnees ' + item.field,
            );
          }
        }

        assert.deepEqual(
          failures,
          [],
          'Abonnements non fermes apres suppression logique',
        );
      } finally {
        redisCheck.disconnect();
      }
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

      if (incidentId) {
        await prisma.document.deleteMany({
          where: { incidentId, tenantId },
        });

        await prisma.incident.deleteMany({
          where: { id: incidentId, tenantId },
        });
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
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantId, foreignTenantId] } },
      });

      await pubsub.close();
      await prisma.$disconnect();
    }
  },
);
