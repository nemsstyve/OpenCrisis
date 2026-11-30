import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;
assert.ok(dist, 'OPENCRISIS_TEST_BUILD_DIR requis');

const {
  isSessionMfaSatisfied,
} = require(path.join(dist, 'middleware/mfaPolicy.js'));

test('MFA facultatif : session sans MFA acceptee', () => {
  assert.equal(
    isSessionMfaSatisfied(false, null, null),
    true,
  );
});

test('MFA obligatoire : TOTP absent refuse', () => {
  assert.equal(
    isSessionMfaSatisfied(true, null, null),
    false,
  );
});

test('MFA obligatoire : TOTP actif sans preuve refuse', () => {
  assert.equal(
    isSessionMfaSatisfied(true, new Date(), null),
    false,
  );
});

test('MFA obligatoire : TOTP et preuve valides acceptes', () => {
  assert.equal(
    isSessionMfaSatisfied(
      true,
      new Date('2026-11-27T12:00:00Z'),
      new Date('2026-11-27T12:01:00Z'),
    ),
    true,
  );
});

test('MFA obligatoire : preuve invalide refusee', () => {
  assert.equal(
    isSessionMfaSatisfied(
      true,
      new Date(),
      new Date('invalid'),
    ),
    false,
  );
});

test('Politique absente : refus par defaut', () => {
  assert.equal(
    isSessionMfaSatisfied(
      undefined,
      new Date(),
      new Date(),
    ),
    false,
  );
});

test('MFA obligatoire : preuve seule insuffisante', () => {
  assert.equal(
    isSessionMfaSatisfied(
      true,
      null,
      new Date(),
    ),
    false,
  );
});
