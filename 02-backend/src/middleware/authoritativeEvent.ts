import { prisma } from '../prisma';
import { requireTenantId } from './tenant';
import type { GraphQLContext } from '../context';

const publicUser = {
  id: true,
  tenantId: true,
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

type Payload = Record<string, unknown>;

function record(value: unknown): value is Payload {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  );
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0
  );
}

export async function hydrateAuthorizedEvent(
  payload: Payload,
  ctx: GraphQLContext,
): Promise<Payload | null> {
  const keys = Object.keys(payload);

  if (keys.length !== 1) return null;

  const key = keys[0];
  const event = payload[key];

  if (!record(event)) return null;
  if (!identifier(event.id)) return null;

  if (![
    'incidentCreated',
    'incidentStatusChanged',
    'timelineEventAdded',
    'logEntryAdded',
    'logEntryUpdated',
    'documentUploaded',
  ].includes(key)) {
    return null;
  }

  const tenantId = await requireTenantId(ctx);

  const scope = {
    tenantId,
    deletedAt: null,
    tenant: { isActive: true },
  };

  if (
    key === 'incidentCreated' ||
    key === 'incidentStatusChanged'
  ) {
    if (event.tenantId !== tenantId) return null;

    const incident = await prisma.incident.findFirst({
      where: {
        id: event.id,
        ...scope,
      },
    });

    if (!incident) return null;

    const creator = await prisma.user.findFirst({
      where: {
        id: incident.createdById,
        tenantId,
      },
      select: publicUser,
    });

    if (!creator) return null;

    return {
      [key]: {
        ...incident,
        createdBy: creator,
      },
    };
  }

  if (!identifier(event.incidentId)) return null;

  if (key === 'timelineEventAdded') {
    const row = await prisma.timelineEvent.findFirst({
      where: {
        id: event.id,
        incidentId: event.incidentId,
        deletedAt: null,
        incident: scope,
      },
      include: {
        actor: { select: publicUser },
      },
    });

    if (!row) return null;

    if (
      row.actor &&
      row.actor.tenantId !== tenantId
    ) {
      return null;
    }

    return { [key]: row };
  }

  if (
    key === 'logEntryAdded' ||
    key === 'logEntryUpdated'
  ) {
    if (
      event.cell !== 'DIRECTIONAL' &&
      event.cell !== 'OPERATIONAL' &&
      event.cell !== 'SHARED'
    ) {
      return null;
    }

    const row = await prisma.logEntry.findFirst({
      where: {
        id: event.id,
        incidentId: event.incidentId,
        cell: event.cell,
        deletedAt: null,
        incident: scope,
      },
      include: {
        author: { select: publicUser },
        tags: {
          where: {
            tag: { tenantId },
          },
          include: { tag: true },
        },
      },
    });

    if (!row) return null;

    if (row.author.tenantId !== tenantId) {
      return null;
    }

    return { [key]: row };
  }

  if (key === 'documentUploaded') {
    if (event.tenantId !== tenantId) return null;

    const row = await prisma.document.findFirst({
      where: {
        id: event.id,
        incidentId: event.incidentId,
        tenantId,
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
          select: publicUser,
        },
      },
    });

    if (!row) return null;

    if (row.uploadedBy.tenantId !== tenantId) {
      return null;
    }

    return { [key]: row };
  }

  return null;
}
