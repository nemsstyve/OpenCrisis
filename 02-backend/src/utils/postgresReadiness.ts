/**
 * Controle de disponibilite PostgreSQL.
 *
 * Le module ne cree aucune connexion et ne lit
 * aucune variable d'environnement.
 *
 * La requete SQL est injectee par l'appelant.
 * Contrat attendu : SELECT 1::int AS ready.
 */

export const POSTGRES_STARTUP_TIMEOUT_MS = 5000;
export const POSTGRES_PROBE_TIMEOUT_MS = 1000;

const MAX_TIMEOUT_MS = 60000;

export type PostgresReadinessQuery =
  () => Promise<unknown>;

export type PostgresReadinessErrorCode =
  | 'INVALID_TIMEOUT'
  | 'INVALID_QUERY'
  | 'QUERY_FAILED'
  | 'INVALID_RESPONSE'
  | 'TIMEOUT';

export class PostgresReadinessError extends Error {
  constructor(
    public readonly code: PostgresReadinessErrorCode,
  ) {
    super('[postgres-readiness] ' + code);

    this.name = 'PostgresReadinessError';
  }
}

function validateTimeout(timeoutMs: number): void {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new PostgresReadinessError(
      'INVALID_TIMEOUT',
    );
  }
}

function validResponse(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length !== 1
  ) {
    return false;
  }

  const row: unknown = value[0];

  return (
    typeof row === 'object' &&
    row !== null &&
    !Array.isArray(row) &&
    Object.prototype.hasOwnProperty.call(
      row,
      'ready',
    ) &&
    (row as Record<string, unknown>).ready === 1
  );
}

async function bounded(
  operation: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timer:
    ReturnType<typeof setTimeout> |
    undefined;

  const timeout = new Promise<never>(
    (_, reject) => {
      timer = setTimeout(
        () => reject(
          new PostgresReadinessError(
            'TIMEOUT',
          ),
        ),
        timeoutMs,
      );
    },
  );

  try {
    await Promise.race([
      operation,
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export type PostgresReadiness = Readonly<{
  awaitStartup(
    timeoutMs?: number,
  ): Promise<void>;

  probe(
    timeoutMs?: number,
  ): Promise<void>;

  hasInFlightQuery(): boolean;
}>;

/**
 * Une seule requete SQL en cours par instance.
 *
 * Un timeout de l'appelant ne libere pas
 * artificiellement la requete sous-jacente.
 *
 * La requete reste mutualisee jusqu'a sa
 * resolution ou son rejet effectif.
 *
 * Le delai applicatif ne constitue pas une
 * annulation SQL cote PostgreSQL.
 */
export function createPostgresReadiness(
  query: PostgresReadinessQuery,
): PostgresReadiness {
  if (typeof query !== 'function') {
    throw new PostgresReadinessError(
      'INVALID_QUERY',
    );
  }

  let inFlight: Promise<void> | undefined;

  async function execute(): Promise<void> {
    let result: unknown;

    try {
      result = await query();
    } catch {
      // Ne pas propager les erreurs Prisma,
      // URL SQL ou informations de connexion.
      throw new PostgresReadinessError(
        'QUERY_FAILED',
      );
    }

    if (!validResponse(result)) {
      throw new PostgresReadinessError(
        'INVALID_RESPONSE',
      );
    }
  }

  function sharedQuery(): Promise<void> {
    if (inFlight) {
      return inFlight;
    }

    const current =
      Promise.resolve().then(execute);

    inFlight = current;

    const clear = () => {
      if (inFlight === current) {
        inFlight = undefined;
      }
    };

    // Les deux branches sont prises en charge,
    // y compris apres un timeout de l'appelant.
    void current.then(clear, clear);

    return current;
  }

  async function check(
    timeoutMs: number,
  ): Promise<void> {
    validateTimeout(timeoutMs);

    await bounded(
      sharedQuery(),
      timeoutMs,
    );
  }

  return Object.freeze({
    awaitStartup(
      timeoutMs = POSTGRES_STARTUP_TIMEOUT_MS,
    ): Promise<void> {
      return check(timeoutMs);
    },

    probe(
      timeoutMs = POSTGRES_PROBE_TIMEOUT_MS,
    ): Promise<void> {
      return check(timeoutMs);
    },

    hasInFlightQuery(): boolean {
      return inFlight !== undefined;
    },
  });
}
