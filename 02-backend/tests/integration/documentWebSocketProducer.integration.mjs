import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs/promises';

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

async function startBackend(port, scannerPort) {
  const child = spawn(
    process.execPath,
    [path.join(dist, 'server.js')],
    {
      cwd: path.dirname(dist),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        CLAMAV_HOST: '127.0.0.1',
        CLAMAV_PORT: String(scannerPort),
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

async function startScanner() {
  const state = {
    verdict: 'stream: Test FOUND',
    scans: [],
    errors: [],
  };

  const sockets = new Set();

  const prefix = Buffer.from('zINSTREAM\0');

  const server = net.createServer(socket => {
    sockets.add(socket);

    let received = Buffer.alloc(0);
    let finished = false;

    socket.on('close', () => sockets.delete(socket));

    socket.on('error', error => {
      state.errors.push(error.message);
    });

    socket.on('data', chunk => {
      if (finished) return;

      received = Buffer.concat([received, chunk]);

      if (received.length > 1024 * 1024) {
        state.errors.push('Flux scanner trop volumineux');
        finished = true;
        socket.destroy();
        return;
      }

      if (received.length < prefix.length) return;

      if (!received.subarray(0, prefix.length).equals(prefix)) {
        state.errors.push('Commande INSTREAM invalide');
        finished = true;
        socket.destroy();
        return;
      }

      let offset = prefix.length;
      const chunks = [];

      while (offset + 4 <= received.length) {
        const size = received.readUInt32BE(offset);

        if (size === 0) {
          finished = true;

          if (offset + 4 !== received.length) {
            state.errors.push('Donnees apres terminateur');
            socket.destroy();
            return;
          }

          state.scans.push({
            content: Buffer.concat(chunks),
            verdict: state.verdict,
          });

          socket.end(state.verdict + '\0');
          return;
        }

        if (offset + 4 + size > received.length) return;

        chunks.push(
          received.subarray(
            offset + 4,
            offset + 4 + size,
          ),
        );

        offset += 4 + size;
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    server,
    state,
    sockets,
    port: server.address().port,
  };
}

async function stopScanner(scanner) {
  if (!scanner) return;

  for (const socket of scanner.sockets) {
    socket.destroy();
  }

  if (!scanner.server.listening) return;

  await new Promise((resolve, reject) => {
    scanner.server.close(error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function listFiles(directory) {
  const files = [];

  async function visit(current) {
    let entries;

    try {
      entries = await fs.readdir(
        current,
        { withFileTypes: true },
      );
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      const absolute = path.join(current, entry.name);

      assert.equal(
        entry.isSymbolicLink(),
        false,
        'Lien symbolique inattendu',
      );

      if (entry.isDirectory()) {
        await visit(absolute);
      } else {
        assert.ok(entry.isFile());

        files.push(
          path.relative(directory, absolute),
        );
      }
    }
  }

  await visit(directory);

  return files.sort();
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
  'WebSocket reel : producteur documentaire HTTP',
  { timeout: 120000 },
  async () => {
    let scanner;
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
      const mountInfo = await fs.readFile(
        '/proc/self/mountinfo',
        'utf8',
      );

      const dedicatedTmpfs = mountInfo
        .split('\n')
        .some(line => {
          const [left, right] = line.split(' - ');
          if (!right) return false;

          return (
            left.split(' ')[4] === '/app/uploads' &&
            right.split(' ')[0] === 'tmpfs'
          );
        });

      assert.ok(
        dedicatedTmpfs,
        'Stockage tmpfs CI obligatoire',
      );

      assert.deepEqual(
        await listFiles('/app/uploads'),
        [],
      );

      console.log('PASS : stockage tmpfs CI dedie');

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

      await prisma.roleAssignment.create({
        data: { userId, roleId },
      });

      for (const action of ['READ', 'WRITE']) {
        const permission =
          await prisma.permission.findUniqueOrThrow({
            where: {
              resource_action: {
                resource: 'DOCUMENTS',
                action,
              },
            },
          });

        await prisma.rolePermission.create({
          data: {
            roleId,
            permissionId: permission.id,
          },
        });

        console.log(
          'PASS PERMISSION DOCUMENTAIRE :',
          'DOCUMENTS/' + action,
        );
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
      scanner = await startScanner();

      assert.ok(scanner.port > 0);

      backend = await startBackend(
        port,
        scanner.port,
      );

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

      const uploadRoot = '/app/uploads';

      const topic = TOPICS.DOCUMENT_UPLOADED(incidentId);

      const operationId = 'business-documentUploaded';

      const filename = `document-${randomUUID()}.txt`;

      const content = Buffer.from(
        `Document synthetique CI ${randomUUID()}\n`,
      );

      async function upload() {
        const form = new FormData();

        form.append('incidentId', incidentId);
        form.append('category', 'OTHER');

        form.append(
          'file',
          new Blob([content], {
            type: 'text/plain',
          }),
          filename,
        );

        return fetch(
          `http://127.0.0.1:${port}/files/upload`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
            },
            body: form,
            signal: AbortSignal.timeout(35000),
          },
        );
      }

      async function countDocuments() {
        return prisma.document.count({
          where: { tenantId },
        });
      }

      try {
        assert.deepEqual(
          await listFiles(uploadRoot),
          [],
          'Stockage CI initial non vide',
        );

        assert.equal(await countDocuments(), 0);

        await waitForSubscribers(topic, 0);

        ws.send(JSON.stringify({
          id: operationId,
          type: 'subscribe',
          payload: {
            query: `
              subscription Document($incidentId: ID!) {
                documentUploaded(incidentId: $incidentId) {
                  id
                  incidentId
                  timelineEventId
                  name
                  mimeType
                  sizeBytes
                  category
                  uploadedBy { id }
                  createdAt
                }
              }
            `,
            variables: { incidentId },
          },
        }));

        await waitForSubscribers(topic, 1);

        try {
          // 1. Verdict defavorable du simulateur.
          // Aucun fichier malveillant reel n'est utilise.

          scanner.state.verdict = 'stream: Test FOUND';

          let response = await upload();

          assert.equal(response.status, 422);

          await response.json();

          assert.equal(scanner.state.scans.length, 1);

          assert.deepEqual(
            scanner.state.scans[0].content,
            content,
          );

          assert.equal(
            scanner.state.scans[0].verdict,
            'stream: Test FOUND',
          );

          assert.equal(await countDocuments(), 0);

          assert.deepEqual(
            await listFiles(uploadRoot),
            [],
          );

          await messages.expectQuiet(
            200,
            'scanner-found',
          );

          console.log(
            'PASS DOCUMENT NEGATIF : scanner-found',
          );

          console.log(
            'PASS SCANNER CONTENU : scanner-found',
          );

          // 2. Upload autorise apres verdict favorable.

          scanner.state.verdict = 'stream: OK';

          response = await upload();

          assert.equal(response.status, 201);

          const document = await response.json();

          assert.ok(document.id);

          assert.equal(scanner.state.scans.length, 2);

          assert.deepEqual(
            scanner.state.scans[1].content,
            content,
          );

          assert.equal(
            scanner.state.scans[1].verdict,
            'stream: OK',
          );

          console.log(
            'PASS SCANNER CONTENU : scanner-ok',
          );

          const stored =
            await prisma.document.findUniqueOrThrow({
              where: { id: document.id },
              include: { incident: true },
            });

          assert.equal(stored.tenantId, tenantId);
          assert.equal(stored.incidentId, incidentId);

          assert.equal(
            stored.incident.tenantId,
            tenantId,
          );

          assert.equal(stored.uploadedById, userId);
          assert.equal(stored.name, filename);
          assert.equal(stored.mimeType, 'text/plain');
          assert.equal(stored.sizeBytes, content.length);
          assert.equal(stored.category, 'OTHER');
          assert.equal(stored.timelineEventId, null);
          assert.equal(stored.deletedAt, null);

          assert.equal(document.tenantId, tenantId);
          assert.equal(document.uploadedBy.id, userId);
          assert.equal(document.filePath, stored.filePath);

          assert.equal(await countDocuments(), 1);

          console.log(
            'PASS PERSISTANCE : documentUploaded',
          );

          assert.equal(
            path.posix.dirname(stored.filePath),
            `incidents/${incidentId}`,
          );

          const physicalPath = path.resolve(
            uploadRoot,
            stored.filePath,
          );

          assert.equal(
            path.dirname(physicalPath),
            path.join(
              uploadRoot,
              'incidents',
              incidentId,
            ),
          );

          assert.ok(
            (await fs.lstat(physicalPath)).isFile(),
          );

          assert.deepEqual(
            await fs.readFile(physicalPath),
            content,
          );

          assert.deepEqual(
            await listFiles(uploadRoot),
            [stored.filePath],
          );

          console.log(
            'PASS STOCKAGE PHYSIQUE : documentUploaded',
          );

          const message = await messages.next(10000);

          assert.equal(message.id, operationId);
          assert.equal(message.type, 'next');
          assert.equal(message.payload?.errors, undefined);

          assert.deepEqual(
            message.payload?.data?.documentUploaded,
            {
              id: stored.id,
              incidentId: stored.incidentId,
              timelineEventId: null,
              name: stored.name,
              mimeType: stored.mimeType,
              sizeBytes: stored.sizeBytes,
              category: stored.category,
              uploadedBy: { id: userId },
              createdAt: stored.createdAt.toISOString(),
            },
          );

          assert.equal(
            document.createdAt,
            stored.createdAt.toISOString(),
          );

          await messages.expectQuiet(
            200,
            'documentUploaded',
          );

          console.log(
            'PASS PRODUCTEUR METIER : documentUploaded',
          );

          console.log(
            'PASS RECEPTION WEBSOCKET : documentUploaded',
          );

          console.log(
            'PASS SILENCE PRODUCTEUR : documentUploaded',
          );

          // 3. Scanner indisponible : refus ferme.
          // Le document positif doit rester intact.

          await stopScanner(scanner);

          response = await upload();

          assert.equal(response.status, 503);

          await response.json();

          assert.equal(scanner.state.scans.length, 2);

          assert.equal(await countDocuments(), 1);

          assert.deepEqual(
            await listFiles(uploadRoot),
            [stored.filePath],
          );

          assert.deepEqual(
            await fs.readFile(physicalPath),
            content,
          );

          await messages.expectQuiet(
            200,
            'scanner-unavailable',
          );

          assert.deepEqual(scanner.state.errors, []);

          console.log(
            'PASS DOCUMENT NEGATIF : scanner-unavailable',
          );
        } finally {
          ws.send(JSON.stringify({
            id: operationId,
            type: 'complete',
          }));

          await waitForSubscribers(topic, 0);

          console.log(
            'PASS LIBERATION PRODUCTEUR : documentUploaded',
          );
        }

        assert.equal(backend.exitCode, null);
        assert.equal(backend.signalCode, null);

        const health = await fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: AbortSignal.timeout(2000) },
        );

        assert.equal(health.status, 200);

        console.log('PASS : HTTP 422/201/503');
        console.log('PASS : 2/2 contenus analyses controles');
        console.log('PASS : 2/2 refus documentaires');
        console.log('PASS : 1/1 producteur documentaire');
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

      await cleanup('fermeture scanner CI', async () => {
        await stopScanner(scanner);
      });

      await cleanup('stockage documentaire CI', async () => {
        if (!incidentId) return;

        assert.match(
          incidentId,
          /^[0-9a-f-]{36}$/i,
        );

        const root = '/app/uploads';

        const mountInfo = await fs.readFile(
          '/proc/self/mountinfo',
          'utf8',
        );

        assert.ok(
          mountInfo.split('\n').some(line => {
            const [left, right] = line.split(' - ');

            return (
              right &&
              left.split(' ')[4] === root &&
              right.split(' ')[0] === 'tmpfs'
            );
          }),
        );

        const directory = path.join(
          root,
          'incidents',
          incidentId,
        );

        assert.equal(
          path.dirname(directory),
          path.join(root, 'incidents'),
        );

        const remaining = await listFiles(root);

        for (const file of remaining) {
          assert.ok(
            file.startsWith(
              'incidents/' + incidentId + '/',
            ) ||
            file.startsWith('tmp/'),
            'Fichier hors perimetre CI',
          );

          const absolute = path.resolve(root, file);

          assert.ok(
            absolute.startsWith(root + '/'),
          );

          await fs.unlink(absolute);
        }

        assert.deepEqual(
          await listFiles(root),
          [],
        );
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

          await tx.document.deleteMany({
            where: { tenantId },
          });

          assert.equal(
            await tx.document.count({
              where: { tenantId },
            }),
            0,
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
