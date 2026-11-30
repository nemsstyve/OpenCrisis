import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;

if (!dist) {
  throw new Error('Backend compile de test requis');
}

const { isTenantMfaSatisfied } = require(
  path.join(dist, 'middleware/mfaPolicy.js')
);

test('tenant sans obligation MFA : acces conserve', () => {
  assert.equal(
    isTenantMfaSatisfied(false, null),
    true
  );
});

test('tenant MFA obligatoire : TOTP absent refuse', () => {
  assert.equal(
    isTenantMfaSatisfied(true, null),
    false
  );
});

test('tenant MFA obligatoire : TOTP active accepte', () => {
  assert.equal(
    isTenantMfaSatisfied(true, new Date()),
    true
  );
});

test('tenant MFA obligatoire : TOTP en attente refuse', () => {
  assert.equal(
    isTenantMfaSatisfied(true, undefined),
    false
  );
});

test('politique MFA absente : echec ferme', () => {
  assert.equal(
    isTenantMfaSatisfied(undefined, new Date()),
    false
  );
});

test('activation TOTP invalide : refusee', () => {
  assert.equal(
    isTenantMfaSatisfied(true, new Date(NaN)),
    false
  );
});
