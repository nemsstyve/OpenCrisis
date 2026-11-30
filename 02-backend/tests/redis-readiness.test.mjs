import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const dist = process.env.OPENCRISIS_TEST_BUILD_DIR;

assert.ok(dist);

const {
  REDIS_STARTUP_TIMEOUT_MS,
  REDIS_PROBE_TIMEOUT_MS,
  RedisReadinessError,
  awaitRedisStartup,
  probeRedisReadiness,
} = require(
  path.join(
    dist,
    'utils/redisReadiness.js',
  ),
);

class FakeRedis extends EventEmitter {
  constructor(
    status = 'ready',
    response = 'PONG',
  ) {
    super();

    this.status = status;
    this.response = response;

    this.pings = 0;

    // Simule le listener permanent de PubSub.
    this.on('error', () => {});
  }

  async ping() {
    this.pings++;

    if (
      typeof this.response === 'function'
    ) {
      return await this.response();
    }

    return this.response;
  }

  ready() {
    this.status = 'ready';
    this.emit('ready');
  }

  endConnection() {
    this.status = 'end';
    this.emit('end');
  }
}

function clients(
  publisher = new FakeRedis(),
  subscriber = new FakeRedis(),
) {
  return {
    publisher,
    subscriber,
  };
}

function checkListeners(pair) {
  for (const client of [
    pair.publisher,
    pair.subscriber,
  ]) {
    assert.equal(
      client.listenerCount('ready'),
      0,
    );

    assert.equal(
      client.listenerCount('end'),
      0,
    );

    assert.equal(
      client.listenerCount('error'),
      1,
    );
  }
}

async function refused(operation, code) {
  await assert.rejects(
    operation,
    error => {
      assert.ok(
        error instanceof RedisReadinessError,
      );

      assert.equal(error.code, code);

      assert.equal(
        error.message,
        '[redis-readiness] ' + code,
      );

      assert.equal(
        error.cause,
        undefined,
      );

      return true;
    },
  );
}

test('readiness: constantes bornees', () => {
  assert.equal(
    REDIS_STARTUP_TIMEOUT_MS,
    5000,
  );

  assert.equal(
    REDIS_PROBE_TIMEOUT_MS,
    1000,
  );
});

test('readiness: deux clients deja disponibles', async () => {
  const pair = clients();

  await awaitRedisStartup(pair, 500);

  assert.equal(pair.publisher.pings, 1);
  assert.equal(pair.subscriber.pings, 1);

  checkListeners(pair);
});

test('readiness: attente des deux connexions', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis('connecting'),
  );

  const startup = awaitRedisStartup(
    pair,
    500,
  );

  await Promise.resolve();

  pair.publisher.ready();

  await Promise.resolve();

  assert.equal(pair.publisher.pings, 0);
  assert.equal(pair.subscriber.pings, 0);

  pair.subscriber.ready();

  await startup;

  assert.equal(pair.publisher.pings, 1);
  assert.equal(pair.subscriber.pings, 1);

  checkListeners(pair);
});

test('readiness: producteur disponible en premier', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis('connecting'),
  );

  const startup = awaitRedisStartup(
    pair,
    500,
  );

  await Promise.resolve();

  pair.subscriber.ready();

  await startup;

  checkListeners(pair);
});

test('readiness: consommateur disponible en premier', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis(),
  );

  const startup = awaitRedisStartup(
    pair,
    500,
  );

  await Promise.resolve();

  pair.publisher.ready();

  await startup;

  checkListeners(pair);
});

test('readiness: sonde normale positive', async () => {
  const pair = clients();

  await probeRedisReadiness(pair, 500);

  assert.equal(pair.publisher.pings, 1);
  assert.equal(pair.subscriber.pings, 1);

  checkListeners(pair);
});

test('readiness: PING en mode abonne RESP2', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis(
      'ready',
      ['pong', ''],
    ),
  );

  await probeRedisReadiness(pair, 500);

  checkListeners(pair);
});

