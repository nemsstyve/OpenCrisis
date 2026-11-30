import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const buildDir =
  process.env.OPENCRISIS_TEST_BUILD_DIR ??
  fileURLToPath(new URL('../dist/', import.meta.url));

const {
  resolveRedisConfig,
  RedisConfigError,
} = require(
  path.join(
    buildDir,
    'utils',
    'redisConfig.js',
  ),
);

// Identifiants exclusivement synthetiques.
// Aucun secret reel ne doit etre charge.

const P =
  'rediss://publisher:fixture-publisher@redis.test:6379/0';

const S =
  'rediss://subscriber:fixture-subscriber@redis.test:6379/0';

const LEGACY =
  'redis://ci-redis:6379';

function secured(
  overrides = {},
) {
  return {
    NODE_ENV: 'production',
    REDIS_PUBLISHER_URL: P,
    REDIS_SUBSCRIBER_URL: S,
    ...overrides,
  };
}

function refused(env, code) {
  assert.throws(
    () => resolveRedisConfig(env),
    error => {
      assert.ok(
        error instanceof RedisConfigError,
      );

      assert.equal(error.code, code);

      assert.equal(
        error.message,
        '[redis-config] Configuration refusee : '
        + code,
      );

      return true;
    },
  );
}

test('redis config: production ACL TLS valide', () => {
  assert.deepEqual(
    resolveRedisConfig(secured()),
    {
      publisherUrl: P,
      subscriberUrl: S,
      mode: 'acl',
      tls: true,
    },
  );
});

test('redis config: resultat immutable', () => {
  assert.equal(
    Object.isFrozen(
      resolveRedisConfig(secured()),
    ),
    true,
  );
});

test('redis config: ACL sans TLS autorisee en test', () => {
  const result = resolveRedisConfig(
    secured({
      NODE_ENV: 'test',
      REDIS_PUBLISHER_URL:
        P.replace('rediss:', 'redis:'),
      REDIS_SUBSCRIBER_URL:
        S.replace('rediss:', 'redis:'),
    }),
  );

  assert.equal(result.mode, 'acl');
  assert.equal(result.tls, false);
});

test('redis config: legacy CI explicite', () => {
  assert.deepEqual(
    resolveRedisConfig({
      NODE_ENV: 'test',
      REDIS_URL: LEGACY,
    }),
    {
      publisherUrl: LEGACY,
      subscriberUrl: LEGACY,
      mode: 'legacy',
      tls: false,
    },
  );
});

test('redis config: legacy developpement explicite', () => {
  assert.equal(
    resolveRedisConfig({
      REDIS_URL: LEGACY,
    }).mode,
    'legacy',
  );
});

test('redis config: legacy TLS en developpement', () => {
  assert.equal(
    resolveRedisConfig({
      NODE_ENV: 'development',
      REDIS_URL: P,
    }).tls,
    true,
  );
});

test('redis config: normalisation endpoint', () => {
  const result = resolveRedisConfig(
    secured({
      REDIS_PUBLISHER_URL:
        'rediss://publisher:fixture-p@REDIS.test',
      REDIS_SUBSCRIBER_URL:
        'rediss://subscriber:fixture-s@redis.test:6379/0',
    }),
  );

  assert.equal(result.mode, 'acl');
});

test('redis config: environnement conserve', () => {
  const env = secured();
  const before = { ...env };

  resolveRedisConfig(env);

  assert.deepEqual(env, before);
});

