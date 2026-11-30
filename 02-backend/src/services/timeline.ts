import { GraphQLError } from 'graphql';
import type { TimelineEventType } from '@prisma/client';
import { prisma } from '../prisma';
import { logAudit } from '../middleware/audit';
import { enqueueEvent, enqueueActivityEvent } from '../events/enqueue';
import { assertIncidentWritable } from './incident';

const TIMELINE_INCLUDE = {
  actor: true,
} as const;

async function getEvent(id: string) {
  const event = await prisma.timelineEvent.findFirst({ where: { id, deletedAt: null }, include: TIMELINE_INCLUDE });
  if (!event) throw new GraphQLError('Événement introuvable', { extensions: { code: 'NOT_FOUND' } });
  return event;
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export async function getTimelineEvents(incidentId: string) {
  return prisma.timelineEvent.findMany({
    where: { incidentId, deletedAt: null },
    orderBy: { occurredAt: 'asc' },
    include: TIMELINE_INCLUDE,
  });
}

export async function getTimelineEvent(id: string) {
  return getEvent(id);
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export async function createTimelineEvent(
  incidentId: string,
  input: {
    type: TimelineEventType;
    title: string;
    description?: string | null;
    occurredAt: string;
    isFirstDetection?: boolean | null;
    actorId?: string | null;
    ipAddress?: string | null;
    assetName?: string | null;
    affectedUser?: string | null;
    ioc?: string | null;
  },
  userId: string,
  ipAddress?: string | null,
) {
  await assertIncidentWritable(incidentId, userId); // N5 — refuser l'écriture sur un incident supprimé/clôturé
  const event = await prisma.$transaction(async tx => {
    if (input.isFirstDetection) {
      await tx.timelineEvent.updateMany({
        where: { incidentId, isFirstDetection: true },
        data: { isFirstDetection: false },
      });
    }
    const row = await tx.timelineEvent.create({
    data: {
      incidentId,
      type: input.type,
      title: input.title,
      description: input.description,
      occurredAt: new Date(input.occurredAt),
      isFirstDetection: input.isFirstDetection ?? false,
      actorId: input.actorId,
      ipAddress: input.ipAddress,
      assetName: input.assetName,
      affectedUser: input.affectedUser,
      ioc: input.ioc,
    },
    include: TIMELINE_INCLUDE,
  });
    await enqueueActivityEvent(tx, userId, {
      incidentId,
      resourceId: row.id,
      eventType: 'TIMELINE_EVENT_ADDED',
    });
    return row;
  });
  logAudit({ userId, action: 'CREATE', resource: 'TIMELINE', resourceId: event.id, incidentId, ipAddress });
  return event;
}

export async function updateTimelineEvent(
  id: string,
  input: {
    type?: TimelineEventType | null;
    title?: string | null;
    description?: string | null;
    occurredAt?: string | null;
    isFirstDetection?: boolean | null;
    ipAddress?: string | null;
    assetName?: string | null;
    affectedUser?: string | null;
    ioc?: string | null;
  },
  userId: string,
  ipAddress?: string | null,
) {
  const existing = await getEvent(id); // garantit que l'événement existe et n'est pas supprimé
  await assertIncidentWritable(existing.incidentId, userId); // F1 — refuser l'édition sur un incident clôturé
  const updateOp = prisma.timelineEvent.update({
    where: { id },
    data: {
      ...(input.type != null && { type: input.type }),
      ...(input.title != null && { title: input.title }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.occurredAt != null && { occurredAt: new Date(input.occurredAt) }),
      ...(input.isFirstDetection != null && { isFirstDetection: input.isFirstDetection }),
      ...(input.ipAddress !== undefined && { ipAddress: input.ipAddress }),
      ...(input.assetName !== undefined && { assetName: input.assetName }),
      ...(input.affectedUser !== undefined && { affectedUser: input.affectedUser }),
      ...(input.ioc !== undefined && { ioc: input.ioc }),
    },
    include: TIMELINE_INCLUDE,
  });
  const event = input.isFirstDetection
    ? (
        await prisma.$transaction([
          prisma.timelineEvent.updateMany({
            where: { incidentId: existing.incidentId, isFirstDetection: true, id: { not: id } },
            data: { isFirstDetection: false },
          }),
          updateOp,
        ])
      )[1]
    : await updateOp;
  logAudit({ userId, action: 'UPDATE', resource: 'TIMELINE', resourceId: id, incidentId: event.incidentId, ipAddress });
  return event;
}

export async function deleteTimelineEvent(id: string, userId: string, ipAddress?: string | null) {
  const event = await getEvent(id);
  await assertIncidentWritable(event.incidentId, userId);
  // Soft delete : conserver la trace forensique de l'événement (Q7)
  const result = await prisma.timelineEvent.updateMany({
    where: {
      id,
      incidentId: event.incidentId,
      deletedAt: null,
      incident: {
        deletedAt: null,
        tenant: {
          isActive: true,
          users: {
            some: {
              id: userId,
              isActive: true,
              deletedAt: null,
              mustChangePassword: false,
            },
          },
        },
      },
    },
    data: { deletedAt: new Date() },
  });

  if (result.count !== 1) {
    throw new GraphQLError(
      'Evenement introuvable',
      { extensions: { code: 'NOT_FOUND' } },
    );
  }
  logAudit({ userId, action: 'DELETE', resource: 'TIMELINE', resourceId: id, incidentId: event.incidentId, ipAddress });
  return true;
}
