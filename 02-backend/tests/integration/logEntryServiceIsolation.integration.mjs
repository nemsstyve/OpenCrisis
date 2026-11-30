import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;
const databaseUrl = process.env.DATABASE_URL;

if (
  (
      dist !== '/app/dist' &&
      !(
        process.env.GITHUB_ACTIONS === 'true' &&
        process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
        process.env.GITHUB_WORKSPACE &&
        dist === path.join(
          process.env.GITHUB_WORKSPACE,
          '02-backend/dist',
        )
      )
    ) ||
  process.env.NODE_ENV !== 'test' ||
  process.env.OPENCRISIS_INTEGRATION_TEST !== '1' ||
  process.env.OPENCRISIS_HTTP_TEST_ISOLATED !== '1' ||
  !databaseUrl ||
  new URL(databaseUrl).hostname !== 'ci-postgres' ||
  new URL(databaseUrl).pathname !== '/opencrisis_ci' ||
  process.env.REDIS_URL !== 'redis://ci-redis:6379'
) {
  throw new Error('Laboratoire CI isole obligatoire');
}

const { prisma } = require(
  path.join(dist, 'prisma.js')
);

const { deleteLogEntry } = require(
  path.join(dist, 'services/logEntry.js')
);

const { pubsub } = require(
  path.join(dist, 'pubsub.js')
);

