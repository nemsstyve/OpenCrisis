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
  'WebSocket reel : validation du contrat ressources',
  { timeout: 60000 },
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

      // WS_RESOURCE_CONTRACT_BQD

      const Redis = require('ioredis');
      const redisCheck = new Redis(process.env.REDIS_URL);

      const scenarios = [
        {
          field: 'incidentCreated',
          topic: TOPICS.INCIDENT_CREATED,
          query: 'subscription { incidentCreated { id name } }',
          variables: {},
        },
        {
          field: 'incidentStatusChanged',
          topic: TOPICS.INCIDENT_STATUS_CHANGED(incidentId),
          query: `
            subscription TestStatus($incidentId: ID!) {
              incidentStatusChanged(incidentId: $incidentId) {
                id
                name
              }
            }
          `,
          variables: { incidentId },
        },
        {
          field: 'documentUploaded',
          topic: TOPICS.DOCUMENT_UPLOADED(incidentId),
          query: `
            subscription TestDocument($incidentId: ID!) {
              documentUploaded(incidentId: $incidentId) {
                id
              }
            }
          `,
          variables: { incidentId },
        },
      ];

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
          'Etat abonnement Redis inattendu : ' +
            topic + ' / attendu=' + expected,
        );
      }

      function makeEvent(item, label) {
        return {
          id: item.field === 'incidentStatusChanged'
            ? incidentId
            : randomUUID(),
          tenantId,
          incidentId,
          name: `Synthetic resource CI ${label} ${randomUUID()}`,
        };
      }


      async function persistResource(item, event) {
        if (item.field === 'incidentCreated') {
          await prisma.incident.create({
            data: {
              id: event.id,
              tenantId,
              name: event.name,
              createdById: userId,
            },
          });
        } else if (item.field === 'incidentStatusChanged') {
          await prisma.incident.update({
            where: { id: incidentId },
            data: { name: event.name },
          });
        } else {
          await prisma.document.create({
            data: {
              id: event.id,
              tenantId,
              incidentId,
              uploadedById: userId,
              name: event.name,
              filePath: '/app/uploads/fixture-' + event.id,
              mimeType: 'text/plain',
              sizeBytes: 1,
              category: 'OTHER',
            },
          });
        }
      }

      function expectedData(item, event) {
        if (item.field === 'documentUploaded') {
          return { id: event.id };
        }

        return {
          id: event.id,
          name: event.name,
        };
      }

      function negativeCases(item) {
        const cases = [
          [
            'tenant-etranger',
            event => ({
              [item.field]: {
                ...event,
                tenantId: foreignTenantId,
              },
            }),
          ],
          [
            'tenant-absent',
            event => ({
              [item.field]: {
                ...event,
                tenantId: undefined,
              },
            }),
          ],
          [
            'identifiant-absent',
            event => ({
              [item.field]: {
                ...event,
                id: undefined,
              },
            }),
          ],
          [
            'identifiant-vide',
            event => ({
              [item.field]: {
                ...event,
                id: '',
              },
            }),
          ],
          [
            'mauvaise-cle',
            event => ({ unexpectedEvent: event }),
          ],
          [
            'cle-supplementaire',
            event => ({
              [item.field]: event,
              unexpectedEvent: event,
            }),
          ],
          [
            'evenement-null',
            () => ({ [item.field]: null }),
          ],
          [
            'evenement-tableau',
            event => ({ [item.field]: [event] }),
          ],
          [
            'payload-null',
            () => null,
          ],
          [
            'json-invalide',
            () => undefined,
          ],
        ];

        if (item.field === 'incidentStatusChanged') {
          cases.push([
            'incident-incoherent',
            event => ({
              [item.field]: {
                ...event,
                id: foreignIncidentId,
              },
            }),
          ]);
        }

        if (item.field === 'documentUploaded') {
          cases.push(
            [
              'incident-incoherent',
              event => ({
                [item.field]: {
                  ...event,
                  incidentId: foreignIncidentId,
                },
              }),
            ],
            [
              'incident-absent',
              event => ({
                [item.field]: {
                  ...event,
                  incidentId: undefined,
                },
              }),
            ],
          );
        }

        return cases;
      }

      try {
        const localIncident =
          await prisma.incident.findUniqueOrThrow({
            where: { id: incidentId },
          });

        assert.equal(localIncident.tenantId, tenantId);

        const foreignIncident =
          await prisma.incident.findUniqueOrThrow({
            where: { id: foreignIncidentId },
          });

        assert.equal(
          foreignIncident.tenantId,
          foreignTenantId,
        );

        assert.notEqual(incidentId, foreignIncidentId);

        const sessionState =
          await prisma.authSession.findUniqueOrThrow({
            where: { id: sessionId },
          });

        assert.equal(sessionState.userId, userId);
        assert.ok(sessionState.mfaVerifiedAt);
        assert.equal(sessionState.revokedAt, null);

        let checkedNegativeCases = 0;
        let receivedWitnesses = 0;
        let validatedSubscriptions = 0;
        let releasedTopics = 0;

        const expectedCounts = {
          incidentCreated: 10,
          incidentStatusChanged: 11,
          documentUploaded: 12,
        };

        assert.equal(scenarios.length, 3);

        for (const item of scenarios) {
          const operationId =
            `resource-contract-${item.field}`;

          const cases = negativeCases(item);

          assert.equal(
            cases.length,
            expectedCounts[item.field],
          );

          assert.equal(
            new Set(cases.map(([label]) => label)).size,
            cases.length,
          );

          await waitForSubscribers(item.topic, 0);

          ws.send(JSON.stringify({
            id: operationId,
            type: 'subscribe',
            payload: {
              query: item.query,
              variables: item.variables,
            },
          }));

          await waitForSubscribers(item.topic, 1);

          validatedSubscriptions++;

          for (const [label, makeInvalid] of cases) {
            const invalidEvent = makeEvent(
              item,
              `negative-${label}`,
            );

            const witness = makeEvent(
              item,
              `witness-${label}`,
            );

            await persistResource(item, invalidEvent);
            await persistResource(item, witness);

            const rawInvalid = label === 'json-invalide'
              ? '{"synthetic":'
              : JSON.stringify(
                  makeInvalid(invalidEvent),
                );

            assert.equal(typeof rawInvalid, 'string');

            // Publications exclusivement synthetiques,
            // sur le Redis CI impose par le harnais.

            console.log(
              'BQD : controle',
              item.field + '/' + label,
            );

            const subscribers = await redisCheck.publish(
              item.topic,
              rawInvalid,
            );

            assert.equal(subscribers, 1);

            const witnessSubscribers =
              await redisCheck.publish(
                item.topic,
                JSON.stringify({
                  [item.field]: witness,
                }),
              );

            assert.equal(witnessSubscribers, 1);

            // Le premier message doit etre le temoin.
            // Une fuite, une erreur GraphQL ou une
            // fermeture prematuree font echouer le test.

            const message = await messages.next();

            assert.equal(
              message.id,
              operationId,
              item.field + '/' + label,
            );

            assert.equal(
              message.type,
              'next',
              item.field + '/' + label,
            );

            assert.equal(
              message.payload?.errors,
              undefined,
              item.field + '/' + label,
            );

            assert.deepEqual(
              message.payload?.data,
              {
                [item.field]: expectedData(item, witness),
              },
              'Contrat non respecte : ' +
                item.field + '/' + label,
            );

            await messages.expectQuiet(
              100,
              item.field + '/' + label,
            );

            checkedNegativeCases++;
            receivedWitnesses++;

            console.log(
              'PASS SILENCE RESSOURCE :',
              item.field + '/' + label,
            );

            console.log(
              'PASS CONTRAT RESSOURCE NEGATIF :',
              item.field + '/' + label,
            );

            console.log(
              'PASS TEMOIN RESSOURCE :',
              item.field + '/' + label,
            );
          }

          ws.send(JSON.stringify({
            id: operationId,
            type: 'complete',
          }));

          await waitForSubscribers(item.topic, 0);

          releasedTopics++;

          console.log(
            'PASS RESSOURCE :',
            item.field,
            cases.length + '/' + cases.length,
          );

          assert.equal(backend.exitCode, null);
          assert.equal(backend.signalCode, null);
        }

        assert.equal(checkedNegativeCases, 33);
        assert.equal(receivedWitnesses, 33);
        assert.equal(validatedSubscriptions, 3);
        assert.equal(releasedTopics, 3);

        const health = await fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: AbortSignal.timeout(2000) },
        );

        assert.equal(health.status, 200);

        console.log(
          'BILAN RESSOURCES : controles negatifs =',
          checkedNegativeCases,
        );

        console.log(
          'BILAN RESSOURCES : temoins conformes =',
          receivedWitnesses,
        );

        console.log(
          'PASS : 3/3 abonnements ressources',
        );

        console.log(
          'PASS : 3/3 activations ressources liberees',
        );

        console.log(
          'PASS : backend CI toujours operationnel',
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

          await tx.incident.deleteMany({
            where: { tenantId, createdById: userId },
          });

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
