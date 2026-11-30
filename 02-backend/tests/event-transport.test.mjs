import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

const buildDir = process.env.OPENCRISIS_TEST_BUILD_DIR
  ?? '/app/dist';

const {
  deserializeTransportEvent,
  isTransportEnvelope,
  validateActivityEvent,
} = require(
  path.join(buildDir, 'middleware/eventTransport.js')
);

const INCIDENT_A = 'synthetic-incident-a';
const INCIDENT_B = 'synthetic-incident-b';

const CELLS = ['DIRECTIONAL', 'OPERATIONAL', 'SHARED'];

const EVENT_KEYS = [
  'logEntryAdded',
  'logEntryUpdated',
];

const TIMELINE_KEY = 'timelineEventAdded';

const TIMELINE_CHANNEL =
  `TIMELINE_EVENT_ADDED_${INCIDENT_A}`;

function topic(eventKey, incidentId, cell) {
  const prefix = eventKey === 'logEntryAdded'
    ? 'LOG_ENTRY_ADDED'
    : 'LOG_ENTRY_UPDATED';

  return `${prefix}_${incidentId}_${cell}`;
}

function envelope(channel, payload) {
  return deserializeTransportEvent(
    Buffer.from(JSON.stringify(payload)),
    { channel }
  );
}

function timelinePayload(incidentId = INCIDENT_A) {
  return {
    timelineEventAdded: {
      id: 'synthetic-timeline-event',
      incidentId,
    },
  };
}

function logPayload(
  eventKey,
  cell,
  incidentId = INCIDENT_A,
) {
  return {
    [eventKey]: {
      id: 'synthetic-log-entry',
      incidentId,
      cell,
    },
  };
}

function timelineContract() {
  return {
    eventKey: TIMELINE_KEY,
    incidentId: INCIDENT_A,
  };
}

function logContract(eventKey, cells = CELLS) {
  return {
    eventKey,
    incidentId: INCIDENT_A,
    cells,
  };
}

test('transport: deserialisation Buffer', () => {
  const value = envelope(
    TIMELINE_CHANNEL,
    timelinePayload()
  );

  assert.equal(isTransportEnvelope(value), true);
  assert.equal(value.channel, TIMELINE_CHANNEL);
  assert.deepEqual(value.payload, timelinePayload());
});

test('transport: deserialisation string', () => {
  const value = deserializeTransportEvent(
    JSON.stringify(timelinePayload()),
    { channel: TIMELINE_CHANNEL }
  );

  assert.equal(isTransportEnvelope(value), true);
});

test('transport: enveloppe externe gelee', () => {
  const value = envelope(
    TIMELINE_CHANNEL,
    timelinePayload()
  );

  assert.equal(Object.isFrozen(value), true);

  assert.throws(() => {
    value.channel = 'other-channel';
  }, TypeError);
});

test('transport: canal reel distinct du payload', () => {
  const value = envelope(TIMELINE_CHANNEL, {
    ...timelinePayload(),
    channel: 'fake-channel',
  });

  assert.equal(value.channel, TIMELINE_CHANNEL);
  assert.equal(value.payload.channel, 'fake-channel');

  assert.equal(
    validateActivityEvent(value, timelineContract()),
    null
  );
});

const INVALID_RAW = [
  ['JSON invalide', '{invalid-json'],
  ['null', 'null'],
  ['tableau', '[]'],
  ['chaine', '"invalid"'],
  ['nombre', '42'],
  ['booleen true', 'true'],
  ['booleen false', 'false'],
  ['message vide', ''],
];

for (const [label, raw] of INVALID_RAW) {
  test(`transport: rejet ${label}`, () => {
    const value = deserializeTransportEvent(
      Buffer.from(raw),
      { channel: TIMELINE_CHANNEL }
    );

    assert.equal(value, null);
    assert.equal(isTransportEnvelope(value), false);
  });
}

const INVALID_CONTEXTS = [
  ['contexte absent', undefined],
  ['contexte null', null],
  ['canal absent', {}],
  ['canal vide', { channel: '' }],
  ['canal blanc', { channel: '   ' }],
  ['canal numerique', { channel: 42 }],
  [
    'abonnement pattern',
    {
      channel: TIMELINE_CHANNEL,
      pattern: '*',
    },
  ],
];

