import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const dist =
  process.env.OPENCRISIS_TEST_BUILD_DIR;

assert.ok(dist);

const {
  POSTGRES_STARTUP_TIMEOUT_MS,
  POSTGRES_PROBE_TIMEOUT_MS,
  PostgresReadinessError,
  createPostgresReadiness,
} = require(
  path.join(
    dist,
    'utils/postgresReadiness.js',
  ),
);

const healthy = () => [{ ready: 1 }];

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });

  return { promise, resolve, reject };
}

async function refused(operation, code) {
  await assert.rejects(
    operation,
    error => {
      assert.ok(
        error instanceof PostgresReadinessError,
      );

      assert.equal(error.code, code);

      assert.equal(
        error.message,
        '[postgres-readiness] ' + code,
      );

      assert.equal(error.cause, undefined);

      return true;
    },
  );
}

test('postgres readiness: constantes bornees', () => {
  assert.equal(
    POSTGRES_STARTUP_TIMEOUT_MS,
    5000,
  );

  assert.equal(
    POSTGRES_PROBE_TIMEOUT_MS,
    1000,
  );
});

test('postgres readiness: demarrage positif', async () => {
  let calls = 0;

  const readiness = createPostgresReadiness(
    async () => {
      calls++;
      return healthy();
    },
  );

  await readiness.awaitStartup(500);

  assert.equal(calls, 1);
  assert.equal(readiness.hasInFlightQuery(), false);
});

test('postgres readiness: sonde positive', async () => {
  const readiness = createPostgresReadiness(
    async () => healthy(),
  );

  await readiness.probe(500);

  assert.equal(readiness.hasInFlightQuery(), false);
});

test('postgres readiness: nouvelle requete apres succes', async () => {
  let calls = 0;

  const readiness = createPostgresReadiness(
    async () => {
      calls++;
      return healthy();
    },
  );

  await readiness.probe(500);
  await readiness.probe(500);

  assert.equal(calls, 2);
});

test('postgres readiness: configuration immutable', () => {
  const readiness = createPostgresReadiness(
    async () => healthy(),
  );

  assert.equal(Object.isFrozen(readiness), true);
});

test('postgres readiness: callback invalide', () => {
  assert.throws(
    () => createPostgresReadiness(null),
    error =>
      error instanceof PostgresReadinessError &&
      error.code === 'INVALID_QUERY',
  );
});

for (const value of [
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  60001,
]) {
  test(
    'postgres readiness: timeout invalide ' + value,
    async () => {
      let calls = 0;

      const readiness = createPostgresReadiness(
        async () => {
          calls++;
          return healthy();
        },
      );

      await refused(
        () => readiness.probe(value),
        'INVALID_TIMEOUT',
      );

      assert.equal(calls, 0);
      assert.equal(
        readiness.hasInFlightQuery(),
        false,
      );
    },
  );
}

test('postgres readiness: timeout demarrage invalide', async () => {
  const readiness = createPostgresReadiness(
    async () => healthy(),
  );

  await refused(
    () => readiness.awaitStartup(0),
    'INVALID_TIMEOUT',
  );
});

for (const [label, value] of [
  ['null', null],
  ['undefined', undefined],
  ['objet', { ready: 1 }],
  ['tableau vide', []],
  ['plusieurs lignes', [{ ready: 1 }, { ready: 1 }]],
  ['ligne nulle', [null]],
  ['ligne tableau', [[1]]],
  ['champ absent', [{}]],
  ['valeur incorrecte', [{ ready: 0 }]],
  ['chaine', [{ ready: '1' }]],
  ['booleen', [{ ready: true }]],
  ['bigint', [{ ready: 1n }]],
  ['champ herite', [Object.create({ ready: 1 })]],
]) {
  test(
    'postgres readiness: reponse invalide ' + label,
    async () => {
      const readiness = createPostgresReadiness(
        async () => value,
      );

      await refused(
        () => readiness.probe(500),
        'INVALID_RESPONSE',
      );

      assert.equal(
        readiness.hasInFlightQuery(),
        false,
      );
    },
  );
}

test('postgres readiness: erreur SQL sans secret', async () => {
  const readiness = createPostgresReadiness(
    async () => {
      throw new Error(
        'FIXTURE_DATABASE_SENSITIVE_VALUE',
      );
    },
  );

  await refused(
    () => readiness.awaitStartup(500),
    'QUERY_FAILED',
  );

  assert.equal(readiness.hasInFlightQuery(), false);
});

