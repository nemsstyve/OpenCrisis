/**
 * Contrat interne des evenements recus depuis Redis.
 *
 * Le canal provient du transport, jamais du payload JSON.
 * Ce module ne cree aucune connexion Redis ou PostgreSQL.
 */

const transportMarker = Symbol('trusted-transport-envelope');

type EventRecord = Record<string, unknown>;

export type TransportEnvelope = Readonly<{
  [transportMarker]: true;
  channel: string;
  payload: EventRecord;
}>;

type TransportContext = {
  channel: string;
  pattern?: string;
};

export type ActivityEventKey =
  | 'timelineEventAdded'
  | 'logEntryAdded'
  | 'logEntryUpdated';

export type ActivityCell = 'DIRECTIONAL' | 'OPERATIONAL' | 'SHARED';

export type ActivityContract =
  | {
      eventKey: 'timelineEventAdded';
      incidentId: string;
    }
  | {
      eventKey: 'logEntryAdded' | 'logEntryUpdated';
      incidentId: string;
      cells: readonly ActivityCell[];
    };

function isRecord(value: unknown): value is EventRecord {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  );
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isActivityCell(value: unknown): value is ActivityCell {
  return value === 'DIRECTIONAL' || value === 'OPERATIONAL' || value === 'SHARED';
}

/**
 * Une enveloppe invalide retourne null.
 *
 * Ne jamais lever volontairement une exception de parsing :
 * RedisPubSub pourrait alors transmettre le message brut.
 */
export function deserializeTransportEvent(
  source: string | Buffer,
  context: TransportContext,
): TransportEnvelope | null {
  try {
    if (!isNonEmptyString(context?.channel)) {
      return null;
    }

    // Aucun abonnement par pattern dans le contrat actuel.
    if (context.pattern !== undefined) {
      return null;
    }

    const raw = typeof source === 'string'
      ? source
      : source.toString('utf8');

    const payload: unknown = JSON.parse(raw);

    if (!isRecord(payload)) {
      return null;
    }

    return Object.freeze({
      [transportMarker]: true as const,
      channel: context.channel,
      payload,
    });
  } catch {
    return null;
  }
}

/**
 * Refuse les valeurs brutes et les enveloppes imitees
 * par des champs JSON.
 */
export function isTransportEnvelope(
  value: unknown,
): value is TransportEnvelope {
  if (!isRecord(value)) {
    return false;
  }

  return (
    hasOwn(value, transportMarker) &&
    (value as Partial<TransportEnvelope>)[transportMarker] === true &&
    isNonEmptyString(value.channel) &&
    isRecord(value.payload)
  );
}

/**
 * Valide la coherence entre le canal reel, le contrat
 * de l'abonnement et le contenu de l'evenement.
 *
 * Ne remplace pas les controles d'autorisation MFA/RBAC.
 */
export function validateActivityEvent(
  value: unknown,
  contract: ActivityContract,
): EventRecord | null {
  if (!isTransportEnvelope(value)) {
    return null;
  }

  if (!isNonEmptyString(contract.incidentId)) {
    return null;
  }

  const { eventKey, incidentId } = contract;
  const { channel, payload } = value;

  // Le contrat exige une seule cle evenementielle exacte.
  if (
    Object.keys(payload).length !== 1 ||
    !hasOwn(payload, eventKey)
  ) {
    return null;
  }

  const event = payload[eventKey];

  if (!isRecord(event)) {
    return null;
  }

  if (
    !hasOwn(event, 'incidentId') ||
    event.incidentId !== incidentId
  ) {
    return null;
  }

  if (eventKey === 'timelineEventAdded') {
    const expectedChannel = `TIMELINE_EVENT_ADDED_${incidentId}`;

    return channel === expectedChannel ? payload : null;
  }

  if (
    eventKey !== 'logEntryAdded' &&
    eventKey !== 'logEntryUpdated'
  ) {
    return null;
  }

  if (
    !hasOwn(event, 'cell') ||
    !isActivityCell(event.cell) ||
    !contract.cells.includes(event.cell)
  ) {
    return null;
  }

  const prefix = eventKey === 'logEntryAdded'
    ? 'LOG_ENTRY_ADDED'
    : 'LOG_ENTRY_UPDATED';

  const expectedChannel = `${prefix}_${incidentId}_${event.cell}`;

  return channel === expectedChannel ? payload : null;
}

/**
 * Contrats des evenements Incident et Document.
 *
 * Verifie la coherence transport/payload/abonnement.
 * Ne remplace pas les autorisations ni les controles
 * d'appartenance des ressources en base.
 */
export type ResourceEventContract =
  | {
      eventKey: 'incidentCreated';
      tenantId: string;
    }
  | {
      eventKey: 'incidentStatusChanged';
      tenantId: string;
      incidentId: string;
    }
  | {
      eventKey: 'documentUploaded';
      tenantId: string;
      incidentId: string;
    };

export function validateResourceEvent(
  value: unknown,
  contract: ResourceEventContract,
): EventRecord | null {
  if (!isTransportEnvelope(value)) {
    return null;
  }

  if (!isRecord(contract)) {
    return null;
  }

  if (!isNonEmptyString(contract.tenantId)) {
    return null;
  }

  const { eventKey, tenantId } = contract;
  const { channel, payload } = value;

  if (
    Object.keys(payload).length !== 1 ||
    !hasOwn(payload, eventKey)
  ) {
    return null;
  }

  const event = payload[eventKey];

  if (!isRecord(event)) {
    return null;
  }

  if (
    !hasOwn(event, 'tenantId') ||
    event.tenantId !== tenantId
  ) {
    return null;
  }

  if (
    !hasOwn(event, 'id') ||
    !isNonEmptyString(event.id)
  ) {
    return null;
  }

  switch (eventKey) {
    case 'incidentCreated':
      return channel === 'INCIDENT_CREATED'
        ? payload
        : null;

    case 'incidentStatusChanged':
      if (
        !isNonEmptyString(contract.incidentId) ||
        event.id !== contract.incidentId
      ) {
        return null;
      }

      return channel ===
        `INCIDENT_STATUS_CHANGED_${contract.incidentId}`
        ? payload
        : null;

    case 'documentUploaded':
      if (
        !isNonEmptyString(contract.incidentId) ||
        !hasOwn(event, 'incidentId') ||
        event.incidentId !== contract.incidentId
      ) {
        return null;
      }

      return channel ===
        `DOCUMENT_UPLOADED_${contract.incidentId}`
        ? payload
        : null;

    default:
      return null;
  }
}
