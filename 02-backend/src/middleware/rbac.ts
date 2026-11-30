import { isTransportEnvelope } from './eventTransport';
import { hydrateAuthorizedEvent } from './authoritativeEvent';
import { GraphQLError } from 'graphql';
import { cancellableIterator } from './cancellableIterator';
import type { PermissionResource, PermissionAction } from '@prisma/client';
import type { GraphQLContext } from '../context';
import { prisma } from '../prisma';
import { USER_INCLUDE } from '../services/auth';
import { logAudit } from './audit';
import { requireTenantId } from './tenant';
import { verifyActiveAccessToken } from './auth';
import { isSessionMfaSatisfied } from './mfaPolicy';

async function tenantMfaReady(
  tenantId: string,
  userId: string,
  sessionId: string | null | undefined,
): Promise<boolean> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { mfaRequired: true },
  });

  if (tenant?.mfaRequired === false) return true;
  if (tenant?.mfaRequired !== true) return false;

  // Une session non identifiee ne peut pas prouver le MFA.
  if (!sessionId) return false;

  const [credential, session] = await Promise.all([
    prisma.totpCredential.findUnique({
      where: { userId },
      select: { enabledAt: true },
    }),
    prisma.authSession.findFirst({
      where: {
        id: sessionId,
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { mfaVerifiedAt: true },
    }),
  ]);

  if (!session) return false;

  return isSessionMfaSatisfied(
    tenant.mfaRequired,
    credential?.enabledAt,
    session.mfaVerifiedAt,
  );
}

/**
 * Exige une session authentifiee et renvoie
 * l'identifiant utilisateur garanti non-null.
 */
export function requireAuth(ctx: GraphQLContext): string {
  if (!ctx.userId) {
    throw new GraphQLError('Non authentifié', { extensions: { code: 'UNAUTHENTICATED' } });
  }
  return ctx.userId;
}

/**
 * Vérifie sans lever d'exception si l'utilisateur possède une permission.
 * Utile pour les vérifications conditionnelles (ex. auteur OU pilote).
 */
export async function hasPermission(
  ctx: GraphQLContext,
  resource: PermissionResource,
  action: PermissionAction,
): Promise<boolean> {
  if (!ctx.userId) return false;

  const user = await prisma.user.findFirst({
    where: { id: ctx.userId, deletedAt: null, isActive: true },
    include: USER_INCLUDE,
  });

  if (!user) return false;
  if (user.mustChangePassword) return false;

  let tenantId: string;
  try {
    tenantId = await requireTenantId(ctx);
  } catch {
    return false;
  }

  if (!(await tenantMfaReady(tenantId, ctx.userId, ctx.sessionId))) {
    return false;
  }

  return user.roleAssignments.some(ra =>
    (
      ra.role.isSystem
        ? ra.role.tenantId === null
        : ra.role.tenantId === tenantId
    ) &&
    ra.role.permissions.some(
      rp => rp.permission.resource === resource && rp.permission.action === action,
    ),
  );
}

/**
 * Gardes de securite obligatoires, independantes
 * des permissions metier et du statut d'auteur.
 */
export async function requireTenantSecurity(
  ctx: GraphQLContext,
) {
  if (!ctx.userId) {
    throw new GraphQLError('Non authentifié', { extensions: { code: 'UNAUTHENTICATED' } });
  }

  const user = await prisma.user.findFirst({
    where: { id: ctx.userId, deletedAt: null, isActive: true },
    include: USER_INCLUDE,
  });

  if (!user) {
    throw new GraphQLError('Utilisateur introuvable', { extensions: { code: 'UNAUTHENTICATED' } });
  }

  // Tant que le mot de passe temporaire n'est pas changé, aucune opération gardée
  // n'est autorisée (le forçage n'était jusqu'ici appliqué que côté front). Les
  // résolveurs me/logout/refreshToken/changePassword n'utilisent pas requirePermission.
  if (user.mustChangePassword) {
    throw new GraphQLError('Vous devez changer votre mot de passe avant de continuer', {
      extensions: { code: 'PASSWORD_CHANGE_REQUIRED' },
    });
  }

  const tenantId = await requireTenantId(ctx);

  if (!(await tenantMfaReady(tenantId, ctx.userId, ctx.sessionId))) {
    throw new GraphQLError(
      'Authentification multifacteur requise',
      { extensions: { code: 'MFA_REQUIRED' } },
    );
  }

  return { user, tenantId };
}