for (const [label, context] of INVALID_CONTEXTS) {
  test(`transport: rejet ${label}`, () => {
    assert.equal(
      deserializeTransportEvent(
        JSON.stringify(timelinePayload()),
        context
      ),
      null
    );
  });
}

const UNTRUSTED_VALUES = [
  ['null', null],
  ['undefined', undefined],
  ['chaine brute', '{"event":{}}'],
  ['Buffer brut', Buffer.from('{}')],
  ['tableau brut', []],
  ['objet brut', timelinePayload()],
  [
    'fausse enveloppe JSON',
    {
      channel: TIMELINE_CHANNEL,
      payload: timelinePayload(),
      transportMarker: true,
    },
  ],
];

for (const [label, value] of UNTRUSTED_VALUES) {
  test(`transport: rejet ${label}`, () => {
    assert.equal(isTransportEnvelope(value), false);

    assert.equal(
      validateActivityEvent(value, timelineContract()),
      null
    );
  });
}

test('timeline: contrat conforme', () => {
  const payload = timelinePayload();

  assert.deepEqual(
    validateActivityEvent(
      envelope(TIMELINE_CHANNEL, payload),
      timelineContract()
    ),
    payload
  );
});

const INVALID_TIMELINE = [
  [
    'incident etranger',
    TIMELINE_CHANNEL,
    timelinePayload(INCIDENT_B),
  ],
  [
    'canal etranger',
    `TIMELINE_EVENT_ADDED_${INCIDENT_B}`,
    timelinePayload(),
  ],
  [
    'cle incorrecte',
    TIMELINE_CHANNEL,
    { logEntryAdded: { incidentId: INCIDENT_A } },
  ],
  [
    'cle supplementaire',
    TIMELINE_CHANNEL,
    { ...timelinePayload(), extra: true },
  ],
  [
    'evenement null',
    TIMELINE_CHANNEL,
    { timelineEventAdded: null },
  ],
  [
    'evenement tableau',
    TIMELINE_CHANNEL,
    { timelineEventAdded: [] },
  ],
  [
    'incident absent',
    TIMELINE_CHANNEL,
    { timelineEventAdded: {} },
  ],
  [
    'incident numerique',
    TIMELINE_CHANNEL,
    timelinePayload(42),
  ],
  [
    'enveloppe vide',
    TIMELINE_CHANNEL,
    {},
  ],
];

for (const [label, channel, payload] of INVALID_TIMELINE) {
  test(`timeline: rejet ${label}`, () => {
    assert.equal(
      validateActivityEvent(
        envelope(channel, payload),
        timelineContract()
      ),
      null
    );
  });
}

test('timeline: contrat incident vide refuse', () => {
  assert.equal(
    validateActivityEvent(
      envelope(TIMELINE_CHANNEL, timelinePayload()),
      {
        eventKey: TIMELINE_KEY,
        incidentId: '',
      }
    ),
    null
  );
});

