import { cancellableIterator } from './cancellableIterator';

/**
 * Filtre les événements d'un abonnement par entreprise.
 *
 * Le tenant est revérifié avant chaque événement.
 * En cas de révocation ou d'erreur, le flux est fermé.
 */
export function tenantEventFilter<T>(
  source: AsyncIterable<T>,
  expectedTenantId: string,
  resolveActiveTenantId: () => Promise<string>,
  extractTenantId: (event: T) => string | null | undefined,
): AsyncIterableIterator<T> {
  // Aucun evenement ne doit etre lu si le tenant
  // attendu est absent.
  if (!expectedTenantId) {
    return (async function* (): AsyncGenerator<T> {
      return;
    })();
  }

  return cancellableIterator(
    source[Symbol.asyncIterator](),
    async event => {
      let activeTenantId: string;

      try {
        activeTenantId = await resolveActiveTenantId();
      } catch {
        return 'close';
      }

      if (
        !activeTenantId ||
        activeTenantId !== expectedTenantId
      ) {
        return 'close';
      }

      return extractTenantId(event) === activeTenantId
        ? 'emit'
        : 'skip';
    },
  );
}
