import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cancellableIterator,
} from '../src/middleware/cancellableIterator.ts';

const TIMEOUT = 3000;

const DONE = {
  value: undefined,
  done: true,
};

const emit = async () => 'emit';

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return {
    promise,
    resolve,
    reject,
  };
}

function deadline(promise, label, ms = 1000) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Timeout : ' + label));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function controlledSource({
  releaseOnReturn = true,
  returnError = null,
} = {}) {
  let nextCalls = 0;
  let returnCalls = 0;

  const pending = [];

  const source = {
    next() {
      nextCalls++;

      const operation = deferred();

      pending.push(operation);

      return operation.promise;
    },

    async return() {
      returnCalls++;

      if (releaseOnReturn) {
        while (pending.length) {
          pending.shift().resolve(DONE);
        }
      }

      if (returnError) throw returnError;

      return DONE;
    },

    [Symbol.asyncIterator]() {
      return this;
    },
  };

  function takePending() {
    assert.ok(
      pending.length > 0,
      'Aucune lecture en attente',
    );

    return pending.shift();
  }

  return {
    source,

    state() {
      return {
        nextCalls,
        returnCalls,
        pending: pending.length,
      };
    },

    push(value) {
      takePending().resolve({
        value,
        done: false,
      });
    },

    finish() {
      takePending().resolve(DONE);
    },

    fail(error) {
      takePending().reject(error);
    },
  };
}

async function waitForNext(fixture, count = 1) {
  const end = Date.now() + 1000;

  while (Date.now() < end) {
    if (
      fixture.state().nextCalls === count &&
      fixture.state().pending > 0
    ) {
      return;
    }

    await new Promise(resolve => {
      setTimeout(resolve, 5);
    });
  }

  assert.fail('Lecture source non atteinte');
}

function checkDone(result) {
  assert.deepEqual(result, DONE);
}

test(
  '01 - fermeture avant premiere lecture',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    checkDone(await iterator.return());
    checkDone(await iterator.next());

    assert.deepEqual(f.state(), {
      nextCalls: 0,
      returnCalls: 1,
      pending: 0,
    });
  },
);

test(
  '02 - fermeture pendant next sans evenement',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    checkDone(
      await deadline(
        iterator.return(),
        'return pendant next',
      ),
    );

    checkDone(
      await deadline(
        next,
        'next annule',
      ),
    );

    assert.equal(f.state().returnCalls, 1);
    assert.equal(f.state().pending, 0);
  },
);

test(
  '03 - annulation independante du next source',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource({
      releaseOnReturn: false,
    });

    let decisions = 0;

    const iterator = cancellableIterator(
      f.source,
      async () => {
        decisions++;
        return 'emit';
      },
    );

    const next = iterator.next();

    await waitForNext(f);

    checkDone(
      await deadline(iterator.return(), 'return'),
    );

    checkDone(
      await deadline(next, 'lecture annulee'),
    );

    // La source est volontairement non cooperative.
    // Sa reponse tardive ne doit pas etre diffusee.

    f.push('late');

    await new Promise(resolve => {
      setImmediate(resolve);
    });

    assert.equal(decisions, 0);
    assert.equal(f.state().returnCalls, 1);

    checkDone(await iterator.next());
  },
);

test(
  '04 - annulation pendant autorisation',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const entered = deferred();
    const authorization = deferred();

    const iterator = cancellableIterator(
      f.source,
      async () => {
        entered.resolve();
        return authorization.promise;
      },
    );

    const next = iterator.next();

    await waitForNext(f);

    f.push('sensitive-fixture');

    await deadline(
      entered.promise,
      'autorisation commencee',
    );

    checkDone(
      await deadline(iterator.return(), 'return'),
    );

    checkDone(
      await deadline(next, 'next annule'),
    );

    authorization.resolve('emit');

    await new Promise(resolve => {
      setImmediate(resolve);
    });

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '05 - lectures concurrentes et fermeture',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const pending = Array.from(
      { length: 10 },
      () => iterator.next(),
    );

    await waitForNext(f);

    checkDone(await iterator.return());

    const results = await deadline(
      Promise.all(pending),
      'lectures concurrentes',
    );

    for (const result of results) {
      checkDone(result);
    }

    assert.equal(f.state().nextCalls, 1);
    assert.equal(f.state().returnCalls, 1);
    assert.equal(f.state().pending, 0);
  },
);