test('readiness: deux clients identiques refuses au demarrage', async () => {
  const client = new FakeRedis();

  await refused(
    () => awaitRedisStartup(
      clients(client, client),
      500,
    ),
    'SHARED_CLIENT',
  );

  assert.equal(client.pings, 0);
});

test('readiness: deux clients identiques refuses en sonde', async () => {
  const client = new FakeRedis();

  await refused(
    () => probeRedisReadiness(
      clients(client, client),
      500,
    ),
    'SHARED_CLIENT',
  );

  assert.equal(client.pings, 0);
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
    'readiness: timeout invalide ' + value,
    async () => {
      const pair = clients();

      await refused(
        () => awaitRedisStartup(
          pair,
          value,
        ),
        'INVALID_TIMEOUT',
      );

      assert.equal(pair.publisher.pings, 0);
      assert.equal(pair.subscriber.pings, 0);
    },
  );
}

test('readiness: timeout invalide en sonde', async () => {
  await refused(
    () => probeRedisReadiness(
      clients(),
      0,
    ),
    'INVALID_TIMEOUT',
  );
});

for (const status of [
  'wait',
  'connecting',
  'connect',
  'reconnecting',
  'close',
  'end',
]) {
  test(
    'readiness: sonde refuse statut ' + status,
    async () => {
      const pair = clients(
        new FakeRedis(status),
        new FakeRedis(),
      );

      await refused(
        () => probeRedisReadiness(
          pair,
          500,
        ),
        'NOT_READY',
      );

      assert.equal(pair.publisher.pings, 0);
      assert.equal(pair.subscriber.pings, 0);

      checkListeners(pair);
    },
  );
}

test('readiness: consommateur indisponible', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis('reconnecting'),
  );

  await refused(
    () => probeRedisReadiness(pair, 500),
    'NOT_READY',
  );

  assert.equal(pair.publisher.pings, 0);
  assert.equal(pair.subscriber.pings, 0);
});

test('readiness: connexion deja terminee', async () => {
  const pair = clients(
    new FakeRedis('end'),
    new FakeRedis('connecting'),
  );

  await refused(
    () => awaitRedisStartup(pair, 500),
    'CONNECTION_ENDED',
  );

  checkListeners(pair);
});

test('readiness: fermeture pendant attente', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis('connecting'),
  );

  const pending = refused(
    () => awaitRedisStartup(pair, 500),
    'CONNECTION_ENDED',
  );

  await Promise.resolve();

  pair.publisher.endConnection();

  await pending;

  checkListeners(pair);
});

test('readiness: erreur connexion sans secret', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis('connecting'),
  );

  const pending = refused(
    () => awaitRedisStartup(pair, 500),
    'CONNECTION_ERROR',
  );

  await Promise.resolve();

  pair.subscriber.emit(
    'error',
    new Error(
      'FIXTURE_SENSITIVE_VALUE',
    ),
  );

  await pending;

  checkListeners(pair);
});

test('readiness: evenement ready incoherent', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis(),
  );

  const pending = refused(
    () => awaitRedisStartup(pair, 500),
    'NOT_READY',
  );

  await Promise.resolve();

  pair.publisher.emit('ready');

  await pending;

  checkListeners(pair);
});

test('readiness: timeout des deux connexions', async () => {
  const pair = clients(
    new FakeRedis('connecting'),
    new FakeRedis('connecting'),
  );

  await refused(
    () => awaitRedisStartup(pair, 30),
    'TIMEOUT',
  );

  assert.equal(pair.publisher.pings, 0);
  assert.equal(pair.subscriber.pings, 0);

  checkListeners(pair);
});

test('readiness: timeout du consommateur seul', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis('connecting'),
  );

  await refused(
    () => awaitRedisStartup(pair, 30),
    'TIMEOUT',
  );

  assert.equal(pair.publisher.pings, 0);
  assert.equal(pair.subscriber.pings, 0);

  checkListeners(pair);
});

test('readiness: echec PING producteur', async () => {
  const pair = clients(
    new FakeRedis(
      'ready',
      async () => {
        throw new Error(
          'FIXTURE_SENSITIVE_VALUE',
        );
      },
    ),
    new FakeRedis(),
  );

  await refused(
    () => probeRedisReadiness(pair, 500),
    'PING_FAILED',
  );

  checkListeners(pair);
});

