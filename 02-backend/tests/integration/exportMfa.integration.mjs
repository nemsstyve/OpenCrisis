import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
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
  throw new Error('Laboratoire export MFA isole requis');
}

const express = require('express');
const jwt = require('jsonwebtoken');
const { prisma } = require(path.join(dist, 'prisma.js'));
const exportRouter = require(path.join(dist, 'routes/export.js')).default;
const { pubsub } = require(path.join(dist, 'pubsub.js'));
const { getUserReadableResources } = require(
  path.join(dist, 'middleware/httpPermission.js')
);

test('Exports PDF/XLSX : refus MFA explicite', { timeout: 30000 }, async () => {
  const id = randomUUID();
  const tenantId = randomUUID();
  let server;

  try {
    await prisma.tenant.create({
      data: {
        id: tenantId,
        name: 'Integration exports MFA',
        slug: `export-mfa-${id}`,
      },
    });

    const user = await prisma.user.create({
      data: {
        id,
        tenantId,
        email: `export-${id}@integration.invalid`,
        passwordHash: 'integration-only',
        firstName: 'Test',
        lastName: 'Export',
        isActive: true,
        mustChangePassword: false,
      },
    });

    const role = await prisma.role.create({
      data: {
        tenantId,
        name: `export-reader-${id}`,
        isSystem: false,
      },
    });

    const permission = await prisma.permission.upsert({
      where: {
        resource_action: {
          resource: 'MAIN_COURANTE_DIR',
          action: 'READ',
        },
      },
      update: {},
      create: {
        resource: 'MAIN_COURANTE_DIR',
        action: 'READ',
      },
    });

    await prisma.roleAssignment.create({
      data: { userId: id, roleId: role.id },
    });

    await prisma.rolePermission.create({
      data: { roleId: role.id, permissionId: permission.id },
    });

    const session = await prisma.authSession.create({
      data: {
        userId: id,
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    const incident = await prisma.incident.create({
      data: {
        tenantId,
        name: 'Incident integration exports',
        createdById: id,
      },
    });

    const resources = await getUserReadableResources(id);
    assert.ok(
      resources.has('MAIN_COURANTE_DIR'),
      'Fixture invalide : permission de lecture absente'
    );

    const token = jwt.sign(
      {
        userId: id,
        email: user.email,
        sessionVersion: user.sessionVersion,
        sessionId: session.id,
      },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    const app = express();
    app.use('/export', exportRouter);

    server = await new Promise(resolve => {
      const http = app.listen(0, '127.0.0.1', () => resolve(http));
    });

    await prisma.tenant.update({
      where: { id: tenantId },
      data: { mfaRequired: true },
    });

    const base = `http://127.0.0.1:${server.address().port}`;

    for (const format of ['pdf', 'xlsx']) {
      const response = await fetch(
        `${base}/export/${incident.id}/${format}`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        }
      );

      assert.equal(response.status, 403, `${format} : HTTP 403`);
      assert.match(
        response.headers.get('content-type') ?? '',
        /application\/json/,
        `${format} : aucune sortie binaire autorisee`
      );

      const body = await response.json();

      console.log(`${format.toUpperCase()} : HTTP ${response.status}, ${body.error}`);

      assert.equal(
        body.error,
        'Authentification multifacteur requise',
        `${format} : motif MFA explicite attendu`
      );
    }

    // MFA_SESSION_PROOF_HTTP_NEGATIVE :
    // TOTP actif, mais session sans preuve du second facteur.
    const sessionWithoutMfa =
      await prisma.authSession.findUniqueOrThrow({
        where: { id: session.id },
      });

    assert.equal(
      sessionWithoutMfa.mfaVerifiedAt,
      null,
      'La session doit etre sans preuve MFA'
    );

    await prisma.totpCredential.create({
      data: {
        userId: id,
        enabledAt: new Date(Date.now() - 60000),
      },
    });

    console.log('TEST : TOTP actif sans preuve MFA de session');

    for (const format of ['pdf', 'xlsx']) {
      const response = await fetch(
        `${base}/export/${incident.id}/${format}`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        }
      );

      const status = response.status;
      const contentType = response.headers.get('content-type') ?? '';
      const body = await response.arrayBuffer();

      console.log(
        `${format.toUpperCase()} : statut ${status}, ` +
        `type ${contentType}, octets ${body.byteLength}`
      );

      assert.equal(
        status,
        403,
        `${format} : session sans preuve MFA doit etre refusee`
      );

      assert.match(contentType, /application\/json/);

      const error = JSON.parse(
        new TextDecoder().decode(body)
      );

      assert.equal(
        error.error,
        'Authentification multifacteur requise'
      );
    }

    // MFA_SESSION_PROOF_EXPORT_POSITIVE
    // Le meme JWT devient autorise apres validation MFA.
    const credential =
      await prisma.totpCredential.findUniqueOrThrow({
        where: { userId: id },
        select: { enabledAt: true },
      });

    assert.ok(
      credential.enabledAt,
      'Le TOTP doit etre actif'
    );

    const verifiedAt = new Date();

    assert.ok(
      verifiedAt.getTime() >= credential.enabledAt.getTime(),
      'Preuve MFA anterieure a activation TOTP'
    );

    await prisma.authSession.update({
      where: { id: session.id },
      data: { mfaVerifiedAt: verifiedAt },
    });

    try {
      console.log(
        'TEST : exports PDF/XLSX avec preuve MFA de session'
      );

      for (const format of ['pdf', 'xlsx']) {
        const response = await fetch(
          `${base}/export/${incident.id}/${format}`,
          {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(10000),
          }
        );

        const contentType =
          response.headers.get('content-type') ?? '';

        const output = Buffer.from(
          await response.arrayBuffer()
        );

        console.log(
          `${format.toUpperCase()} : statut ${response.status}, ` +
          `type ${contentType}, octets ${output.length}`
        );

        assert.equal(
          response.status,
          200,
          `${format} : export autorise apres MFA attendu`
        );

        assert.ok(
          output.length > 0,
          `${format} : document exporte vide`
        );

        if (format === 'pdf') {
          assert.ok(
            output.subarray(0, 5).equals(
              Buffer.from('%PDF-')
            ),
            'Signature PDF attendue'
          );
        } else {
          assert.ok(
            output.subarray(0, 2).equals(
              Buffer.from('PK')
            ),
            'Signature XLSX ZIP attendue'
          );
        }
      }

      console.log(
        'PASS : PDF et XLSX autorises apres MFA valide'
      );
    } finally {
      await prisma.authSession.update({
        where: { id: session.id },
        data: { mfaVerifiedAt: null },
      });
    }
  } finally {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close(err => err ? reject(err) : resolve());
      });
    }
    await prisma.totpCredential.deleteMany({
      where: { userId: id },
    });
    await pubsub.close();
    await prisma.$disconnect();
  }
});