test(
  '06 - return concurrent et idempotent',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    const results = await deadline(
      Promise.all(
        Array.from(
          { length: 10 },
          () => iterator.return(),
        ),
      ),
      'return multiples',
    );

    for (const result of results) {
      checkDone(result);
    }

    checkDone(await next);

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '07 - propagation entre wrappers imbriques',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const inner = cancellableIterator(
      f.source,
      emit,
    );

    const outer = cancellableIterator(
      inner,
      emit,
    );

    const next = outer.next();

    await waitForNext(f);

    checkDone(
      await deadline(
        outer.return(),
        'return imbrique',
      ),
    );

    checkDone(
      await deadline(
        next,
        'next imbrique',
      ),
    );

    checkDone(await inner.next());

    assert.equal(f.state().returnCalls, 1);
    assert.equal(f.state().pending, 0);
  },
);

test(
  '08 - skip puis emit sans fermeture',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      async value => (
        value === 'local' ? 'emit' : 'skip'
      ),
    );

    const next = iterator.next();

    await waitForNext(f, 1);

    f.push('foreign');

    await waitForNext(f, 2);

    f.push('local');

    assert.deepEqual(
      await deadline(next, 'filtrage'),
      {
        value: 'local',
        done: false,
      },
    );

    assert.equal(f.state().returnCalls, 0);

    checkDone(await iterator.return());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '09 - decision close sans diffusion',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      async () => 'close',
    );

    const next = iterator.next();

    await waitForNext(f);

    f.push('denied');

    checkDone(
      await deadline(next, 'decision close'),
    );

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '10 - fin naturelle de la source',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    f.finish();

    checkDone(await next);
    checkDone(await iterator.return());
    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '11 - erreur source et fermeture',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    const error = new Error('source-error');

    const rejected = assert.rejects(
      next,
      actual => actual === error,
    );

    f.fail(error);

    await deadline(rejected, 'erreur source');

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '12 - erreur de verification et fermeture',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const error = new Error('decision-error');

    const iterator = cancellableIterator(
      f.source,
      async () => {
        throw error;
      },
    );

    const next = iterator.next();

    await waitForNext(f);

    const rejected = assert.rejects(
      next,
      actual => actual === error,
    );

    f.push('fixture');

    await deadline(rejected, 'erreur decision');

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '13 - erreur tardive apres annulation',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource({
      releaseOnReturn: false,
    });

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    checkDone(await iterator.return());
    checkDone(await next);

    f.fail(
      new Error('late-source-error'),
    );

    // node:test detecte les rejets non geres.

    await new Promise(resolve => {
      setImmediate(resolve);
    });

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '14 - throw ferme la source et conserve erreur',
  { timeout: TIMEOUT },
  async () => {
    const f = controlledSource();

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    const error = new Error('caller-error');

    await assert.rejects(
      iterator.throw(error),
      actual => actual === error,
    );

    checkDone(await next);
    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '15 - erreur fermeture conservee',
  { timeout: TIMEOUT },
  async () => {
    const error = new Error('return-error');

    const f = controlledSource({
      returnError: error,
    });

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    await assert.rejects(
      iterator.return(),
      actual => actual === error,
    );

    checkDone(await next);

    await assert.rejects(
      iterator.return(),
      actual => actual === error,
    );

    assert.equal(f.state().returnCalls, 1);
  },
);

test(
  '16 - erreur initiale prioritaire sur nettoyage',
  { timeout: TIMEOUT },
  async () => {
    const primary = new Error('primary-error');

    const f = controlledSource({
      returnError: new Error('cleanup-error'),
    });

    const iterator = cancellableIterator(
      f.source,
      emit,
    );

    const next = iterator.next();

    await waitForNext(f);

    const rejected = assert.rejects(
      next,
      actual => actual === primary,
    );

    f.fail(primary);

    await deadline(rejected, 'erreur primaire');

    checkDone(await iterator.next());

    assert.equal(f.state().returnCalls, 1);
  },
);