test('readiness: echec PING consommateur', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis(
      'ready',
      async () => {
        throw new Error(
          'FIXTURE_SENSITIVE_VALUE',
        );
      },
    ),
  );

  await refused(
    () => awaitRedisStartup(pair, 500),
    'PING_FAILED',
  );

  checkListeners(pair);
});

for (const [label, value] of [
  ['chaine', 'OK'],
  ['null', null],
  ['booleen', true],
  ['tableau incomplet', ['pong']],
  ['tableau invalide', ['pong', 'invalid']],
]) {
  test(
    'readiness: PING invalide ' + label,
    async () => {
      const pair = clients(
        new FakeRedis('ready', value),
        new FakeRedis(),
      );

      await refused(
        () => probeRedisReadiness(
          pair,
          500,
        ),
        'INVALID_PING_RESPONSE',
      );

      checkListeners(pair);
    },
  );
}

test('readiness: PING bloque au demarrage', async () => {
  const pair = clients(
    new FakeRedis(
      'ready',
      () => new Promise(() => {}),
    ),
    new FakeRedis(),
  );

  await refused(
    () => awaitRedisStartup(pair, 30),
    'TIMEOUT',
  );

  checkListeners(pair);
});

test('readiness: PING bloque pendant sonde', async () => {
  const pair = clients(
    new FakeRedis(),
    new FakeRedis(
      'ready',
      () => new Promise(() => {}),
    ),
  );

  await refused(
    () => probeRedisReadiness(pair, 30),
    'TIMEOUT',
  );

  checkListeners(pair);
});

test('readiness: perte connexion pendant PING', async () => {
  const publisher = new FakeRedis();

  publisher.response = async () => {
    publisher.status = 'reconnecting';
    return 'PONG';
  };

  const pair = clients(
    publisher,
    new FakeRedis(),
  );

  await refused(
    () => probeRedisReadiness(pair, 500),
    'NOT_READY',
  );

  checkListeners(pair);
});

test('readiness: perte du premier client pendant PING du second', async () => {
  const publisher = new FakeRedis();

  const subscriber = new FakeRedis(
    'ready',
    async () => {
      publisher.status = 'reconnecting';
      return 'PONG';
    },
  );

  const pair = clients(
    publisher,
    subscriber,
  );

  await refused(
    () => probeRedisReadiness(pair, 500),
    'NOT_READY',
  );
});

test('readiness: perte de Redis puis retour disponible', async () => {
  const pair = clients();

  await probeRedisReadiness(pair, 500);

  pair.subscriber.status = 'reconnecting';

  await refused(
    () => probeRedisReadiness(pair, 500),
    'NOT_READY',
  );

  pair.subscriber.ready();

  await probeRedisReadiness(pair, 500);

  assert.equal(pair.publisher.pings, 2);
  assert.equal(pair.subscriber.pings, 2);

  checkListeners(pair);
});

test('readiness: rejet tardif apres timeout pris en charge', async () => {
  let lateReject;

  const pair = clients(
    new FakeRedis(
      'ready',
      () => new Promise(
        (_, reject) => {
          lateReject = reject;
        },
      ),
    ),
    new FakeRedis(),
  );

  await refused(
    () => probeRedisReadiness(pair, 30),
    'TIMEOUT',
  );

  assert.equal(
    typeof lateReject,
    'function',
  );

  lateReject(
    new Error(
      'FIXTURE_LATE_REJECTION',
    ),
  );

  await new Promise(
    resolve => setImmediate(resolve),
  );

  checkListeners(pair);
});

test('readiness: ecouteurs stables apres sondes repetees', async () => {
  const pair = clients();

  for (let index = 0; index < 20; index++) {
    await awaitRedisStartup(
      pair,
      500,
    );

    await probeRedisReadiness(
      pair,
      500,
    );

    checkListeners(pair);
  }

  assert.equal(pair.publisher.pings, 40);
  assert.equal(pair.subscriber.pings, 40);
});
