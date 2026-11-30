import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';

import {
  createRequire,
} from 'node:module';

const require = createRequire(import.meta.url);

const buildDir =
  process.env.OPENCRISIS_TEST_BUILD_DIR;

const modulePath =
  process.env.OPENCRISIS_EVENT_PUBLISHER_MODULE ||
  path.resolve(
    buildDir || path.join(
      import.meta.dirname,
      '../dist',
    ),
    'utils/businessEventPublisher.js',
  );

const {
  publishBusinessEvent,
} = require(modulePath);

const families = [
  'incidentCreated',
  'incidentStatusChanged',
  'timelineEventAdded',
  'logEntryAdded',
  'logEntryUpdated',
  'documentUploaded',
];

async function captureLogs(operation) {
  const original = console.error;
  const logs = [];

  console.error = (...args) => {
    logs.push(args);
  };

  try {
    await operation(logs);
  } finally {
    console.error = original;
  }
}

for (const family of families) {
  test(
    family + ' : successful publication',
    async () => {
      await captureLogs(async logs => {
        let calls = 0;

        const result = await publishBusinessEvent(
          family,
          async () => {
            calls++;

            return undefined;
          },
        );

        assert.equal(result, true);
        assert.equal(calls, 1);
        assert.deepEqual(logs, []);
      });
    },
  );

  test(
    family + ' : asynchronous rejection',
    async () => {
      await captureLogs(async logs => {
        let calls = 0;

        const result = await publishBusinessEvent(
          family,
          async () => {
            calls++;

            throw new Error(
              'PRIVATE_REDIS_PASSWORD_TEST',
            );
          },
        );

        assert.equal(result, false);
        assert.equal(calls, 1);

        assert.deepEqual(logs, [
          [
            '[events] publication failed:',
            family,
          ],
        ]);

        assert.ok(
          !JSON.stringify(logs).includes(
            'PRIVATE_REDIS_PASSWORD_TEST',
          ),
        );
      });
    },
  );

  test(
    family + ' : synchronous exception',
    async () => {
      await captureLogs(async logs => {
        const result = await publishBusinessEvent(
          family,
          () => {
            throw new Error(
              'PRIVATE_PAYLOAD_TEST',
            );
          },
        );

        assert.equal(result, false);

        assert.deepEqual(logs, [
          [
            '[events] publication failed:',
            family,
          ],
        ]);

        assert.ok(
          !JSON.stringify(logs).includes(
            'PRIVATE_PAYLOAD_TEST',
          ),
        );
      });
    },
  );
}

test(
  'publication starts immediately without blocking caller',
  async () => {
    let calls = 0;
    let release;

    const pending = new Promise(resolve => {
      release = resolve;
    });

    const publication = publishBusinessEvent(
      'incidentCreated',
      () => {
        calls++;

        return pending;
      },
    );

    assert.equal(calls, 1);

    let completed = false;

    publication.then(() => {
      completed = true;
    });

    await Promise.resolve();

    assert.equal(completed, false);

    release();

    assert.equal(await publication, true);
  },
);

test(
  'rejected fire-and-forget publication does not escape',
  async () => {
    await captureLogs(async logs => {
      void publishBusinessEvent(
        'incidentCreated',
        () => Promise.reject(
          new Error('PRIVATE_TEST_ERROR'),
        ),
      );

      await new Promise(resolve => {
        setImmediate(resolve);
      });

      assert.deepEqual(logs, [
        [
          '[events] publication failed:',
          'incidentCreated',
        ],
      ]);
    });
  },
);

test(
  'logging failure does not create another rejection',
  async () => {
    const original = console.error;

    console.error = () => {
      throw new Error('LOGGER_UNAVAILABLE');
    };

    try {
      const result = await publishBusinessEvent(
        'documentUploaded',
        () => Promise.reject(
          new Error('REDIS_UNAVAILABLE'),
        ),
      );

      assert.equal(result, false);
    } finally {
      console.error = original;
    }
  },
);
