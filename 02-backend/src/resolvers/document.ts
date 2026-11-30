import { validateResourceEvent } from '../middleware/eventTransport';
import type { DocumentCategory } from '@prisma/client';
import type { GraphQLContext } from '../context';
import { requireTenantId, assertIncidentReadable } from '../middleware/tenant';
import { getIncident } from '../services/incident';
import { tenantEventFilter } from '../middleware/tenantEventFilter';
import { requirePermission, requireAuth, hasPermission, authorizedTransportIterator } from '../middleware/rbac';
import { pubsub, TOPICS } from '../pubsub';
import { getDocuments, getDocument, deleteDocument } from '../services/document';

export const documentResolvers = {
  Query: {
    documents: async (
      _: unknown,
      { incidentId, category }: { incidentId?: string; category?: DocumentCategory },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, 'DOCUMENTS', 'READ');
      const tenantId = await requireTenantId(ctx);
      return getDocuments(tenantId, incidentId, category);
    },
    document: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, 'DOCUMENTS', 'READ');
      const tenantId = await requireTenantId(ctx);
      return getDocument(id, tenantId);
    },
  },

  Mutation: {
    deleteDocument: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, 'DOCUMENTS', 'WRITE');
      const userId = requireAuth(ctx);
      const tenantId = await requireTenantId(ctx);
      return deleteDocument(id, userId, tenantId, ctx.req?.ip);
    },
  },

  Subscription: {
    documentUploaded: {
      subscribe: async (_: unknown, { incidentId }: { incidentId: string }, ctx: GraphQLContext) => {
        await requirePermission(ctx, 'DOCUMENTS', 'READ');
        const tenantId = await requireTenantId(ctx);
        await getIncident(incidentId, tenantId);

        return tenantEventFilter(
          authorizedTransportIterator(
            pubsub.asyncIterator(TOPICS.DOCUMENT_UPLOADED(incidentId)),
            () => hasPermission(ctx, 'DOCUMENTS', 'READ'),
            ctx,
            () => assertIncidentReadable(
              incidentId,
              requireAuth(ctx),
            ),
            event => validateResourceEvent(event, {
              eventKey: 'documentUploaded',
              tenantId,
              incidentId,
            }),
          ),
          tenantId,
          () => requireTenantId(ctx),
          (event) => (event.documentUploaded as { tenantId?: string } | undefined)?.tenantId,
        );
      },
    },
  },

  Document: {
    uploadedBy: (parent: { uploadedBy: unknown }) => parent.uploadedBy,
    createdAt: (parent: { createdAt: Date | string }) => new Date(parent.createdAt).toISOString(),
  },
};
