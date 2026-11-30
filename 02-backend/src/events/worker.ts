import { randomUUID } from 'node:crypto';
import type {
  EventOutbox,
  OutboxErrorCode,
} from '@prisma/client';

import { prisma } from '../prisma';
import { pubsub, TOPICS } from '../pubsub';

const MAX_ATTEMPTS = 12;
const LEASE_SECONDS = 30;
const POLL_MS = 1000;

const publicUser = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  phone: true,
  company: true,
  site: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

class OutboxFailure extends Error {
  constructor(
    readonly code: OutboxErrorCode,
    readonly permanent = false,
  ) {
    super(code);
  }
}

async function claim(): Promise<EventOutbox | null> {
  const token = randomUUID();

  const rows = await prisma.$queryRaw<EventOutbox[]>`
    WITH candidate AS (
      SELECT "id"
      FROM "EventOutbox"
      WHERE (
        (
          "status" = 'PENDING'
          AND "availableAt" <=
              (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        )
        OR
        (
          "status" = 'PROCESSING'
          AND "leaseUntil" <=
              (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        )
      )
      ORDER BY "availableAt", "createdAt", "id"
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "EventOutbox" AS event
    SET
      "status" = 'PROCESSING',
      "leaseToken" = ${token},
      "leaseUntil" =
        (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        + (${LEASE_SECONDS} * INTERVAL '1 second'),
      "attempts" = event."attempts" + 1,
      "updatedAt" =
        (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    FROM candidate
    WHERE event."id" = candidate."id"
    RETURNING event.*
  `;

  return rows[0] ?? null;
}

async function materialize(event: EventOutbox): Promise<{
  channel: string;
  payload: Record<string, unknown>;
}> {
  if (event.schemaVersion !== 1) {
    throw new OutboxFailure('INVALID_EVENT', true);
  }

  const scope = {
    tenantId: event.tenantId,
    deletedAt: null,
  };

  const incident = await prisma.incident.findFirst({
    where: {
      id: event.incidentId,
      ...scope,
      tenant: { isActive: true },
    },
  });

  if (!incident) {
    throw new OutboxFailure('RESOURCE_UNAVAILABLE', true);
  }

  if (
    event.eventType === 'INCIDENT_CREATED' ||
    event.eventType === 'INCIDENT_STATUS_CHANGED'
  ) {
    if (event.resourceId !== incident.id || event.cell !== null) {
      throw new OutboxFailure('INVALID_EVENT', true);
    }

    const creator = await prisma.user.findFirst({
      where: {
        id: incident.createdById,
        tenantId: event.tenantId,
      },
      select: publicUser,
    });

    if (!creator) {
      throw new OutboxFailure('RESOURCE_SCOPE_INVALID', true);
    }

    const payload = {
      ...incident,
      createdBy: creator,
    };

    return event.eventType === 'INCIDENT_CREATED'
      ? {
          channel: TOPICS.INCIDENT_CREATED,
          payload: { incidentCreated: payload },
        }
      : {
          channel: TOPICS.INCIDENT_STATUS_CHANGED(incident.id),
          payload: { incidentStatusChanged: payload },
        };
  }

  if (event.eventType === 'TIMELINE_EVENT_ADDED') {
    const row = await prisma.timelineEvent.findFirst({
      where: {
        id: event.resourceId,
        incidentId: event.incidentId,
        deletedAt: null,
        incident: scope,
      },
      include: {
        actor: { select: { ...publicUser, tenantId: true } },
      },
    });

    if (!row) {
      throw new OutboxFailure('RESOURCE_UNAVAILABLE', true);
    }

    if (row.actor && row.actor.tenantId !== event.tenantId) {
      throw new OutboxFailure('RESOURCE_SCOPE_INVALID', true);
    }

    return {
      channel: TOPICS.TIMELINE_EVENT_ADDED(event.incidentId),
      payload: { timelineEventAdded: row },
    };
  }

  if (
    event.eventType === 'LOG_ENTRY_ADDED' ||
    event.eventType === 'LOG_ENTRY_UPDATED'
  ) {
    const row = await prisma.logEntry.findFirst({
      where: {
        id: event.resourceId,
        incidentId: event.incidentId,
        deletedAt: null,
        incident: scope,
      },
      include: {
        author: { select: { ...publicUser, tenantId: true } },
        tags: {
          where: { tag: { tenantId: event.tenantId } },
          include: { tag: true },
        },
      },
    });

    if (!row) {
      throw new OutboxFailure('RESOURCE_UNAVAILABLE', true);
    }

    if (
      row.author.tenantId !== event.tenantId ||
      row.cell !== event.cell
    ) {
      throw new OutboxFailure('RESOURCE_SCOPE_INVALID', true);
    }

    return event.eventType === 'LOG_ENTRY_ADDED'
      ? {
          channel: TOPICS.LOG_ENTRY_ADDED(row.incidentId, row.cell),
          payload: { logEntryAdded: row },
        }
      : {
          channel: TOPICS.LOG_ENTRY_UPDATED(row.incidentId, row.cell),
          payload: { logEntryUpdated: row },
        };
  }

  if (event.eventType === 'DOCUMENT_UPLOADED') {
    const row = await prisma.document.findFirst({
      where: {
        id: event.resourceId,
        incidentId: event.incidentId,
        tenantId: event.tenantId,
        deletedAt: null,
        incident: scope,
      },
      select: {
        id: true,
        tenantId: true,
        incidentId: true,
        timelineEventId: true,
        name: true,
        mimeType: true,
        sizeBytes: true,
        category: true,
        createdAt: true,
        uploadedBy: {
          select: { ...publicUser, tenantId: true },
        },
      },
    });

    if (!row) {
      throw new OutboxFailure('RESOURCE_UNAVAILABLE', true);
    }

    if (row.uploadedBy.tenantId !== event.tenantId) {
      throw new OutboxFailure('RESOURCE_SCOPE_INVALID', true);
    }

    return {
      channel: TOPICS.DOCUMENT_UPLOADED(event.incidentId),
      payload: { documentUploaded: row },
    };
  }

  throw new OutboxFailure('INVALID_EVENT', true);
}

