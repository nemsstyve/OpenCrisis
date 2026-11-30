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

  async function expectQuiet(
    durationMs = 100,
    label = '',
  ) {
    assert.equal(
      queue.length,
      0,
      'Trames deja en attente : ' + label,
    );

    assert.equal(terminalError, null);

    await sleep(durationMs);

    assert.equal(
      terminalError,
      null,
      'Transport ferme ou invalide : ' + label,
    );

    assert.equal(
      queue.length,
      0,
      'Trame supplementaire inattendue : ' + label,
    );

    assert.equal(waiters.length, 0);
  }

  return { next, expectQuiet };
}


test(
  'WebSocket reel : producteurs metier GraphQL',
  { timeout: 90000 },
  async () => {
    const temporaryPermissionIds = [];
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

      for (const resource of [
        'DASHBOARD',
        'TIMELINE',
        'MAIN_COURANTE_DIR',
        'MAIN_COURANTE_OPS',
      ]) {
        const actions = resource === 'DASHBOARD'
          ? ['READ', 'WRITE']
          : ['WRITE'];

        for (const action of actions) {
          let permission =
            await prisma.permission.findUnique({
              where: {
                resource_action: { resource, action },
              },
            });

          if (!permission) {
            assert.equal(action, 'WRITE');

            assert.ok(
              resource === 'TIMELINE' ||
              resource === 'MAIN_COURANTE_DIR',
              'Permission CI absente inattendue : ' +
                resource + '/' + action,
            );

            permission = await prisma.permission.create({
              data: { resource, action },
            });

            temporaryPermissionIds.push(permission.id);

            console.log(
              'PASS PERMISSION TEMPORAIRE CREEE :',
              resource + '/' + action,
            );
          } else {
            console.log(
              'PASS PERMISSION HISTORIQUE REUTILISEE :',
              resource + '/' + action,
            );
          }

          assert.ok(permission.id);
          assert.equal(permission.resource, resource);
          assert.equal(permission.action, action);

          await prisma.rolePermission.create({
            data: {
              roleId,
              permissionId: permission.id,
            },
          });
        }
      }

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

      async function mutate(query, variables, field) {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/graphql`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(10000),
          },
        );

        assert.equal(response.status, 200);

        const result = await response.json();

        assert.equal(
          result.errors,
          undefined,
          JSON.stringify(result.errors),
        );

        assert.ok(result.data?.[field]);

        return result.data[field];
      }

      async function waitForSubscribers(topic, expected) {
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await redisCheck.pubsub(
            'NUMSUB',
            topic,
          );

          assert.equal(result[0], topic);

          if (Number(result[1]) === expected) return;

          await sleep(50);
        }

        throw new Error(
          'Etat Redis inattendu : ' + topic,
        );
      }

      let validatedOperations = 0;
      let releasedTopics = 0;

      async function verifyProducer({
        label,
        field,
        topic,
        subscription,
        variables,
        execute,
        verifyPersisted,
      }) {
        const operationId = `business-${label}`;

        await waitForSubscribers(topic, 0);

        ws.send(JSON.stringify({
          id: operationId,
          type: 'subscribe',
          payload: {
            query: subscription,
            variables,
          },
        }));

        await waitForSubscribers(topic, 1);

        try {
          const result = await execute();

          assert.ok(result.id);

          await verifyPersisted(result);

          const message = await messages.next(10000);

          assert.equal(message.id, operationId);
          assert.equal(message.type, 'next');
          assert.equal(message.payload?.errors, undefined);

          assert.deepEqual(
            message.payload?.data?.[field],
            result,
            label,
          );

          await messages.expectQuiet(100, label);

          validatedOperations++;

          console.log(
            'PASS PRODUCTEUR METIER :',
            label,
          );

          console.log(
            'PASS PERSISTANCE :',
            label,
          );

          console.log(
            'PASS RECEPTION WEBSOCKET :',
            label,
          );

          console.log(
            'PASS SILENCE PRODUCTEUR :',
            label,
          );

          return result;
        } finally {
          ws.send(JSON.stringify({
            id: operationId,
            type: 'complete',
          }));

          await waitForSubscribers(topic, 0);

          releasedTopics++;

          console.log(
            'PASS LIBERATION PRODUCTEUR :',
            label,
          );
        }
      }

      try {
        const createdIncident =
          await verifyProducer({
            label: 'incidentCreated',
            field: 'incidentCreated',
            topic: TOPICS.INCIDENT_CREATED,
            subscription: `
              subscription {
                incidentCreated {
                  id
                  name
                  status
                  severity
                }
              }
            `,
            variables: {},
            execute: () => mutate(
              `
                mutation Create($input: CreateIncidentInput!) {
                  createIncident(input: $input) {
                    id
                    name
                    status
                    severity
                  }
                }
              `,
              {
                input: {
                  name: `Business CI ${randomUUID()}`,
                  severity: 'MEDIUM',
                },
              },
              'createIncident',
            ),
            verifyPersisted: async result => {
              const stored =
                await prisma.incident.findUniqueOrThrow({
                  where: { id: result.id },
                });

              assert.equal(stored.tenantId, tenantId);
              assert.equal(stored.createdById, userId);
              assert.equal(stored.name, result.name);
              assert.equal(stored.status, 'ACTIVE');
              assert.equal(stored.severity, result.severity);
              assert.equal(stored.deletedAt, null);
            },
          });

        await verifyProducer({
          label: 'incidentStatusChanged',
          field: 'incidentStatusChanged',
          topic: TOPICS.INCIDENT_STATUS_CHANGED(
            createdIncident.id,
          ),
          subscription: `
            subscription Status($incidentId: ID!) {
              incidentStatusChanged(incidentId: $incidentId) {
                id
                name
                status
                severity
              }
            }
          `,
          variables: {
            incidentId: createdIncident.id,
          },
          execute: () => mutate(
            `
              mutation Update(
                $id: ID!,
                $input: UpdateIncidentInput!
              ) {
                updateIncident(id: $id, input: $input) {
                  id
                  name
                  status
                  severity
                }
              }
            `,
            {
              id: createdIncident.id,
              input: { status: 'CONTAINED' },
            },
            'updateIncident',
          ),
          verifyPersisted: async result => {
            const stored =
              await prisma.incident.findUniqueOrThrow({
                where: { id: result.id },
              });

            assert.equal(result.id, createdIncident.id);
            assert.equal(stored.tenantId, tenantId);
            assert.equal(stored.status, 'CONTAINED');
            assert.equal(result.status, 'CONTAINED');
            assert.equal(stored.name, result.name);
            assert.equal(stored.severity, result.severity);
          },
        });

        const timelineInput = {
          type: 'ACTION',
          title: `Business timeline ${randomUUID()}`,
          occurredAt: new Date().toISOString(),
          isFirstDetection: false,
        };

        await verifyProducer({
          label: 'timelineEventAdded',
          field: 'timelineEventAdded',
          topic: TOPICS.TIMELINE_EVENT_ADDED(incidentId),
          subscription: `
            subscription Timeline($incidentId: ID!) {
              timelineEventAdded(incidentId: $incidentId) {
                id
                incidentId
                title
                type
                occurredAt
              }
            }
          `,
          variables: { incidentId },
          execute: () => mutate(
            `
              mutation Create(
                $incidentId: ID!,
                $input: CreateTimelineEventInput!
              ) {
                createTimelineEvent(
                  incidentId: $incidentId,
                  input: $input
                ) {
                  id
                  incidentId
                  title
                  type
                  occurredAt
                }
              }
            `,
            {
              incidentId,
              input: timelineInput,
            },
            'createTimelineEvent',
          ),
          verifyPersisted: async result => {
            const stored =
              await prisma.timelineEvent.findUniqueOrThrow({
                where: { id: result.id },
                include: { incident: true },
              });

            assert.equal(stored.incidentId, incidentId);
            assert.equal(stored.incident.tenantId, tenantId);
            assert.equal(stored.title, timelineInput.title);
            assert.equal(stored.type, timelineInput.type);
            assert.equal(
              stored.occurredAt.toISOString(),
              result.occurredAt,
            );
          },
        });

        for (const cell of [
          'DIRECTIONAL',
          'OPERATIONAL',
          'SHARED',
        ]) {
          const originalContent =
            `Business creation ${cell} ${randomUUID()}`;

          const entry = await verifyProducer({
            label: `logEntryAdded-${cell}`,
            field: 'logEntryAdded',
            topic: TOPICS.LOG_ENTRY_ADDED(incidentId, cell),
            subscription: `
              subscription Added(
                $incidentId: ID!,
                $cell: Cell!
              ) {
                logEntryAdded(
                  incidentId: $incidentId,
                  cell: $cell
                ) {
                  id
                  incidentId
                  cell
                  content
                  isEdited
                }
              }
            `,
            variables: { incidentId, cell },
            execute: () => mutate(
              `
                mutation Create(
                  $incidentId: ID!,
                  $cell: Cell!,
                  $content: String!
                ) {
                  createLogEntry(
                    incidentId: $incidentId,
                    cell: $cell,
                    content: $content
                  ) {
                    id
                    incidentId
                    cell
                    content
                    isEdited
                  }
                }
              `,
              {
                incidentId,
                cell,
                content: originalContent,
              },
              'createLogEntry',
            ),
            verifyPersisted: async result => {
              const stored =
                await prisma.logEntry.findUniqueOrThrow({
                  where: { id: result.id },
                  include: { incident: true },
                });

              assert.equal(stored.incident.tenantId, tenantId);
              assert.equal(stored.incidentId, incidentId);
              assert.equal(stored.authorId, userId);
              assert.equal(stored.cell, cell);
              assert.equal(stored.content, originalContent);
              assert.equal(stored.isEdited, false);
              assert.equal(result.isEdited, false);
            },
          });

          const editedContent =
            `Business edition ${cell} ${randomUUID()}`;

          await verifyProducer({
            label: `logEntryUpdated-${cell}`,
            field: 'logEntryUpdated',
            topic: TOPICS.LOG_ENTRY_UPDATED(
              incidentId,
              cell,
            ),
            subscription: `
              subscription Updated(
                $incidentId: ID!,
                $cell: Cell!
              ) {
                logEntryUpdated(
                  incidentId: $incidentId,
                  cell: $cell
                ) {
                  id
                  incidentId
                  cell
                  content
                  isEdited
                }
              }
            `,
            variables: { incidentId, cell },
            execute: () => mutate(
              `
                mutation Edit(
                  $id: ID!,
                  $content: String!
                ) {
                  editLogEntry(
                    id: $id,
                    content: $content
                  ) {
                    id
                    incidentId
                    cell
                    content
                    isEdited
                  }
                }
              `,
              {
                id: entry.id,
                content: editedContent,
              },
              'editLogEntry',
            ),
            verifyPersisted: async result => {
              const stored =
                await prisma.logEntry.findUniqueOrThrow({
                  where: { id: result.id },
                  include: { incident: true },
                });

              assert.equal(result.id, entry.id);
              assert.equal(stored.incident.tenantId, tenantId);
              assert.equal(stored.incidentId, incidentId);
              assert.equal(stored.cell, cell);
              assert.equal(stored.content, editedContent);
              assert.equal(stored.authorId, userId);
              assert.equal(stored.editedById, userId);
              assert.equal(stored.isEdited, true);
              assert.equal(result.isEdited, true);
              assert.ok(stored.editedAt);
            },
          });
        }

        assert.equal(validatedOperations, 9);
        assert.equal(releasedTopics, 9);

        assert.equal(backend.exitCode, null);
        assert.equal(backend.signalCode, null);

        const health = await fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: AbortSignal.timeout(2000) },
        );

        assert.equal(health.status, 200);

        console.log('BILAN PRODUCTEURS : operations = 9');
        console.log('PASS : 5/5 producteurs GraphQL');
        console.log('PASS : 9/9 operations metier');
        console.log('PASS : 9/9 persistances controlees');
        console.log('PASS : 9/9 receptions WebSocket');
        console.log('PASS : 9/9 observations de silence');
        console.log('PASS : 9/9 topics liberes');
        console.log('PASS : aucune publication Redis synthetique');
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

          await tx.logEntry.deleteMany({
            where: {
              incident: { tenantId },
            },
          });

          await tx.timelineEvent.deleteMany({
            where: {
              incident: { tenantId },
            },
          });

          await tx.eventOutbox.deleteMany({
            where: { tenantId },
          });

          await tx.incident.deleteMany({
            where: { tenantId },
          });

          assert.equal(
            await tx.incident.count({
              where: { tenantId },
            }),
            0,
          );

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

          for (const permissionId of temporaryPermissionIds) {
            const permission =
              await tx.permission.findUniqueOrThrow({
                where: { id: permissionId },
              });

            assert.equal(permission.action, 'WRITE');

            assert.ok(
              permission.resource === 'TIMELINE' ||
              permission.resource === 'MAIN_COURANTE_DIR',
            );

            const remainingAssignments =
              await tx.rolePermission.count({
                where: { permissionId },
              });

            assert.equal(
              remainingAssignments,
              0,
              'Permission temporaire encore associee',
            );

            await tx.permission.delete({
              where: { id: permissionId },
            });

            console.log(
              'PASS PERMISSION TEMPORAIRE SUPPRIMEE :',
              permission.resource + '/' + permission.action,
            );
          }

          assert.equal(
            await tx.permission.count({
              where: {
                id: { in: temporaryPermissionIds },
              },
            }),
            0,
          );

          console.log(
            'PASS : permissions temporaires nettoyees =',
            temporaryPermissionIds.length,
          );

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