test('postgres readiness: erreur synchrone sans secret', async () => {
  const readiness = createPostgresReadiness(
    () => {
      throw new Error('FIXTURE_SYNC_SECRET');
    },
  );

  await refused(
    () => readiness.probe(500),
    'QUERY_FAILED',
  );
});

test('postgres readiness: reprise apres erreur SQL', async () => {
  let calls = 0;

  const readiness = createPostgresReadiness(
    async () => {
      calls++;

      if (calls === 1) {
        throw new Error('FIXTURE_FAILURE');
      }

      return healthy();
    },
  );

  await refused(
    () => readiness.probe(500),
    'QUERY_FAILED',
  );

  await readiness.probe(500);

  assert.equal(calls, 2);
});

test('postgres readiness: vingt sondes concurrentes mutualisees', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  const probes = Array.from(
    { length: 20 },
    () => readiness.probe(1000),
  );

  await Promise.resolve();

  assert.equal(calls, 1);

  assert.equal(
    readiness.hasInFlightQuery(),
    true,
  );

  work.resolve(healthy());

  await Promise.all(probes);

  assert.equal(calls, 1);

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );
});

test('postgres readiness: demarrage et sonde mutualises', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  const startup = readiness.awaitStartup(1000);
  const probe = readiness.probe(1000);

  await Promise.resolve();

  assert.equal(calls, 1);

  work.resolve(healthy());

  await Promise.all([startup, probe]);

  assert.equal(calls, 1);
});

test('postgres readiness: timeout demarrage borne', async () => {
  const work = deferred();

  const readiness = createPostgresReadiness(
    () => work.promise,
  );

  await refused(
    () => readiness.awaitStartup(30),
    'TIMEOUT',
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    true,
  );

  work.resolve(healthy());

  await new Promise(
    resolve => setImmediate(resolve),
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );
});

test('postgres readiness: timeout sonde ne libere pas requete SQL', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  await refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    true,
  );

  await refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  assert.equal(calls, 1);

  work.resolve(healthy());

  await new Promise(
    resolve => setImmediate(resolve),
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );
});

test('postgres readiness: sondes avec delais independants', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  const short = refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  const long = readiness.probe(1000);

  await short;

  assert.equal(calls, 1);

  work.resolve(healthy());

  await long;

  assert.equal(calls, 1);
  assert.equal(readiness.hasInFlightQuery(), false);
});

test('postgres readiness: vingt sondes apres timeout sans accumulation SQL', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  await refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  await Promise.all(
    Array.from(
      { length: 20 },
      () => refused(
        () => readiness.probe(30),
        'TIMEOUT',
      ),
    ),
  );

  assert.equal(calls, 1);

  assert.equal(
    readiness.hasInFlightQuery(),
    true,
  );

  work.resolve(healthy());

  await new Promise(
    resolve => setImmediate(resolve),
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );
});

test('postgres readiness: rejet tardif pris en charge', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;

      return calls === 1
        ? work.promise
        : Promise.resolve(healthy());
    },
  );

  await refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  work.reject(
    new Error('FIXTURE_LATE_SECRET'),
  );

  await new Promise(
    resolve => setImmediate(resolve),
  );

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );

  await readiness.probe(500);

  assert.equal(calls, 2);
});

test('postgres readiness: erreur concurrente mutualisee', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;
      return work.promise;
    },
  );

  const probes = Array.from(
    { length: 10 },
    () => refused(
      () => readiness.probe(1000),
      'QUERY_FAILED',
    ),
  );

  await Promise.resolve();

  assert.equal(calls, 1);

  work.reject(new Error('FIXTURE_SHARED_SECRET'));

  await Promise.all(probes);

  assert.equal(calls, 1);

  assert.equal(
    readiness.hasInFlightQuery(),
    false,
  );
});

test('postgres readiness: recuperation apres timeout', async () => {
  const work = deferred();

  let calls = 0;

  const readiness = createPostgresReadiness(
    () => {
      calls++;

      return calls === 1
        ? work.promise
        : Promise.resolve(healthy());
    },
  );

  await refused(
    () => readiness.probe(30),
    'TIMEOUT',
  );

  work.resolve(healthy());

  await new Promise(
    resolve => setImmediate(resolve),
  );

  await readiness.probe(500);

  assert.equal(calls, 2);
});

test('postgres readiness: instances independantes', async () => {
  let first = 0;
  let second = 0;

  const a = createPostgresReadiness(
    async () => {
      first++;
      return healthy();
    },
  );

  const b = createPostgresReadiness(
    async () => {
      second++;
      return healthy();
    },
  );

  await Promise.all([
    a.probe(500),
    b.probe(500),
  ]);

  assert.equal(first, 1);
  assert.equal(second, 1);
});
