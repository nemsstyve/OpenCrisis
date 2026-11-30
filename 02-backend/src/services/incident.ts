import { GraphQLError } from 'graphql';
import type { IncidentStatus, Severity } from '@prisma/client';
import { prisma } from '../prisma';
import { requireTenantId } from '../middleware/tenant';
import { logAudit } from '../middleware/audit';
import { enqueueEvent, enqueueActivityEvent } from '../events/enqueue';
import {
  planIncidentLifecycle,
  IncidentLifecycleError,
} from './incidentLifecycle';

// ─── Queries ──────────────────────────────────────────────────────────────────

export async function getIncidents(tenantId: string) {
  const incidents = await prisma.incident.findMany({
    where: { tenantId, deletedAt: null },
    orderBy: { startedAt: 'desc' },
  });
  // N7 — précharger les créateurs en une seule requête (évite le N+1 sur Incident.createdBy,
  // createdById n'ayant pas de relation Prisma).
  const creatorIds = [...new Set(incidents.map((i) => i.createdById))];
  const creators = await prisma.user.findMany({ where: { id: { in: creatorIds }, tenantId } });
  const byId = new Map(creators.map((u) => [u.id, u]));
  return incidents.map((i) => ({ ...i, createdBy: byId.get(i.createdById) ?? null }));
}

export async function getIncident(id: string, tenantId: string) {
  const incident = await prisma.incident.findFirst({ where: { id, tenantId, deletedAt: null } });
  if (!incident) throw new GraphQLError('Incident introuvable', { extensions: { code: 'NOT_FOUND' } });
  const createdBy = await prisma.user.findFirst({ where: { id: incident.createdById, tenantId } });
  return { ...incident, createdBy: createdBy ?? null };
}

/**
 * N5 — un incident doit être ouvert à l'écriture (existant, non supprimé, non clôturé)
 * avant d'y créer une entrée de main courante ou un événement de timeline.
 */
export async function assertIncidentWritable(
  incidentId: string,
  userId: string,
): Promise<void> {
  // Le tenant provient exclusivement de l'utilisateur actif en base.
  // L'absence de tenant valide provoque un refus.
  const tenantId = await requireTenantId({
    userId,
    req: null,
    res: null,
  });

  const incident = await prisma.incident.findFirst({
    where: {
      id: incidentId,
      tenantId,
      deletedAt: null,
    },
    select: { status: true },
  });
  if (!incident) {
    throw new GraphQLError('Incident introuvable', { extensions: { code: 'NOT_FOUND' } });
  }
  if (incident.status === 'CLOSED') {
    throw new GraphQLError('Cet incident est clôturé : aucune nouvelle entrée ne peut y être ajoutée.', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export async function createIncident(
  input: { name: string; description?: string | null; severity?: Severity | null },
  createdById: string,
  tenantId: string,
  ipAddress?: string | null,
) {
  const incident = await prisma.$transaction(async tx => {
    const row = await tx.incident.create({
    data: {
      name: input.name,
      description: input.description,
      severity: input.severity ?? 'MEDIUM',
      createdById,
      tenantId,
    },
    });
    await enqueueEvent(tx, {
      tenantId,
      incidentId: row.id,
      resourceId: row.id,
      eventType: 'INCIDENT_CREATED',
    });
    return row;
  });
  logAudit({ userId: createdById, action: 'CREATE', resource: 'INCIDENT', resourceId: incident.id, ipAddress });
  return incident;
}

export async function updateIncident(
  id: string,
  input: { name?: string | null; description?: string | null; status?: IncidentStatus | null; severity?: Severity | null },
  userId: string,
  tenantId: string,
  ipAddress?: string | null,
) {
  const existing = await getIncident(id, tenantId);

  let lifecycle;
  try {
    lifecycle = planIncidentLifecycle(existing, input, new Date());
  } catch (error) {
    if (error instanceof IncidentLifecycleError) {
      throw new GraphQLError(error.message, {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    throw error;
  }

  const incident = await prisma.$transaction(async tx => {
    const row = await tx.incident.update({
    where: {
      id,
      tenantId,
      deletedAt: null,
      updatedAt: existing.updatedAt,
    },
    data: {
      ...(input.name != null && { name: input.name }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.status != null && {
        status: lifecycle.status,
        resolvedAt: lifecycle.resolvedAt,
      }),
      ...(input.severity != null && { severity: input.severity }),
    },
    });
    if (input.status != null && row.status !== existing.status) {
      await enqueueEvent(tx, {
        tenantId,
        incidentId: row.id,
        resourceId: row.id,
        eventType: 'INCIDENT_STATUS_CHANGED',
      });
    }
    return row;
  });

  logAudit({ userId, action: 'UPDATE', resource: 'INCIDENT', resourceId: id, ipAddress });


  return incident;
}

export async function deleteIncident(
  id: string,
  userId: string,
  tenantId: string,
  ipAddress?: string | null,
) {
  await getIncident(id, tenantId);
  await prisma.incident.update({
    where: { id, tenantId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  logAudit({ userId, action: 'DELETE', resource: 'INCIDENT', resourceId: id, ipAddress });
  return true;
}