function ownership(event: EventOutbox) {
  return {
    id: event.id,
    status: 'PROCESSING' as const,
    leaseToken: event.leaseToken,
    leaseUntil: { gt: new Date() },
  };
}

async function settleFailure(
  event: EventOutbox,
  code: OutboxErrorCode,
  permanent: boolean,
): Promise<void> {
  const failed =
    permanent || event.attempts >= MAX_ATTEMPTS;

  const delay = Math.min(
    300000,
    1000 * (2 ** Math.min(event.attempts, 8)),
  );

  await prisma.eventOutbox.updateMany({
    where: ownership(event),
    data: {
      status: failed ? 'FAILED' : 'PENDING',
      availableAt: new Date(Date.now() + delay),
      leaseToken: null,
      leaseUntil: null,
      publishedAt: null,
      lastErrorCode: code,
    },
  });
}

async function processOne(): Promise<void> {
  // Ne pas consommer les tentatives lorsque
  // Redis est connu comme indisponible.
  if (pubsub.getPublisher().status !== 'ready') return;

  const event = await claim();

  if (!event) return;

  try {
    if (event.attempts > MAX_ATTEMPTS) {
      throw new OutboxFailure('PUBLICATION_FAILED', true);
    }

    const message = await materialize(event);

    const stillOwned = await prisma.eventOutbox.count({
      where: ownership(event),
    });

    if (stillOwned !== 1) return;

    if (pubsub.getPublisher().status !== 'ready') {
      throw new OutboxFailure('TRANSPORT_UNAVAILABLE');
    }

    try {
      await pubsub.publish(
        message.channel,
        message.payload,
      );
    } catch {
      throw new OutboxFailure('PUBLICATION_FAILED');
    }

    await prisma.eventOutbox.updateMany({
      where: ownership(event),
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        leaseToken: null,
        leaseUntil: null,
        lastErrorCode: null,
      },
    });
  } catch (error) {
    const failure =
      error instanceof OutboxFailure
        ? error
        : new OutboxFailure('INTERNAL_ERROR');

    await settleFailure(
      event,
      failure.code,
      failure.permanent,
    );
  }
}

export function startOutboxWorker() {
  let stopped = false;
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    if (stopped) return;

    timer = setTimeout(tick, POLL_MS);
    timer.unref();
  };

  const tick = () => {
    if (stopped || active) return;

    active = processOne()
      .catch(() => {
        console.error('[outbox] processing cycle failed');
      })
      .finally(() => {
        active = undefined;
        schedule();
      });
  };

  schedule();

  return {
    async stop() {
      stopped = true;

      if (timer) clearTimeout(timer);

      await active;
    },
  };
}
