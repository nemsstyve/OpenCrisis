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
  'Main courante : matrice de lecture SHARED',
  { timeout: 60000 },
  async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const incidentId = randomUUID();

    const cells = [
      'DIRECTIONAL',
      'OPERATIONAL',
      'SHARED',
    ];

    const entryIds = cells.map(() => randomUUID());

    let backend;
    let roleId;
    let sessionId;

    const QUERY = `
      query ReadLog($incidentId: ID!, $cell: Cell) {
        logEntries(incidentId: $incidentId, cell: $cell) {
          id
          cell
          content
        }
      }
    `;

    const failures = [];

    try {
      await prisma.tenant.create({
        data: {
          id: tenantId,
          name: 'CI Shared Read',
          slug: `ci-log-shared-${tenantId}`,
          mfaRequired: true,
          isActive: true,
        },
      });

      const user = await prisma.user.create({
        data: {
          id: userId,
          tenantId,
          email: `${userId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'CI',
          lastName: 'SharedRead',
          isActive: true,
          mustChangePassword: false,
        },
      });

      const role = await prisma.role.create({
        data: {
          tenantId,
          name: `ci-shared-${randomUUID()}`,
          isSystem: false,
        },
      });

      roleId = role.id;

      await prisma.roleAssignment.create({
        data: { userId, roleId },
      });

      const permissions = {};

      for (const resource of [
        'MAIN_COURANTE_DIR',
        'MAIN_COURANTE_OPS',
      ]) {
        permissions[resource] =
          await prisma.permission.upsert({
            where: {
              resource_action: {
                resource,
                action: 'READ',
              },
            },
            create: {
              resource,
              action: 'READ',
            },
            update: {},
          });
      }

      await prisma.totpCredential.create({
        data: {
          userId,
          enabledAt: new Date(Date.now() - 60000),
        },
      });

      const session = await prisma.authSession.create({
        data: {
          userId,
          expiresAt: new Date(Date.now() + 3600000),
          mfaVerifiedAt: new Date(),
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

      await prisma.incident.create({
        data: {
          id: incidentId,
          tenantId,
          name: 'CI Shared Incident',
          createdById: userId,
        },
      });

      await prisma.logEntry.createMany({
        data: cells.map((cell, index) => ({
          id: entryIds[index],
          incidentId,
          authorId: userId,
          cell,
          content: `Fixture CI ${cell}`,
        })),
      });

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;

      backend = startBackend(port);

      await waitForHealth(
        baseUrl,
        backend.child,
        backend.getLogs,
      );

      async function setReadPermissions(dir, ops) {
        await prisma.rolePermission.deleteMany({
          where: { roleId },
        });

        const resources = [];

        if (dir) {
          resources.push('MAIN_COURANTE_DIR');
        }

        if (ops) {
          resources.push('MAIN_COURANTE_OPS');
        }

        for (const resource of resources) {
          await prisma.rolePermission.create({
            data: {
              roleId,
              permissionId: permissions[resource].id,
            },
          });
        }
      }

      async function checkRead(
        label,
        cell,
        allowedCells,
        expectedCodes = ['FORBIDDEN'],
      ) {
        const variables = { incidentId };

        if (cell !== null) {
          variables.cell = cell;
        }

        const result = await gql(
          baseUrl,
          QUERY,
          token,
          variables,
        );

        const errorCode =
          result.body.errors?.[0]?.extensions?.code;

        const rows = result.body.data?.logEntries;

        let passed;

        if (allowedCells.length === 0) {
          passed =
            expectedCodes.includes(errorCode) &&
            result.body.data == null;
        } else {
          const expectedIds = allowedCells.map(
            c => entryIds[cells.indexOf(c)],
          ).sort();

          const observedIds = Array.isArray(rows)
            ? rows.map(row => row.id).sort()
            : [];

          passed =
            !result.body.errors?.length &&
            Array.isArray(rows) &&
            JSON.stringify(observedIds) ===
              JSON.stringify(expectedIds) &&
            rows.every(row =>
              allowedCells.includes(row.cell) &&
              row.id === entryIds[cells.indexOf(row.cell)] &&
              row.content === `Fixture CI ${row.cell}`
            );
        }

        if (!passed) {
          failures.push(label);

          console.error(
            'FAIL RBAC : ' + label,
            JSON.stringify({
              expectedCells: allowedCells,
              observedCells: rows?.map(row => row.cell),
              errorCode,
            }),
          );
        } else {
          console.log('PASS : ' + label);
        }
      }

      // MATRICE_SHARED_BNV

      const profiles = [
        {
          label: 'DIR uniquement',
          dir: true,
          ops: false,
          allowed: ['DIRECTIONAL', 'SHARED'],
        },
        {
          label: 'OPS uniquement',
          dir: false,
          ops: true,
          allowed: ['OPERATIONAL', 'SHARED'],
        },
        {
          label: 'DIR et OPS',
          dir: true,
          ops: true,
          allowed: cells,
        },
        {
          label: 'Aucun READ',
          dir: false,
          ops: false,
          allowed: [],
        },
      ];

      for (const profile of profiles) {
        await setReadPermissions(
          profile.dir,
          profile.ops,
        );

        await checkRead(
          `${profile.label} / sans filtre`,
          null,
          profile.allowed,
        );

        for (const cell of cells) {
          await checkRead(
            `${profile.label} / ${cell}`,
            cell,
            profile.allowed.includes(cell)
              ? [cell]
              : [],
          );
        }
      }

      // Les permissions READ ne doivent pas
      // neutraliser la politique MFA.

      await setReadPermissions(true, true);

      await prisma.authSession.update({
        where: { id: sessionId },
        data: { mfaVerifiedAt: null },
      });

      for (const cell of [null, ...cells]) {
        await checkRead(
          `Sans MFA / ${cell ?? 'sans filtre'}`,
          cell,
          [],
          ['FORBIDDEN', 'MFA_REQUIRED'],
        );
      }

      assert.deepEqual(
        failures,
        [],
        'Matrice de lecture SHARED non respectee',
      );

    } finally {
      try {
        if (backend) {
          await stopBackend(backend.child);
        }

        await prisma.auditLog.deleteMany({
          where: {
            OR: [
              { userId },
              { incidentId },
            ],
          },
        });

        await prisma.logEntry.deleteMany({
          where: {
            id: { in: entryIds },
            incidentId,
          },
        });

        await prisma.incident.deleteMany({
          where: { id: incidentId, tenantId },
        });

        await prisma.roleAssignment.deleteMany({
          where: { userId },
        });

        if (roleId) {
          await prisma.rolePermission.deleteMany({
            where: { roleId },
          });

          await prisma.role.deleteMany({
            where: { id: roleId, tenantId },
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
          where: { id: userId, tenantId },
        });

        await prisma.tenant.deleteMany({
          where: { id: tenantId },
        });

        console.log('PASS : nettoyage fixtures SHARED');

      } finally {
        await prisma.$disconnect();
      }
    }
  },
);