export async function requirePermission(
  ctx: GraphQLContext,
  resource: PermissionResource,
  action: PermissionAction,
): Promise<void> {
  const { user, tenantId } = await requireTenantSecurity(ctx);

  const hasPermission = user.roleAssignments.some(ra =>
    (
      ra.role.isSystem
        ? ra.role.tenantId === null
        : ra.role.tenantId === tenantId
    ) &&
    ra.role.permissions.some(
      rp => rp.permission.resource === resource && rp.permission.action === action,
    ),
  );

  if (!hasPermission) {
    // E1 — journaliser chaque refus de permission
    logAudit({
      userId: ctx.userId,
      action: 'PERMISSION_DENIED',
      resource,
      metadata: { action, userId: ctx.userId },
      ipAddress: ctx.req?.ip ?? null,
    });
    throw new GraphQLError('Permission refusée', { extensions: { code: 'FORBIDDEN' } });
  }
}

/**
 * Revalide chaque evenement d'abonnement :
 * - JWT et version de session, sans cache ;
 * - ressource concernee si applicable ;
 * - permissions courantes, sans cache.
 *
 * Toute revocation ou erreur ferme le flux.
 */
export function authorizedIterator<T>(
  source: AsyncIterator<T>,
  authorize: () => Promise<boolean>,
  ctx: GraphQLContext,
  verifyResource?: () => Promise<void>,
  filterEvent?: (event: T) => Promise<boolean>,
): AsyncIterableIterator<T> {
  return cancellableIterator(
    source,
    async event => {
      // Authentication et version de session
      // reverifiees avant chaque evenement.
      if (!ctx.userId || !ctx.accessToken) {
        return 'close';
      }

      const payload = await verifyActiveAccessToken(
        ctx.accessToken,
      );

      if (!payload || payload.userId !== ctx.userId) {
        return 'close';
      }

      try {
        if (verifyResource) {
          await verifyResource();
        }

        if (!(await authorize())) {
          return 'close';
        }

        if (filterEvent && !(await filterEvent(event))) {
          return 'skip';
        }

        return 'emit';

      } catch {
        // Erreur de verification : fermer le flux.
        return 'close';
      }
    },
  );
}


/**
 * Revalide les autorisations avant le contrat evenementiel.
 * Seul le payload valide est transmis au consommateur.
 */
export function authorizedTransportIterator(
  source: AsyncIterator<unknown>,
  authorize: () => Promise<boolean>,
  ctx: GraphQLContext,
  verifyResource: (() => Promise<void>) | undefined,
  validateEvent: (
    event: unknown,
  ) => Record<string, unknown> | null |
    Promise<Record<string, unknown> | null>,
): AsyncIterableIterator<Record<string, unknown>> {
  const validatedPayloads = new WeakMap<
    object,
    Record<string, unknown>
  >();

  const authorized = authorizedIterator(
    source,
    authorize,
    ctx,
    verifyResource,
    async event => {
      const payload = await validateEvent(event);

      if (!payload || !isTransportEnvelope(event)) {
        return false;
      }

      const authoritative = await hydrateAuthorizedEvent(
        payload,
        ctx,
      );

      if (!authoritative) return false;

      validatedPayloads.set(event, authoritative);

      return true;
    },
  );

  const completed = (): IteratorResult<
    Record<string, unknown>
  > => ({
    done: true,
    value: undefined,
  });

  return {
    async next() {
      const result = await authorized.next();

      if (result.done) {
        return completed();
      }

      if (!isTransportEnvelope(result.value)) {
        await authorized.return?.();
        return completed();
      }

      const payload = validatedPayloads.get(result.value);
      validatedPayloads.delete(result.value);

      if (!payload) {
        await authorized.return?.();
        return completed();
      }

      return {
        done: false,
        value: payload,
      };
    },

    async return() {
      await authorized.return?.();
      return completed();
    },

    async throw(error?: unknown) {
      if (authorized.throw) {
        await authorized.throw(error);
      } else {
        await authorized.return?.();
      }

      throw error;
    },

    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