for (const eventKey of EVENT_KEYS) {
  const otherKey = eventKey === 'logEntryAdded'
    ? 'logEntryUpdated'
    : 'logEntryAdded';

  for (const cell of CELLS) {
    const channel = topic(eventKey, INCIDENT_A, cell);
    const payload = logPayload(eventKey, cell);

    const otherCell = CELLS.find(value => value !== cell);

    test(`${eventKey}/${cell}: contrat explicite conforme`, () => {
      assert.deepEqual(
        validateActivityEvent(
          envelope(channel, payload),
          logContract(eventKey, [cell])
        ),
        payload
      );
    });

    test(`${eventKey}/${cell}: contrat multicanal conforme`, () => {
      assert.deepEqual(
        validateActivityEvent(
          envelope(channel, payload),
          logContract(eventKey)
        ),
        payload
      );
    });

    test(`${eventKey}/${cell}: incident etranger refuse`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            channel,
            logPayload(eventKey, cell, INCIDENT_B)
          ),
          logContract(eventKey)
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: cellule du payload incoherente`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            channel,
            logPayload(eventKey, otherCell)
          ),
          logContract(eventKey)
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: cellule hors contrat`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(channel, payload),
          logContract(eventKey, [otherCell])
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: canal etranger refuse`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            topic(eventKey, INCIDENT_B, cell),
            payload
          ),
          logContract(eventKey)
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: mauvaise cle evenementielle`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            channel,
            logPayload(otherKey, cell)
          ),
          logContract(eventKey)
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: mauvais prefixe du canal`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            topic(otherKey, INCIDENT_A, cell),
            payload
          ),
          logContract(eventKey)
        ),
        null
      );
    });

    test(`${eventKey}/${cell}: deux cles refusees`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(channel, {
            ...payload,
            ...logPayload(otherKey, cell),
          }),
          logContract(eventKey)
        ),
        null
      );
    });
  }

  for (const [label, invalidCell] of [
    ['absente', undefined],
    ['null', null],
    ['numerique', 42],
    ['inconnue', 'UNKNOWN'],
    ['ancien alias DIR', 'DIR'],
    ['ancien alias OPS', 'OPS'],
    ['minuscule', 'dir'],
    ['vide', ''],
  ]) {
    test(`${eventKey}: cellule ${label} refusee`, () => {
      assert.equal(
        validateActivityEvent(
          envelope(
            topic(eventKey, INCIDENT_A, 'DIRECTIONAL'),
            logPayload(eventKey, invalidCell)
          ),
          logContract(eventKey)
        ),
        null
      );
    });
  }

  test(`${eventKey}: liste de cellules vide`, () => {
    assert.equal(
      validateActivityEvent(
        envelope(
          topic(eventKey, INCIDENT_A, 'DIRECTIONAL'),
          logPayload(eventKey, 'DIRECTIONAL')
        ),
        logContract(eventKey, [])
      ),
      null
    );
  });
}

test('transport: evenement conforme apres evenement incorrect', () => {
  const contract = timelineContract();

  assert.equal(
    validateActivityEvent(
      envelope(
        TIMELINE_CHANNEL,
        timelinePayload(INCIDENT_B)
      ),
      contract
    ),
    null
  );

  const payload = timelinePayload();

  assert.deepEqual(
    validateActivityEvent(
      envelope(TIMELINE_CHANNEL, payload),
      contract
    ),
    payload
  );
});

const { validateResourceEvent } = require(
  path.join(buildDir, 'middleware/eventTransport.js')
);

const RESOURCE_TENANT_A = 'synthetic-tenant-a';
const RESOURCE_TENANT_B = 'synthetic-tenant-b';

const RESOURCE_CASES = [
  {
    key: 'incidentCreated',
    channel: 'INCIDENT_CREATED',
    contract: {
      eventKey: 'incidentCreated',
      tenantId: RESOURCE_TENANT_A,
    },
    event: {
      id: INCIDENT_A,
      tenantId: RESOURCE_TENANT_A,
    },
  },
  {
    key: 'incidentStatusChanged',
    channel: `INCIDENT_STATUS_CHANGED_${INCIDENT_A}`,
    contract: {
      eventKey: 'incidentStatusChanged',
      tenantId: RESOURCE_TENANT_A,
      incidentId: INCIDENT_A,
    },
    event: {
      id: INCIDENT_A,
      tenantId: RESOURCE_TENANT_A,
      status: 'IN_PROGRESS',
    },
  },
  {
    key: 'documentUploaded',
    channel: `DOCUMENT_UPLOADED_${INCIDENT_A}`,
    contract: {
      eventKey: 'documentUploaded',
      tenantId: RESOURCE_TENANT_A,
      incidentId: INCIDENT_A,
    },
    event: {
      id: 'synthetic-document-a',
      tenantId: RESOURCE_TENANT_A,
      incidentId: INCIDENT_A,
    },
  },
];

for (const fixture of RESOURCE_CASES) {
  const { key, channel, contract, event } = fixture;

  const payload = { [key]: event };

  const validate = (
    candidate,
    actualChannel = channel,
    expectedContract = contract,
  ) => validateResourceEvent(
    envelope(actualChannel, candidate),
    expectedContract
  );

  test(`${key}: contrat ressource conforme`, () => {
    assert.deepEqual(validate(payload), payload);
  });

  test(`${key}: evenement brut refuse`, () => {
    assert.equal(
      validateResourceEvent(payload, contract),
      null
    );
  });

  test(`${key}: enveloppe nulle refusee`, () => {
    assert.equal(
      validateResourceEvent(null, contract),
      null
    );
  });

  test(`${key}: canal incorrect refuse`, () => {
    assert.equal(
      validate(payload, 'UNEXPECTED_CHANNEL'),
      null
    );
  });

  test(`${key}: cle incorrecte refusee`, () => {
    assert.equal(
      validate({ unknownEvent: event }),
      null
    );
  });

  test(`${key}: cle supplementaire refusee`, () => {
    assert.equal(
      validate({ ...payload, extra: true }),
      null
    );
  });

  test(`${key}: tenant etranger refuse`, () => {
    assert.equal(
      validate({
        [key]: {
          ...event,
          tenantId: RESOURCE_TENANT_B,
        },
      }),
      null
    );
  });

  test(`${key}: tenant absent refuse`, () => {
    assert.equal(
      validate({
        [key]: { ...event, tenantId: undefined },
      }),
      null
    );
  });

  test(`${key}: tenant null refuse`, () => {
    assert.equal(
      validate({
        [key]: { ...event, tenantId: null },
      }),
      null
    );
  });

  test(`${key}: identifiant absent refuse`, () => {
    assert.equal(
      validate({
        [key]: { ...event, id: undefined },
      }),
      null
    );
  });

  test(`${key}: identifiant vide refuse`, () => {
    assert.equal(
      validate({
        [key]: { ...event, id: '' },
      }),
      null
    );
  });

  test(`${key}: identifiant numerique refuse`, () => {
    assert.equal(
      validate({
        [key]: { ...event, id: 42 },
      }),
      null
    );
  });

  test(`${key}: evenement null refuse`, () => {
    assert.equal(validate({ [key]: null }), null);
  });

  test(`${key}: evenement tableau refuse`, () => {
    assert.equal(validate({ [key]: [] }), null);
  });

  test(`${key}: contrat tenant vide refuse`, () => {
    assert.equal(
      validate(payload, channel, {
        ...contract,
        tenantId: '',
      }),
      null
    );
  });

  test(`${key}: contrat null refuse`, () => {
    assert.equal(
      validate(payload, channel, null),
      null
    );
  });

  test(`${key}: contrat absent refuse`, () => {
    assert.equal(
      validateResourceEvent(
        envelope(channel, payload),
        undefined
      ),
      null
    );
  });

  test(`${key}: fausse enveloppe refusee`, () => {
    assert.equal(
      validateResourceEvent(
        {
          channel,
          payload,
          transportMarker: true,
        },
        contract
      ),
      null
    );
  });

  test(`${key}: evenement valide apres rejet`, () => {
    assert.equal(
      validate({
        [key]: {
          ...event,
          tenantId: RESOURCE_TENANT_B,
        },
      }),
      null
    );

    assert.deepEqual(validate(payload), payload);
  });

  if (key !== 'incidentCreated') {
    const incidentField =
      key === 'incidentStatusChanged'
        ? 'id'
        : 'incidentId';

    test(`${key}: incident etranger refuse`, () => {
      assert.equal(
        validate({
          [key]: {
            ...event,
            [incidentField]: INCIDENT_B,
          },
        }),
        null
      );
    });

    test(`${key}: incident absent refuse`, () => {
      assert.equal(
        validate({
          [key]: {
            ...event,
            [incidentField]: undefined,
          },
        }),
        null
      );
    });

    test(`${key}: canal autre incident refuse`, () => {
      assert.equal(
        validate(
          payload,
          channel.replace(INCIDENT_A, INCIDENT_B)
        ),
        null
      );
    });

    test(`${key}: contrat incident vide refuse`, () => {
      assert.equal(
        validate(payload, channel, {
          ...contract,
          incidentId: '',
        }),
        null
      );
    });

    test(`${key}: contrat autre incident refuse`, () => {
      assert.equal(
        validate(payload, channel, {
          ...contract,
          incidentId: INCIDENT_B,
        }),
        null
      );
    });
  }
}
