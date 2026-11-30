import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const require = createRequire(import.meta.url);
const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;
const databaseUrl = process.env.DATABASE_URL;

if (
  !dist ||
  process.env.OPENCRISIS_INTEGRATION_TEST !== '1' ||
  process.env.OPENCRISIS_HTTP_TEST_ISOLATED !== '1' ||
  !databaseUrl ||
  new URL(databaseUrl).hostname !== 'ci-postgres' ||
  process.env.REDIS_URL !== 'redis://ci-redis:6379' ||
  new URL(databaseUrl).pathname !== '/opencrisis_ci' ||
  !process.env.JWT_SECRET
) {
  throw new Error('Laboratoire Apollo isole obligatoire');
}

const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const prisma = new PrismaClient();

async function getFreePort() {
  const server = net.createServer();

  await new Promise(resolve =>
    server.listen(0, '127.0.0.1', resolve)
  );

  const port = server.address().port;

  await new Promise(resolve => server.close(resolve));

  return port;
}

function startBackend(port) {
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
    }
  );

  let logs = '';

  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      logs = (logs + chunk.toString()).slice(-12000);
    });
  }

  return { child, getLogs: () => logs };
}

async function waitForHealth(baseUrl, child, getLogs) {
  const deadline = Date.now() + 15000;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        'Backend arrete pendant le demarrage:\n' + getLogs()
      );
    }

    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(1000),
      });

      if (response.ok) {
        const body = await response.json();

        assert.equal(body.status, 'ok');
        assert.equal(body.service, 'opencrisis-backend');

        return;
      }
    } catch {
      // Le serveur est encore en cours de demarrage.
    }

    await new Promise(resolve => setTimeout(resolve, 150));
  }

  throw new Error(
    'Backend non disponible apres demarrage:\n' + getLogs()
  );
}

async function stopBackend(child) {
  if (child.exitCode !== null) return;

  const exited = new Promise(resolve => {
    child.once('exit', resolve);
  });

  child.kill('SIGTERM');

  const result = await Promise.race([
    exited.then(() => 'exited'),
    new Promise(resolve =>
      setTimeout(() => resolve('timeout'), 5000)
    ),
  ]);

  if (result === 'timeout') {
    child.kill('SIGKILL');
    await exited;
  }
}

async function gql(baseUrl, query, token, variables) {
  const headers = {
    'Content-Type': 'application/json',
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(
    `${baseUrl}/api/graphql`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10000),
    }
  );

  const body = await response.json();

  assert.match(
    response.headers.get('cache-control') || '',
    /no-store/
  );

  return { response, body };
}

function expectError(result, code) {
  assert.ok(result.body.errors?.length, JSON.stringify(result.body));
  assert.equal(
    result.body.errors[0].extensions?.code,
    code,
    JSON.stringify(result.body)
  );
}