test(
  'Service main courante : isolation independante du resolveur',
  { timeout: 45000 },
  async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    const userA = randomUUID();
    const userB = randomUUID();

    const incidentA = randomUUID();
    const incidentB = randomUUID();
    const incidentDeleted = randomUUID();

    const entryA = randomUUID();
    const entryB = randomUUID();
    const entryDeleted = randomUUID();

    const tenantIds = [tenantA, tenantB];
    const userIds = [userA, userB];

    const incidentIds = [
      incidentA,
      incidentB,
      incidentDeleted,
    ];

    const entryIds = [
      entryA,
      entryB,
      entryDeleted,
    ];

    async function expectDeniedUnchanged(
      label,
      entryId,
      actorId,
      expectedCode,
    ) {
      const before = await prisma.logEntry.findUnique({
        where: { id: entryId },
      });

      assert.ok(before, 'Fixture absente : ' + label);

      await assert.rejects(
        () => deleteLogEntry(entryId, actorId),
        error => {
          assert.equal(
            error.extensions?.code,
            expectedCode,
            String(error),
          );

          return true;
        },
      );

      const after = await prisma.logEntry.findUnique({
        where: { id: entryId },
      });

      assert.deepEqual(
        after,
        before,
        'Integrite PostgreSQL : ' + label,
      );

      console.log(
        'PASS : ' + label + ' / ' + expectedCode,
      );
    }

    try {
      await prisma.tenant.createMany({
        data: [
          {
            id: tenantA,
            name: 'CI Service Log A',
            slug: `ci-log-service-a-${tenantA}`,
            isActive: true,
          },
          {
            id: tenantB,
            name: 'CI Service Log B',
            slug: `ci-log-service-b-${tenantB}`,
            isActive: true,
          },
        ],
      });

      await prisma.user.createMany({
        data: [
          {
            id: userA,
            tenantId: tenantA,
            email: `${userA}@integration.invalid`,
            passwordHash: 'integration-only',
            firstName: 'CI',
            lastName: 'ServiceA',
            isActive: true,
            mustChangePassword: false,
          },
          {
            id: userB,
            tenantId: tenantB,
            email: `${userB}@integration.invalid`,
            passwordHash: 'integration-only',
            firstName: 'CI',
            lastName: 'ServiceB',
            isActive: true,
            mustChangePassword: false,
          },
        ],
      });

      await prisma.incident.createMany({
        data: [
          {
            id: incidentA,
            tenantId: tenantA,
            name: 'CI Service Incident A',
            createdById: userA,
          },
          {
            id: incidentB,
            tenantId: tenantB,
            name: 'CI Service Incident B',
            createdById: userB,
          },
          {
            id: incidentDeleted,
            tenantId: tenantA,
            name: 'CI Service Incident Supprime',
            createdById: userA,
            deletedAt: new Date(),
          },
        ],
      });

      await prisma.logEntry.createMany({
        data: [
          {
            id: entryA,
            incidentId: incidentA,
            authorId: userA,
            cell: 'OPERATIONAL',
            content: 'Entree locale CI',
          },
          {
            id: entryB,
            incidentId: incidentB,
            authorId: userB,
            cell: 'OPERATIONAL',
            content: 'Entree etrangere CI',
          },
          {
            id: entryDeleted,
            incidentId: incidentDeleted,
            authorId: userA,
            cell: 'OPERATIONAL',
            content: 'Entree incident supprime CI',
          },
        ],
      });

      // SERVICE_ISOLATION_BNS
      // Appel direct au service, sans serveur HTTP.

      await expectDeniedUnchanged(
        'Service : isolation A vers B',
        entryB,
        userA,
        'NOT_FOUND',
      );

      await expectDeniedUnchanged(
        'Service : isolation B vers A',
        entryA,
        userB,
        'NOT_FOUND',
      );

      await expectDeniedUnchanged(
        'Service : incident supprime',
        entryDeleted,
        userA,
        'NOT_FOUND',
      );

      await prisma.tenant.update({
        where: { id: tenantA },
        data: { isActive: false },
      });

      await expectDeniedUnchanged(
        'Service : tenant desactive',
        entryA,
        userA,
        'FORBIDDEN',
      );

      await prisma.tenant.update({
        where: { id: tenantA },
        data: { isActive: true },
      });

      await prisma.user.update({
        where: { id: userA },
        data: { isActive: false },
      });

      await expectDeniedUnchanged(
        'Service : utilisateur desactive',
        entryA,
        userA,
        'FORBIDDEN',
      );

      await prisma.user.update({
        where: { id: userA },
        data: { isActive: true },
      });

      // Temoin positif : suppression locale autorisee.

      const result = await deleteLogEntry(entryA, userA);

      assert.equal(result, true);

      const deleted = await prisma.logEntry.findUnique({
        where: { id: entryA },
      });

      assert.ok(deleted?.deletedAt);

      assert.equal(
        deleted.content,
        'Entree locale CI',
      );

      console.log(
        'PASS : service suppression locale legitime',
      );

      await expectDeniedUnchanged(
        'Service : nouvelle suppression entree deja supprimee',
        entryA,
        userA,
        'NOT_FOUND',
      );

    } finally {
      try {
        // logAudit est asynchrone.
        // Attendre la trace de suppression locale, si applicable.

        const local = await prisma.logEntry.findUnique({
          where: { id: entryA },
        });

        if (local?.deletedAt) {
          for (let attempt = 0; attempt < 50; attempt++) {
            const count = await prisma.auditLog.count({
              where: {
                userId: userA,
                incidentId: incidentA,
                resourceId: entryA,
                action: 'DELETE',
              },
            });

            if (count > 0) break;

            await new Promise(resolve =>
              setTimeout(resolve, 100)
            );
          }
        }

        await prisma.auditLog.deleteMany({
          where: {
            OR: [
              { userId: { in: userIds } },
              { incidentId: { in: incidentIds } },
            ],
          },
        });

        await prisma.logEntry.deleteMany({
          where: {
            id: { in: entryIds },
            incidentId: { in: incidentIds },
          },
        });

        await prisma.$transaction(async tx => {
          const where = {
            id: { in: incidentIds },
            tenantId: { in: tenantIds },
          };
          await tx.eventOutbox.deleteMany({
            where: { incident: { is: where } },
          });
          await tx.incident.deleteMany({ where });
        });

        await prisma.user.deleteMany({
          where: {
            id: { in: userIds },
            tenantId: { in: tenantIds },
          },
        });

        await prisma.tenant.deleteMany({
          where: {
            id: { in: tenantIds },
          },
        });

        console.log('PASS : nettoyage fixtures service CI');

      } finally {
        try {
          await pubsub.close();
        } finally {
          await prisma.$disconnect();
        }
      }
    }
  },
);