const negatives = [
  [
    'environnement inconnu',
    secured({ NODE_ENV: 'invalid' }),
    'INVALID_ENVIRONMENT',
  ],
  [
    'production sans configuration',
    { NODE_ENV: 'production' },
    'MISSING_CONFIGURATION',
  ],
  [
    'test sans configuration',
    { NODE_ENV: 'test' },
    'MISSING_CONFIGURATION',
  ],
  [
    'producteur seul',
    secured({
      REDIS_SUBSCRIBER_URL: undefined,
    }),
    'PARTIAL_CONFIGURATION',
  ],
  [
    'consommateur seul',
    secured({
      REDIS_PUBLISHER_URL: undefined,
    }),
    'PARTIAL_CONFIGURATION',
  ],
  [
    'configuration mixte',
    secured({ REDIS_URL: LEGACY }),
    'AMBIGUOUS_CONFIGURATION',
  ],
  [
    'legacy interdit en production',
    {
      NODE_ENV: 'production',
      REDIS_URL: LEGACY,
    },
    'LEGACY_FORBIDDEN',
  ],
  [
    'TLS obligatoire en production',
    secured({
      REDIS_PUBLISHER_URL:
        P.replace('rediss:', 'redis:'),
      REDIS_SUBSCRIBER_URL:
        S.replace('rediss:', 'redis:'),
    }),
    'TLS_REQUIRED',
  ],
  [
    'identite commune',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace('subscriber:', 'publisher:'),
    }),
    'SHARED_IDENTITY',
  ],
  [
    'mot de passe commun',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace(
          'fixture-subscriber',
          'fixture-publisher',
        ),
    }),
    'SHARED_PASSWORD',
  ],
  [
    'identite default',
    secured({
      REDIS_PUBLISHER_URL:
        P.replace('publisher:', 'default:'),
    }),
    'DEFAULT_IDENTITY_FORBIDDEN',
  ],
  [
    'identite default encodee',
    secured({
      REDIS_PUBLISHER_URL:
        P.replace('publisher:', '%64efault:'),
    }),
    'DEFAULT_IDENTITY_FORBIDDEN',
  ],
  [
    'absence authentification',
    secured({
      REDIS_PUBLISHER_URL:
        'rediss://redis.test:6379',
    }),
    'MISSING_CREDENTIALS',
  ],
  [
    'mot de passe absent',
    secured({
      REDIS_PUBLISHER_URL:
        'rediss://publisher@redis.test:6379',
    }),
    'MISSING_CREDENTIALS',
  ],
  [
    'URL invalide',
    secured({
      REDIS_PUBLISHER_URL: 'invalid-url',
    }),
    'INVALID_URL',
  ],
  [
    'URL vide',
    secured({
      REDIS_PUBLISHER_URL: '',
    }),
    'INVALID_URL',
  ],
  [
    'protocole interdit',
    secured({
      REDIS_PUBLISHER_URL:
        P.replace('rediss:', 'https:'),
    }),
    'INVALID_PROTOCOL',
  ],
  [
    'serveurs distincts',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace('redis.test', 'other.test'),
    }),
    'ENDPOINT_MISMATCH',
  ],
  [
    'ports distincts',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace(':6379', ':6380'),
    }),
    'ENDPOINT_MISMATCH',
  ],
  [
    'protocoles distincts',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace('rediss:', 'redis:'),
    }),
    'ENDPOINT_MISMATCH',
  ],
  [
    'base non autorisee',
    secured({
      REDIS_PUBLISHER_URL:
        P.replace('/0', '/1'),
    }),
    'INVALID_DATABASE',
  ],
  [
    'parametres URL refuses',
    secured({
      REDIS_PUBLISHER_URL:
        P + '?option=invalid',
    }),
    'UNSUPPORTED_URL_OPTIONS',
  ],
  [
    'fragment URL refuse',
    secured({
      REDIS_PUBLISHER_URL:
        P + '#invalid',
    }),
    'UNSUPPORTED_URL_OPTIONS',
  ],
  [
    'espaces URL refuses',
    secured({
      REDIS_PUBLISHER_URL:
        ' ' + P,
    }),
    'INVALID_URL',
  ],
  [
    'identites equivalentes apres decodage',
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace(
          'subscriber:',
          '%70ublisher:',
        ),
    }),
    'SHARED_IDENTITY',
  ],
];

for (const [label, env, code] of negatives) {
  test(
    'redis config: rejet ' + label,
    () => refused(env, code),
  );
}