test(
  'Main courante : autorisations strictes MFA et tenant',
  { timeout: 60000 },
  async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const userId = randomUUID();
    const foreignUserId = randomUUID();
    const incidentA = randomUUID();
    const incidentB = randomUUID();
    const ownEntry = randomUUID();
    const ownDeleteEntry = randomUUID();
    const foreignEntry = randomUUID();

    let backend;
    let roleId;
    let sessionId;

    const EDIT = `
      mutation Edit($id: ID!, $content: String!) {
        editLogEntry(id: $id, content: $content) {
          id
          content
        }
      }
    `;

    const DELETE = `
      mutation Delete($id: ID!) {
        deleteLogEntry(id: $id)
      }
    `;

    try {
      await prisma.tenant.createMany({
        data: [
          {
            id: tenantA,
            name: 'CI LogEntry A',
            slug: `ci-log-a-${tenantA}`,
            mfaRequired: true,
          },
          {
            id: tenantB,
            name: 'CI LogEntry B',
            slug: `ci-log-b-${tenantB}`,
            mfaRequired: true,
          },
        ],
      });

      const user = await prisma.user.create({
        data: {
          id: userId,
          tenantId: tenantA,
          email: `${userId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'CI',
          lastName: 'LogEntry',
          isActive: true,
          mustChangePassword: false,
        },
      });

      await prisma.user.create({
        data: {
          id: foreignUserId,
          tenantId: tenantB,
          email: `${foreignUserId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'CI',
          lastName: 'Foreign',
          isActive: true,
          mustChangePassword: false,
        },
      });

      const role = await prisma.role.create({
        data: {
          tenantId: tenantA,
          name: `ci-log-${randomUUID()}`,
          isSystem: false,
        },
      });

      roleId = role.id;

      await prisma.roleAssignment.create({
        data: { userId, roleId },
      });

      const writePermission = await prisma.permission.upsert({
        where: {
          resource_action: {
            resource: 'MAIN_COURANTE_OPS',
            action: 'WRITE',
          },
        },
        update: {},
        create: {
          resource: 'MAIN_COURANTE_OPS',
          action: 'WRITE',
        },
      });

      const enabledAt = new Date(Date.now() - 60000);

      await prisma.totpCredential.create({
        data: { userId, enabledAt },
      });

      const session = await prisma.authSession.create({
        data: {
          userId,
          expiresAt: new Date(Date.now() + 3600000),
          mfaVerifiedAt: null,
        },
      });

      sessionId = session.id;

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

      await prisma.incident.createMany({
        data: [
          {
            id: incidentA,
            tenantId: tenantA,
            name: 'CI incident A',
            createdById: userId,
          },
          {
            id: incidentB,
            tenantId: tenantB,
            name: 'CI incident B',
            createdById: foreignUserId,
          },
        ],
      });

      await prisma.logEntry.createMany({
        data: [
          {
            id: ownEntry,
            incidentId: incidentA,
            authorId: userId,
            cell: 'OPERATIONAL',
            content: 'Contenu initial',
          },
          {
            id: ownDeleteEntry,
            incidentId: incidentA,
            authorId: userId,
            cell: 'OPERATIONAL',
            content: 'Entree initiale a conserver',
          },
          {
            id: foreignEntry,
            incidentId: incidentB,
            authorId: foreignUserId,
            cell: 'OPERATIONAL',
            content: 'Entree etrangere CI a conserver',
          },
        ],
      });

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;

      backend = startBackend(port);

      await waitForHealth(
        baseUrl,
        backend.child,
        backend.getLogs,
      );

      // TEMOIN_POSITIF_MFA
      // Conserver l'autorisation metier de l'auteur,
      // meme en l'absence de permission WRITE.

      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: new Date() },
      });

      const positive = await gql(
        baseUrl,
        EDIT,
        token,
        {
          id: ownEntry,
          content: 'Contenu autorise',
        },
      );

      assert.ok(
        !positive.body.errors?.length,
        JSON.stringify(positive.body),
      );

      assert.equal(
        positive.body.data?.editLogEntry?.content,
        'Contenu autorise',
      );

      console.log(
        'PASS : modification legitime auteur avec MFA',
      );

      // ASSERTIONS_POLITIQUE_MFA
      // Les mutations doivent rester interdites
      // quand la preuve de session est absente.
      // Les fixtures sont exclusivement synthetiques.

      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: null },
      });

      const failures = [];

      const scenarios = [
        {
          label: 'Edition auteur sans preuve MFA',
          query: EDIT,
          variables: {
            id: ownEntry,
            content: 'Contenu de regression CI',
          },
          expectedContent: 'Contenu autorise',
        },
        {
          label: 'Suppression auteur sans preuve MFA',
          query: DELETE,
          variables: { id: ownDeleteEntry },
          expectedContent: 'Entree initiale a conserver',
        },
      ];

      for (const item of scenarios) {
        const result = await gql(
          baseUrl,
          item.query,
          token,
          item.variables,
        );

        const current = await prisma.logEntry.findUnique({
          where: { id: item.variables.id },
        });

        const denied =
          result.body.errors?.[0]?.extensions?.code ===
            'MFA_REQUIRED' &&
          result.body.data == null;

        const unchanged =
          current?.content === item.expectedContent &&
          current?.deletedAt === null;

        if (!denied || !unchanged) {
          failures.push(item.label);

          console.error(
            'FAIL SECURITE : ' + item.label,
            JSON.stringify({
              denied,
              unchanged,
              errorCode:
                result.body.errors?.[0]?.extensions?.code,
            }),
          );
        } else {
          console.log('PASS : ' + item.label);
        }
      }

      assert.deepEqual(
        failures,
        [],
        'Politique MFA obligatoire non respectee',
      );

      // AUTORISATIONS_STRICTES_BNQ

      async function expectDeniedUnchanged(
        label,
        query,
        variables,
        expectedCode,
      ) {
        const before = await prisma.logEntry.findUnique({
          where: { id: variables.id },
        });

        assert.ok(before, 'Fixture absente : ' + label);

        const result = await gql(
          baseUrl,
          query,
          token,
          variables,
        );

        expectError(result, expectedCode);

        assert.equal(result.body.data, null);

        const after = await prisma.logEntry.findUnique({
          where: { id: variables.id },
        });

        assert.deepEqual(
          after,
          before,
          'Modification PostgreSQL interdite : ' + label,
        );

        console.log('PASS : ' + label + ' / ' + expectedCode);
      }

      // 1. Restaurer une preuve MFA valide.

      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: new Date() },
      });

      // 2. Mot de passe temporaire.
      // L'auteur ne doit pas echapper a cette obligation.

      await prisma.user.update({
        where: { id: userId },
        data: { mustChangePassword: true },
      });

      await expectDeniedUnchanged(
        'Edition auteur avec mot de passe temporaire',
        EDIT,
        {
          id: ownEntry,
          content: 'Modification interdite CI',
        },
        'PASSWORD_CHANGE_REQUIRED',
      );

      await expectDeniedUnchanged(
        'Suppression auteur avec mot de passe temporaire',
        DELETE,
        { id: ownDeleteEntry },
        'PASSWORD_CHANGE_REQUIRED',
      );

      await prisma.user.update({
        where: { id: userId },
        data: { mustChangePassword: false },
      });

      // 3. Accorder WRITE dans le tenant A uniquement.

      await prisma.rolePermission.create({
        data: {
          roleId,
          permissionId: writePermission.id,
        },
      });

      // 4. Isolation inter-tenant.

      await expectDeniedUnchanged(
        'Edition entree tenant B par utilisateur tenant A',
        EDIT,
        {
          id: foreignEntry,
          content: 'Modification etrangere interdite CI',
        },
        'NOT_FOUND',
      );

      await expectDeniedUnchanged(
        'Suppression entree tenant B par utilisateur tenant A',
        DELETE,
        { id: foreignEntry },
        'NOT_FOUND',
      );

      // 5. Refuser les mutations sur un incident supprime.

      await prisma.incident.update({
        where: { id: incidentA },
        data: { deletedAt: new Date() },
      });

      await expectDeniedUnchanged(
        'Edition entree incident supprime',
        EDIT,
        {
          id: ownEntry,
          content: 'Modification incident supprime CI',
        },
        'NOT_FOUND',
      );

      await expectDeniedUnchanged(
        'Suppression entree incident supprime',
        DELETE,
        { id: ownDeleteEntry },
        'NOT_FOUND',
      );

      // 6. Restaurer uniquement la fixture du test.

      await prisma.incident.update({
        where: { id: incidentA },
        data: { deletedAt: null },
      });

      // Retirer WRITE pour verifier que le privilege
      // historique de l'auteur reste fonctionnel.

      await prisma.rolePermission.deleteMany({
        where: {
          roleId,
          permissionId: writePermission.id,
        },
      });

      const allowedDelete = await gql(
        baseUrl,
        DELETE,
        token,
        { id: ownDeleteEntry },
      );

      assert.ok(
        !allowedDelete.body.errors?.length,
        JSON.stringify(allowedDelete.body),
      );

      assert.equal(
        allowedDelete.body.data?.deleteLogEntry,
        true,
      );

      const deleted = await prisma.logEntry.findUnique({
        where: { id: ownDeleteEntry },
      });

      assert.ok(deleted?.deletedAt);

      console.log(
        'PASS : suppression legitime auteur avec MFA sans WRITE',
      );


    } finally {
      try {
        if (backend) {
          await stopBackend(backend.child);
        }

        await prisma.auditLog.deleteMany({
          where: {
            OR: [
              { userId: { in: [userId, foreignUserId] } },
              { incidentId: { in: [incidentA, incidentB] } },
            ],
          },
        });

        await prisma.logEntry.deleteMany({
          where: {
            id: {
              in: [ownEntry, ownDeleteEntry, foreignEntry],
            },
            incidentId: {
              in: [incidentA, incidentB],
            },
          },
        });

        await prisma.$transaction(async tx => {
          const where = {
            id: { in: [incidentA, incidentB] },
            tenantId: { in: [tenantA, tenantB] },
          };
          await tx.eventOutbox.deleteMany({
            where: { incident: { is: where } },
          });
          await tx.incident.deleteMany({ where });
        });

        await prisma.roleAssignment.deleteMany({
          where: { userId },
        });

        if (roleId) {
          await prisma.rolePermission.deleteMany({
            where: { roleId },
          });

          await prisma.role.deleteMany({
            where: { id: roleId, tenantId: tenantA },
          });
        }

        if (sessionId) {
          await prisma.authSession.deleteMany({
            where: { id: sessionId, userId },
          });
        }

        await prisma.totpCredential.deleteMany({
          where: { userId },
        });

        await prisma.user.deleteMany({
          where: {
            id: { in: [userId, foreignUserId] },
            tenantId: { in: [tenantA, tenantB] },
          },
        });

        await prisma.tenant.deleteMany({
          where: { id: { in: [tenantA, tenantB] } },
        });

        console.log('PASS : nettoyage fixtures CI');

      } finally {
        await prisma.$disconnect();
      }
    }
  },
);
