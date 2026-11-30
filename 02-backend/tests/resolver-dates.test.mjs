import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);

const buildDir = path.resolve(
  process.env.OPENCRISIS_TEST_BUILD_DIR ??
    fileURLToPath(
      new URL('../dist/', import.meta.url),
    ),
);

const timestamp =
  '2026-11-28T00:00:00.123Z';

const offsetTimestamp =
  '2026-11-28T01:00:00.123+01:00';

// Cette suite doit rester independante
// de la base et du transport Redis.

const pubsubPath = require.resolve(
  path.join(buildDir, 'pubsub.js'),
);

assert.equal(
  require.cache[pubsubPath],
  undefined,
  'Le transport PubSub est deja charge',
);

let transportCalls = 0;

function forbiddenTransportCall() {
  transportCalls++;

  throw new Error(
    'Transport PubSub interdit pendant ce test',
  );
}

require.cache[pubsubPath] = {
  id: pubsubPath,
  filename: pubsubPath,
  loaded: true,

  exports: {
    pubsub: {
      publish: forbiddenTransportCall,
      asyncIterator: forbiddenTransportCall,
    },

    TOPICS: {
      INCIDENT_CREATED: 'INCIDENT_CREATED',

      INCIDENT_STATUS_CHANGED: id =>
        `INCIDENT_STATUS_CHANGED_${id}`,

      DOCUMENT_UPLOADED: id =>
        `DOCUMENT_UPLOADED_${id}`,

      TIMELINE_EVENT_ADDED: id =>
        `TIMELINE_EVENT_ADDED_${id}`,

      LOG_ENTRY_ADDED: (id, cell) =>
        `LOG_ENTRY_ADDED_${id}_${cell}`,

      LOG_ENTRY_UPDATED: (id, cell) =>
        `LOG_ENTRY_UPDATED_${id}_${cell}`,
    },
  },
};

const { incidentResolvers } = require(
  path.join(buildDir, 'resolvers/incident.js'),
);

const { documentResolvers } = require(
  path.join(buildDir, 'resolvers/document.js'),
);

const { timelineResolvers } = require(
  path.join(buildDir, 'resolvers/timeline.js'),
);

const { logEntryResolvers } = require(
  path.join(buildDir, 'resolvers/logEntry.js'),
);

const groups = [
  {
    name: 'Incident',
    resolvers: incidentResolvers.Incident,
    fields: [
      'startedAt',
      'resolvedAt',
      'createdAt',
      'updatedAt',
    ],
  },

  {
    name: 'Document',
    resolvers: documentResolvers.Document,
    fields: ['createdAt'],
  },

  {
    name: 'TimelineEvent',
    resolvers: timelineResolvers.TimelineEvent,
    fields: [
      'occurredAt',
      'createdAt',
      'updatedAt',
    ],
  },

  {
    name: 'LogEntry',
    resolvers: logEntryResolvers.LogEntry,
    fields: [
      'editedAt',
      'createdAt',
      'updatedAt',
    ],
  },
];

assert.equal(
  groups.reduce(
    (total, group) => total + group.fields.length,
    0,
  ),
  11,
);

for (const group of groups) {
  for (const field of group.fields) {
    const resolver = group.resolvers[field];

    assert.equal(typeof resolver, 'function');

    const label = `${group.name}.${field}`;

    test(`${label} - Date Prisma`, () => {
      const fixture = {
        [field]: new Date(timestamp),
      };

      assert.equal(
        resolver(fixture),
        timestamp,
      );
    });

    test(`${label} - JSON Redis`, () => {
      const fixture = JSON.parse(
        JSON.stringify({
          [field]: new Date(timestamp),
        }),
      );

      assert.equal(
        typeof fixture[field],
        'string',
      );

      assert.equal(
        resolver(fixture),
        timestamp,
      );
    });

    test(`${label} - date invalide`, () => {
      assert.throws(
        () => resolver({
          [field]: 'invalid-date',
        }),
        RangeError,
      );
    });

    test(`${label} - decalage horaire`, () => {
      assert.equal(
        resolver({
          [field]: offsetTimestamp,
        }),
        timestamp,
      );
    });
  }
}

test('Incident.resolvedAt - null conserve', () => {
  assert.equal(
    incidentResolvers.Incident.resolvedAt({
      resolvedAt: null,
    }),
    null,
  );
});

test('LogEntry.editedAt - null conserve', () => {
  assert.equal(
    logEntryResolvers.LogEntry.editedAt({
      editedAt: null,
    }),
    null,
  );
});

test.after(() => {
  assert.equal(
    transportCalls,
    0,
    'Un appel PubSub inattendu a ete effectue',
  );
});
