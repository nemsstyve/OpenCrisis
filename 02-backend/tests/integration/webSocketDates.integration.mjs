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
  'WebSocket reel : serialisation des dates incident et document',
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
        'DASHBOARD',
        'DOCUMENTS',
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
        'DASHBOARD',
        'DOCUMENTS',
      ]);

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

      function subscribe(item, id, cell) {
        const variables = { incidentId };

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
                incidentId,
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
                incidentId,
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

        // WS_DATES_BPE

        assert.equal(
          await prisma.rolePermission.count({
            where: { roleId },
          }),
          5,
        );

        const sessionState =
          await prisma.authSession.findUniqueOrThrow({
            where: { id: sessionId },
          });

        assert.equal(sessionState.userId, userId);
        assert.ok(sessionState.mfaVerifiedAt);
        assert.equal(sessionState.revokedAt, null);

        const startedAt =
          new Date('2026-11-27T20:00:00.123Z');

        const createdAt =
          new Date('2026-11-27T20:01:00.456Z');

        const updatedAt =
          new Date('2026-11-27T22:00:00.789Z');

        const resolvedAt =
          new Date('2026-11-27T21:59:00.321Z');

        const incidentFields = `
          id
          startedAt
          resolvedAt
          createdAt
          updatedAt
        `;

        const scenarios = [
          {
            id: 'dates-incident-created',
            field: 'incidentCreated',
            topic: TOPICS.INCIDENT_CREATED,
            query: `
              subscription {
                incidentCreated {
                  ${incidentFields}
                }
              }
            `,
            variables: {},
            kind: 'incident',
          },
          {
            id: 'dates-incident-status',
            field: 'incidentStatusChanged',
            topic:
              TOPICS.INCIDENT_STATUS_CHANGED(incidentId),
            query: `
              subscription ($incidentId: ID!) {
                incidentStatusChanged(
                  incidentId: $incidentId
                ) {
                  ${incidentFields}
                }
              }
            `,
            variables: { incidentId },
            kind: 'incident',
          },
          {
            id: 'dates-document-uploaded',
            field: 'documentUploaded',
            topic:
              TOPICS.DOCUMENT_UPLOADED(incidentId),
            query: `
              subscription ($incidentId: ID!) {
                documentUploaded(
                  incidentId: $incidentId
                ) {
                  id
                  createdAt
                }
              }
            `,
            variables: { incidentId },
            kind: 'document',
          },
        ];

        async function waitTopic(topic, expected) {
          let count = -1;

          for (let attempt = 0; attempt < 100; attempt++) {
            const result = await redisCheck.pubsub(
              'NUMSUB',
              topic,
            );

            assert.equal(result[0], topic);
            count = Number(result[1]);

            if (count === expected) return;

            await sleep(50);
          }

          throw new Error(
            `Topic ${topic} : attendu ${expected}, recu ${count}`,
          );
        }

        let validatedEvents = 0;
        let validatedDateFields = 0;

        for (const item of scenarios) {
          await waitTopic(item.topic, 0);

          ws.send(JSON.stringify({
            id: item.id,
            type: 'subscribe',
            payload: {
              query: item.query,
              variables: item.variables,
            },
          }));

          await waitTopic(item.topic, 1);

          const cases =
            item.kind === 'incident'
              ? [null, resolvedAt]
              : [null];

          for (const resolution of cases) {
            const eventId =
              item.kind === 'incident'
                ? incidentId
                : randomUUID();

            const payload =
              item.kind === 'incident'
                ? {
                    id: eventId,
                    tenantId,
                    createdById: userId,
                    name: 'CI dates integration',
                    startedAt,
                    resolvedAt: resolution,
                    createdAt,
                    updatedAt,
                  }
                : {
                    id: eventId,
                    tenantId,
                    incidentId,
                    uploadedById: userId,
                    name: 'CI document dates',
                    createdAt,
                  };


            if (item.kind === 'incident') {
              await prisma.incident.update({
                where: { id: incidentId },
                data: {
                  startedAt,
                  resolvedAt: resolution,
                  createdAt,
                  updatedAt,
                },
              });
            } else {
              await prisma.document.create({
                data: {
                  id: eventId,
                  tenantId,
                  incidentId,
                  uploadedById: userId,
                  name: 'CI document dates',
                  filePath: '/app/uploads/fixture-' + eventId,
                  mimeType: 'text/plain',
                  sizeBytes: 1,
                  category: 'OTHER',
                  createdAt,
                },
              });
            }

assert.ok(payload.createdAt instanceof Date);

            // Publication via la vraie bibliotheque
            // graphql-redis-subscriptions.
            await pubsub.publish(item.topic, {
              [item.field]: payload,
            });

            const response = await messages.next();

            assert.equal(
              response.type,
              'next',
              JSON.stringify(response),
            );

            assert.equal(response.id, item.id);

            assert.equal(
              response.payload?.errors,
              undefined,
              JSON.stringify(response.payload),
            );

            const expected =
              item.kind === 'incident'
                ? {
                    id: eventId,
                    startedAt: startedAt.toISOString(),
                    resolvedAt:
                      resolution?.toISOString() ?? null,
                    createdAt: createdAt.toISOString(),
                    updatedAt: updatedAt.toISOString(),
                  }
                : {
                    id: eventId,
                    createdAt: createdAt.toISOString(),
                  };

            assert.deepEqual(
              response.payload?.data?.[item.field],
              expected,
            );

            validatedEvents++;

            validatedDateFields +=
              item.kind === 'incident' ? 4 : 1;

            console.log(
              'PASS DATES : ' + item.field +
              ' / ' +
              (
                item.kind === 'document'
                  ? 'createdAt ISO'
                  : resolution
                    ? 'resolvedAt ISO'
                    : 'resolvedAt null'
              ),
            );
          }

          ws.send(JSON.stringify({
            id: item.id,
            type: 'complete',
          }));

          await waitTopic(item.topic, 0);

          assert.equal(backend.exitCode, null);
          assert.equal(backend.signalCode, null);

          console.log(
            'PASS : topic libere ' + item.field,
          );
        }

        assert.equal(validatedEvents, 5);
        assert.equal(validatedDateFields, 17);

        const health = await fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: AbortSignal.timeout(2000) },
        );

        assert.equal(health.status, 200);

        console.log('PASS : 3/3 abonnements dates');
        console.log('PASS : 5/5 evenements dates');
        console.log('PASS : 17/17 valeurs dates exactes');
        console.log('PASS : aucune erreur GraphQL');
        console.log('PASS : trois topics liberes');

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
              where: {
                incidentId,
                authorId: userId,
              },
            });

            await tx.timelineEvent.deleteMany({
              where: {
                incidentId,
                actorId: userId,
              },
            });

            await tx.document.deleteMany({
              where: { incidentId, tenantId },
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
