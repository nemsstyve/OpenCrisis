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

  let terminalError = null;

  function rejectPending(error) {
    terminalError = error;

    while (waiters.length) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  ws.on('message', raw => {
    let message;

    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      rejectPending(error);
      return;
    }

    const waiter = waiters.shift();

    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      queue.push(message);
    }
  });

  ws.on('error', error => {
    rejectPending(error);
  });

  ws.on('close', (code) => {
    rejectPending(
      new Error(`WebSocket ferme : code ${code}`),
    );
  });

  async function next(timeout = 5000) {
    if (queue.length) return queue.shift();

    if (terminalError) throw terminalError;

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: null,
      };

      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);

        if (index >= 0) {
          waiters.splice(index, 1);
        }

        reject(
          new Error('Timeout WebSocket sans message'),
        );
      }, timeout);

      waiters.push(waiter);
    });
  }

  return { next };
}


test(
  'WebSocket reel : isolation inter-tenant activite',
  { timeout: 45000 },
  async () => {
    const tenantId = randomUUID();
    const foreignTenantId = randomUUID();
    const userId = randomUUID();
    const foreignUserId = randomUUID();
    const foreignIncidentId = randomUUID();

    let backend;
    let ws;
    let sessionId;
    let roleId;
    let incidentId;
    let functionalError;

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

      const permissions = {};

      for (const resource of [
        'TIMELINE',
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
            update: {},
            create: {
              resource,
              action: 'READ',
            },
          });
      }

      await prisma.roleAssignment.create({
        data: { userId, roleId },
      });

      async function setPermissions(resources) {
        await prisma.rolePermission.deleteMany({
          where: { roleId },
        });

        for (const resource of resources) {
          await prisma.rolePermission.create({
            data: {
              roleId,
              permissionId: permissions[resource].id,
            },
          });
        }
      }

      await setPermissions([
        'TIMELINE',
        'MAIN_COURANTE_DIR',
        'MAIN_COURANTE_OPS',
      ]);

      const incident = await prisma.incident.create({
        data: {
          tenantId,
          name: 'WS resource integration',
          createdById: userId,
        },
      });

      incidentId = incident.id;

      await prisma.user.create({
        data: {
          id: foreignUserId,
          tenantId: foreignTenantId,
          email: `ws-${foreignUserId}@integration.invalid`,
          passwordHash: 'integration-only',
          firstName: 'Foreign',
          lastName: 'WebSocket',
          isActive: true,
          mustChangePassword: false,
        },
      });

      await prisma.incident.create({
        data: {
          id: foreignIncidentId,
          tenantId: foreignTenantId,
          name: 'WS foreign incident integration',
          createdById: foreignUserId,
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

      // WS_ACTIVITY_BOB

      const Redis = require('ioredis');
      const redisCheck = new Redis(process.env.REDIS_URL);

      const fields = [
        {
          field: 'timelineEventAdded',
          topic: () =>
            TOPICS.TIMELINE_EVENT_ADDED(incidentId),
          query: `
            subscription TestTimeline($incidentId: ID!) {
              timelineEventAdded(incidentId: $incidentId) {
                id
                incidentId
                title
                occurredAt
              }
            }
          `,
        },
        ...[
          [
            'logEntryAdded',
            TOPICS.LOG_ENTRY_ADDED,
          ],
          [
            'logEntryUpdated',
            TOPICS.LOG_ENTRY_UPDATED,
          ],
        ].map(([field, topicFn]) => ({
          field,
          topic: cell => topicFn(incidentId, cell),
          query: `
            subscription TestLog(
              $incidentId: ID!,
              $cell: Cell
            ) {
              ${field}(
                incidentId: $incidentId,
                cell: $cell
              ) {
                id
                incidentId
                cell
                content
                createdAt
              }
            }
          `,
        })),
      ];

      async function waitForSubscribers(topic, expected) {
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await redisCheck.pubsub(
            'NUMSUB',
            topic,
          );

          const count = Number(result[1]);

          if (
            expected === 0
              ? count === 0
              : count >= expected
          ) return;

          await sleep(50);
        }

        throw new Error(
          'Etat abonnement Redis inattendu : ' + topic,
        );
      }

      function subscribe(
        item,
        id,
        cell,
        requestedIncidentId = incidentId,
      ) {
        const variables = {
          incidentId: requestedIncidentId,
        };

        if (cell !== undefined) {
          variables.cell = cell;
        }

        ws.send(JSON.stringify({
          id,
          type: 'subscribe',
          payload: {
            query: item.query,
            variables,
          },
        }));
      }

      async function publish(item, cell) {
        const id = randomUUID();
        const timestamp = new Date().toISOString();

        const payload =
          item.field === 'timelineEventAdded'
            ? {
                id,
                incidentId,
                title: 'Timeline CI',
                occurredAt: timestamp,
              }
            : {
                id,
                incidentId,
                cell,
                content: `Journal CI ${cell}`,
                createdAt: timestamp,
              };


        if (item.field === 'timelineEventAdded') {
          await prisma.timelineEvent.create({
            data: {
              id,
              incidentId: incidentId,
              type: 'ACTION',
              title: payload.title,
              occurredAt: new Date(payload.occurredAt),
              actorId: userId,
            },
          });
        } else {
          await prisma.logEntry.create({
            data: {
              id,
              incidentId: incidentId,
              cell,
              content: payload.content,
              authorId: userId,
              createdAt: new Date(payload.createdAt),
            },
          });
        }

await pubsub.publish(item.topic(cell), {
          [item.field]: payload,
        });

        return payload;
      }

      async function expectNext(item, id, expected) {
        const message = await messages.next();

        assert.equal(message.id, id);
        assert.equal(message.type, 'next');

        assert.ok(
          !message.payload?.errors,
          JSON.stringify(message.payload?.errors),
        );

        assert.deepEqual(
          message.payload?.data?.[item.field],
          expected,
        );

        console.log(
          'PASS : reception autorisee ' + id,
        );
      }

      async function expectComplete(id) {
        const message = await messages.next();

        assert.equal(message.id, id);

        assert.equal(
          message.type,
          'complete',
          'Flux non ferme : ' + JSON.stringify(message),
        );

        assert.equal(message.payload, undefined);

        console.log(
          'PASS : flux ferme sans donnees ' + id,
        );
      }

      async function expectDenied(id, code) {
        const message = await messages.next();

        console.log(
          'DIAGNOSTIC WS REFUS : ' + id,
          JSON.stringify(message),
        );

        assert.equal(message.id, id);

        assert.ok(
          message.type === 'error' ||
          message.type === 'next',
          'Type de refus inattendu : ' +
            JSON.stringify(message),
        );

        let errors;

        if (message.type === 'error') {
          assert.ok(
            Array.isArray(message.payload),
            'Payload error invalide',
          );

          errors = message.payload;

        } else {
          assert.ok(
            message.payload &&
            typeof message.payload === 'object' &&
            !Array.isArray(message.payload),
            'Payload next invalide',
          );

          assert.ok(
            message.payload.data === undefined ||
            message.payload.data === null,
            'SECURITE : donnees presentes dans un refus : ' +
              JSON.stringify(message),
          );

          errors = message.payload.errors;
        }

        assert.ok(
          Array.isArray(errors) && errors.length > 0,
          'Refus sans erreur GraphQL : ' +
            JSON.stringify(message),
        );

        for (const error of errors) {
          assert.equal(
            error?.extensions?.code,
            code,
            'Code de refus inattendu : ' +
              JSON.stringify(error),
          );
        }

        if (message.type === 'next') {
          // Un ExecutionResult avec errors est
          // transporte dans next. Le flux doit ensuite
          // se terminer sans aucune donnee metier.

          await expectComplete(id);
        }

        console.log(
          'PASS : abonnement refuse ' +
            id + ' / ' + code +
            ' / transport=' + message.type,
        );
      }

      try {
        const timeline = fields[0];
        const logs = fields.slice(1);

        // WS_ACTIVITY_TENANT_BOL
        //
        // Utilisateur A : MFA valide, droits READ.
        // Incident A : autorise.
        // Incident B : strictement interdit.

        assert.equal(fields.length, 3);

        await setPermissions([
          'TIMELINE',
          'MAIN_COURANTE_DIR',
          'MAIN_COURANTE_OPS',
        ]);

        const localIncident =
          await prisma.incident.findUniqueOrThrow({
            where: { id: incidentId },
          });

        const foreignIncident =
          await prisma.incident.findUniqueOrThrow({
            where: { id: foreignIncidentId },
          });

        assert.equal(
          localIncident.tenantId,
          tenantId,
        );

        assert.equal(
          foreignIncident.tenantId,
          foreignTenantId,
        );

        assert.notEqual(
          localIncident.tenantId,
          foreignIncident.tenantId,
        );

        const foreignActor =
          await prisma.user.findUniqueOrThrow({
            where: { id: foreignUserId },
          });

        assert.equal(
          foreignActor.tenantId,
          foreignTenantId,
        );

        const sessionState =
          await prisma.authSession.findUniqueOrThrow({
            where: { id: sessionId },
          });

        assert.equal(
          sessionState.userId,
          userId,
        );

        assert.ok(sessionState.mfaVerifiedAt);
        assert.equal(sessionState.revokedAt, null);

        assert.equal(
          await prisma.rolePermission.count({
            where: { roleId },
          }),
          3,
        );

        function cellsFor(item) {
          return item.field === 'timelineEventAdded'
            ? [undefined]
            : [
                'DIRECTIONAL',
                'OPERATIONAL',
                'SHARED',
              ];
        }

        function foreignTopic(item, cell) {
          if (item.field === 'timelineEventAdded') {
            return TOPICS.TIMELINE_EVENT_ADDED(
              foreignIncidentId,
            );
          }

          if (item.field === 'logEntryAdded') {
            return TOPICS.LOG_ENTRY_ADDED(
              foreignIncidentId,
              cell,
            );
          }

          if (item.field === 'logEntryUpdated') {
            return TOPICS.LOG_ENTRY_UPDATED(
              foreignIncidentId,
              cell,
            );
          }

          throw new Error('Abonnement inconnu');
        }

        async function publishForeign(item, cell) {
          const id = randomUUID();
          const timestamp = new Date().toISOString();

          const payload =
            item.field === 'timelineEventAdded'
              ? {
                  id,
                  incidentId: foreignIncidentId,
                  title: 'Foreign timeline CI',
                  occurredAt: timestamp,
                }
              : {
                  id,
                  incidentId: foreignIncidentId,
                  cell,
                  content: 'Foreign journal CI',
                  createdAt: timestamp,
                };


        if (item.field === 'timelineEventAdded') {
          await prisma.timelineEvent.create({
            data: {
              id,
              incidentId: foreignIncidentId,
              type: 'ACTION',
              title: payload.title,
              occurredAt: new Date(payload.occurredAt),
              actorId: foreignUserId,
            },
          });
        } else {
          await prisma.logEntry.create({
            data: {
              id,
              incidentId: foreignIncidentId,
              cell,
              content: payload.content,
              authorId: foreignUserId,
              createdAt: new Date(payload.createdAt),
            },
          });
        }

await pubsub.publish(
            foreignTopic(item, cell),
            {
              [item.field]: payload,
            },
          );

          return payload;
        }

        let deniedCount = 0;
        let positiveCount = 0;
        let isolatedCount = 0;

        for (const item of fields) {
          const cells = cellsFor(item);

          // Refus de toutes les cellules etrangeres.
          // Pour timeline : un seul abonnement.

          for (const cell of cells) {
            const suffix = cell ?? 'timeline';

            const deniedId =
              `${item.field}-${suffix}-foreign-denied`;

            subscribe(
              item,
              deniedId,
              cell,
              foreignIncidentId,
            );

            await expectDenied(
              deniedId,
              'NOT_FOUND',
            );

            await waitForSubscribers(
              foreignTopic(item, cell),
              0,
            );

            deniedCount++;

            console.log(
              'PASS : incident etranger refuse ' +
                item.field + ' / ' + suffix,
            );
          }

          // Les journaux sans filtre explicite
          // doivent egalement refuser l'incident B.

          if (item.field !== 'timelineEventAdded') {
            const deniedId =
              `${item.field}-all-foreign-denied`;

            subscribe(
              item,
              deniedId,
              undefined,
              foreignIncidentId,
            );

            await expectDenied(
              deniedId,
              'NOT_FOUND',
            );

            for (const cell of cells) {
              await waitForSubscribers(
                foreignTopic(item, cell),
                0,
              );
            }

            deniedCount++;

            console.log(
              'PASS : incident etranger refuse sans filtre ' +
                item.field,
            );
          }

          // Ouvrir maintenant un abonnement local.
          // Pour les journaux : les trois cellules.

          const localId =
            `${item.field}-local-positive`;

          subscribe(
            item,
            localId,
            undefined,
            incidentId,
          );

          for (const cell of cells) {
            await waitForSubscribers(
              item.topic(cell),
              1,
            );
          }

          // Temoin positif avant publication etrangere.

          for (const cell of cells) {
            await expectNext(
              item,
              localId,
              await publish(item, cell),
            );

            positiveCount++;
          }

          // Publier sur le topic reel du tenant B,
          // puis publier un evenement local temoin.
          //
          // Le message recu doit correspondre
          // exactement a l'evenement local.

          for (const cell of cells) {
            await publishForeign(item, cell);

            await expectNext(
              item,
              localId,
              await publish(item, cell),
            );

            await waitForSubscribers(
              foreignTopic(item, cell),
              0,
            );

            isolatedCount++;

            console.log(
              'PASS : evenement etranger non transmis ' +
                item.field + ' / ' +
                (cell ?? 'timeline'),
            );
          }

          // Desabonnement volontaire du flux local.

          ws.send(JSON.stringify({
            id: localId,
            type: 'complete',
          }));

          for (const cell of cells) {
            await waitForSubscribers(
              item.topic(cell),
              0,
            );
          }
        }

        assert.equal(deniedCount, 9);
        assert.equal(positiveCount, 7);
        assert.equal(isolatedCount, 7);

        console.log(
          'PASS : 9 refus inter-tenant valides',
        );

        console.log(
          'PASS : 7 temoins locaux valides',
        );

        console.log(
          'PASS : 7 publications etrangeres isolees',
        );

      } finally {
        redisCheck.disconnect();
      }
    } catch (error) {
      functionalError = error;

      console.error(
        'FAIL FONCTIONNEL WS :',
        error,
      );

      throw error;

    } finally {
      const cleanupErrors = [];

      async function cleanup(label, action) {
        try {
          await action();

          console.log(
            'PASS NETTOYAGE : ' + label,
          );
        } catch (error) {
          cleanupErrors.push(error);

          console.error(
            'FAIL NETTOYAGE : ' + label,
            error,
          );
        }
      }

      await cleanup('fermeture WebSocket', async () => {
        if (ws) ws.terminate();
      });

      await cleanup('arret backend CI', async () => {
        if (!backend || backend.exitCode !== null) {
          return;
        }

        let timer;

        const exited = new Promise(resolve => {
          backend.once('exit', resolve);
        });

        try {
          backend.kill('SIGTERM');

          const stopped = await Promise.race([
            exited.then(() => true),
            new Promise(resolve => {
              timer = setTimeout(
                () => resolve(false),
                5000,
              );
            }),
          ]);

          if (!stopped) {
            backend.kill('SIGKILL');
            await exited;
          }
        } finally {
          clearTimeout(timer);
        }
      });

      // Tous les identifiants sont propres au test.
      // Aucun nettoyage global de la table AuditLog.

      await cleanup('fixtures PostgreSQL', async () => {
        await prisma.$transaction(async tx => {
          const tenantIds = [
            tenantId,
            foreignTenantId,
          ];

          const audits = await tx.auditLog.deleteMany({
            where: {
              tenantId: {
                in: tenantIds,
              },
            },
          });

          console.log(
            'INFO : traces audit des fixtures supprimees : ' +
            audits.count,
          );

          if (incidentId) {
            await tx.logEntry.deleteMany({
              where: { incidentId, authorId: userId },
            });

            await tx.timelineEvent.deleteMany({
              where: { incidentId, actorId: userId },
            });

            await tx.incident.deleteMany({
              where: {
                id: incidentId,
                tenantId,
              },
            });
          }

          if (roleId) {
            await tx.roleAssignment.deleteMany({
              where: { userId, roleId },
            });

            await tx.rolePermission.deleteMany({
              where: { roleId },
            });

            await tx.role.deleteMany({
              where: { id: roleId, tenantId },
            });
          }

          if (sessionId) {
            await tx.authSession.deleteMany({
              where: { id: sessionId, userId },
            });
          }

          await tx.totpCredential.deleteMany({
            where: { userId },
          });

          await tx.user.deleteMany({
            where: { id: userId, tenantId },
          });

          await tx.logEntry.deleteMany({
            where: {
              incidentId: foreignIncidentId,
              authorId: foreignUserId,
            },
          });

          await tx.timelineEvent.deleteMany({
            where: {
              incidentId: foreignIncidentId,
              actorId: foreignUserId,
            },
          });

          await tx.incident.deleteMany({
            where: {
              id: foreignIncidentId,
              tenantId: foreignTenantId,
            },
          });

          await tx.user.deleteMany({
            where: {
              id: foreignUserId,
              tenantId: foreignTenantId,
            },
          });

          await tx.tenant.deleteMany({
            where: {
              id: { in: tenantIds },
            },
          });

          const remainingTenants = await tx.tenant.count({
            where: {
              id: { in: tenantIds },
            },
          });

          const remainingAudits = await tx.auditLog.count({
            where: {
              tenantId: { in: tenantIds },
            },
          });

          assert.equal(remainingTenants, 0);
          assert.equal(remainingAudits, 0);
        });
      });

      // Fermer les connexions meme si le SQL a echoue.

      await cleanup('fermeture Redis PubSub', async () => {
        await pubsub.close();
      });

      await cleanup('deconnexion Prisma', async () => {
        await prisma.$disconnect();
      });

      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          functionalError
            ? [functionalError, ...cleanupErrors]
            : cleanupErrors,
          functionalError
            ? 'Echec fonctionnel et nettoyage WS'
            : 'Echec nettoyage WS',
        );
      }
    }
  },
);