test('redis config: aucun secret dans erreur', () => {
  const sentinel =
    'SYNTHETIC_SECRET_MUST_NOT_LEAK';

  const env = secured({
    REDIS_PUBLISHER_URL:
      'https://publisher:' + sentinel
      + '@redis.test:6379',
  });

  assert.throws(
    () => resolveRedisConfig(env),
    error => {
      assert.equal(
        error.code,
        'INVALID_PROTOCOL',
      );

      assert.equal(
        String(error).includes(sentinel),
        false,
      );

      assert.equal(
        String(error.stack).includes(sentinel),
        false,
      );

      return true;
    },
  );
});


// VM130BRA : ambiguities syntaxiques et parite ioredis.

const strictSyntaxCases = [
  [
    'query vide',
    P + '?',
    'UNSUPPORTED_URL_OPTIONS',
  ],
  [
    'fragment vide',
    P + '#',
    'UNSUPPORTED_URL_OPTIONS',
  ],
  [
    'tabulation interne',
    P.replace('publisher', 'pub\tlisher'),
    'INVALID_URL',
  ],
  [
    'saut de ligne interne',
    P.replace('publisher', 'pub\nlisher'),
    'INVALID_URL',
  ],
  [
    'retour chariot interne',
    P.replace('publisher', 'pub\rlisher'),
    'INVALID_URL',
  ],
  [
    'caractere nul interne',
    P.replace('publisher', 'pub\x00lisher'),
    'INVALID_URL',
  ],
  [
    'caractere DEL interne',
    P.replace('publisher', 'pub\x7flisher'),
    'INVALID_URL',
  ],
  [
    'espace interne brut',
    P.replace('fixture-publisher', 'fixture publisher'),
    'INVALID_URL',
  ],
  [
    'protocole TLS majuscule',
    P.replace('rediss:', 'REDISS:'),
    'INVALID_URL',
  ],
  [
    'protocole TLS casse mixte',
    P.replace('rediss:', 'RedisS:'),
    'INVALID_URL',
  ],
  [
    'protocole sans double slash',
    P.replace('rediss://', 'rediss:'),
    'INVALID_URL',
  ],
];

for (const [label, candidate, code] of strictSyntaxCases) {
  test(
    'redis config BRA: rejet ' + label,
    () => refused(
      secured({
        REDIS_PUBLISHER_URL: candidate,
      }),
      code,
    ),
  );
}

const encodedCredentialCases = [
  ['arobase', '%40'],
  ['query', '%3F'],
  ['fragment', '%23'],
  ['espace', '%20'],
  ['deux-points', '%3A'],
  ['pourcentage', '%25'],
];

for (const [label, encoded] of encodedCredentialCases) {
  test(
    'redis config BRA: credential encode ' + label,
    () => {
      const candidate = P.replace(
        'fixture-publisher',
        'fixture' + encoded + 'publisher',
      );

      const result = resolveRedisConfig(
        secured({
          REDIS_PUBLISHER_URL: candidate,
        }),
      );

      assert.equal(result.publisherUrl, candidate);
      assert.equal(result.mode, 'acl');
      assert.equal(result.tls, true);
    },
  );
}

test('redis config BRA: query vide legacy refusee', () => {
  refused(
    {
      NODE_ENV: 'test',
      REDIS_URL: LEGACY + '?',
    },
    'UNSUPPORTED_URL_OPTIONS',
  );
});

test('redis config BRA: fragment vide legacy refuse', () => {
  refused(
    {
      NODE_ENV: 'test',
      REDIS_URL: LEGACY + '#',
    },
    'UNSUPPORTED_URL_OPTIONS',
  );
});

test('redis config BRA: syntaxe invalide consommateur', () => {
  refused(
    secured({
      REDIS_SUBSCRIBER_URL:
        S.replace('subscriber', 'sub\nscriber'),
    }),
    'INVALID_URL',
  );
});
