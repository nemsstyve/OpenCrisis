import type {
  Prisma,
  OutboxEventType,
  Cell,
} from '@prisma/client';

type EventInput = {
  tenantId: string;
  incidentId: string;
  resourceId: string;
  eventType: OutboxEventType;
  cell?: Cell | null;
};

export async function enqueueEvent(
  tx: Prisma.TransactionClient,
  input: EventInput,
): Promise<void> {
  if (
    !input.tenantId ||
    !input.incidentId ||
    !input.resourceId
  ) {
    throw new Error('OUTBOX_INVALID_SCOPE');
  }

  const incident = await tx.incident.findFirst({
    where: {
      id: input.incidentId,
      tenantId: input.tenantId,
      deletedAt: null,
    },
    select: { id: true },
  });

  if (!incident) {
    throw new Error('OUTBOX_INVALID_SCOPE');
  }

  await tx.eventOutbox.create({
    data: {
      tenantId: input.tenantId,
      incidentId: input.incidentId,
      resourceId: input.resourceId,
      eventType: input.eventType,
      cell: input.cell ?? null,
      schemaVersion: 1,
    },
  });
}

export async function enqueueActivityEvent(
  tx: Prisma.TransactionClient,
  userId: string,
  input: Omit<EventInput, 'tenantId'>,
): Promise<void> {
  const user = await tx.user.findFirst({
    where: {
      id: userId,
      isActive: true,
      deletedAt: null,
      mustChangePassword: false,
      tenant: { isActive: true },
    },
    select: { tenantId: true },
  });

  if (!user?.tenantId) {
    throw new Error('OUTBOX_INVALID_ACTOR');
  }

  await enqueueEvent(tx, {
    ...input,
    tenantId: user.tenantId,
  });
}
