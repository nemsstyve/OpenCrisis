/**
 * Controle de disponibilite du transport Redis.
 *
 * Aucune creation de client, aucune lecture de secret
 * et aucune modification de l'environnement.
 *
 * Les clients sont fournis par le composant PubSub.
 */

export const REDIS_STARTUP_TIMEOUT_MS = 5000;
export const REDIS_PROBE_TIMEOUT_MS = 1000;

const MAX_TIMEOUT_MS = 60000;

export type RedisReadinessClient = {
  readonly status: string;

  ping(): Promise<unknown>;

  once(
    event: 'ready' | 'end' | 'error',
    listener: (...args: any[]) => void,
  ): unknown;

  removeListener(
    event: 'ready' | 'end' | 'error',
    listener: (...args: any[]) => void,
  ): unknown;
};

export type RedisReadinessClients = Readonly<{
  publisher: RedisReadinessClient;
  subscriber: RedisReadinessClient;
}>;

export type RedisReadinessErrorCode =
  | 'INVALID_TIMEOUT'
  | 'SHARED_CLIENT'
  | 'NOT_READY'
  | 'CONNECTION_ENDED'
  | 'CONNECTION_ERROR'
  | 'TIMEOUT'
  | 'PING_FAILED'
  | 'INVALID_PING_RESPONSE';

export class RedisReadinessError extends Error {
  constructor(
    public readonly code: RedisReadinessErrorCode,
  ) {
    super('[redis-readiness] ' + code);

    this.name = 'RedisReadinessError';
  }
}

function validateTimeout(timeoutMs: number): void {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new RedisReadinessError(
      'INVALID_TIMEOUT',
    );
  }
}

function validateClients(
  clients: RedisReadinessClients,
): void {
  if (
    clients.publisher === clients.subscriber
  ) {
    throw new RedisReadinessError(
      'SHARED_CLIENT',
    );
  }
}

function isPong(value: unknown): boolean {
  // Connexion normale RESP2.
  if (value === 'PONG') {
    return true;
  }

  // Connexion Redis en mode abonne RESP2.
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value[0] === 'pong' &&
    value[1] === ''
  );
}

function waitClientReady(
  client: RedisReadinessClient,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      client.removeListener('ready', onReady);
      client.removeListener('end', onEnd);
      client.removeListener('error', onError);

      signal.removeEventListener(
        'abort',
        onAbort,
      );
    };

    const finish = (
      error?: RedisReadinessError,
    ) => {
      if (settled) {
        return;
      }

      settled = true;

      cleanup();

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const onReady = () => {
      if (client.status === 'ready') {
        finish();
      } else {
        finish(
          new RedisReadinessError(
            'NOT_READY',
          ),
        );
      }
    };

    const onEnd = () => {
      finish(
        new RedisReadinessError(
          'CONNECTION_ENDED',
        ),
      );
    };

    const onError = () => {
      // Ne jamais propager l'objet d'erreur Redis.
      finish(
        new RedisReadinessError(
          'CONNECTION_ERROR',
        ),
      );
    };

    const onAbort = () => {
      finish(
        new RedisReadinessError('TIMEOUT'),
      );
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    if (client.status === 'ready') {
      finish();
      return;
    }

    if (client.status === 'end') {
      onEnd();
      return;
    }

    client.once('ready', onReady);
    client.once('end', onEnd);
    client.once('error', onError);

    signal.addEventListener(
      'abort',
      onAbort,
      { once: true },
    );

    // Reverification apres installation des ecouteurs.
    if (signal.aborted) {
      onAbort();
    } else if (client.status === 'ready') {
      onReady();
    } else if (client.status === 'end') {
      onEnd();
    }
  });
}

async function probeClient(
  client: RedisReadinessClient,
): Promise<void> {
  if (client.status !== 'ready') {
    throw new RedisReadinessError(
      'NOT_READY',
    );
  }

  let response: unknown;

  try {
    response = await client.ping();
  } catch {
    throw new RedisReadinessError(
      'PING_FAILED',
    );
  }

  if (!isPong(response)) {
    throw new RedisReadinessError(
      'INVALID_PING_RESPONSE',
    );
  }

  if (client.status !== 'ready') {
    throw new RedisReadinessError(
      'NOT_READY',
    );
  }
}

async function bounded<T>(
  timeoutMs: number,
  operation: (
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  validateTimeout(timeoutMs);

  const controller = new AbortController();

  let timer: ReturnType<typeof setTimeout>
    | undefined;

  const timeout = new Promise<never>(
    (_, reject) => {
      timer = setTimeout(() => {
        controller.abort();

        reject(
          new RedisReadinessError('TIMEOUT'),
        );
      }, timeoutMs);
    },
  );

  try {
    return await Promise.race([
      Promise.resolve().then(
        () => operation(controller.signal),
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }

    // Nettoyer aussi les attentes du second client
    // lorsque le premier client echoue.
    controller.abort();
  }
}

function assertBothReady(
  clients: RedisReadinessClients,
): void {
  if (
    clients.publisher.status !== 'ready' ||
    clients.subscriber.status !== 'ready'
  ) {
    throw new RedisReadinessError(
      'NOT_READY',
    );
  }
}

/**
 * Barriere de demarrage.
 * Les clients sont deja en cours de connexion.
 *
 * Un echec de connexion, une fermeture ou un timeout
 * empeche la validation du demarrage.
 */
export async function awaitRedisStartup(
  clients: RedisReadinessClients,
  timeoutMs = REDIS_STARTUP_TIMEOUT_MS,
): Promise<void> {
  validateClients(clients);

  await bounded(timeoutMs, async signal => {
    await Promise.all([
      waitClientReady(
        clients.publisher,
        signal,
      ),

      waitClientReady(
        clients.subscriber,
        signal,
      ),
    ]);

    assertBothReady(clients);

    await Promise.all([
      probeClient(clients.publisher),
      probeClient(clients.subscriber),
    ]);

    assertBothReady(clients);
  });
}

/**
 * Sonde operationnelle.
 * Ne declenche pas volontairement de reconnexion.
 *
 * Les commandes PING deja transmises au client
 * peuvent se terminer apres expiration du delai.
 */
export async function probeRedisReadiness(
  clients: RedisReadinessClients,
  timeoutMs = REDIS_PROBE_TIMEOUT_MS,
): Promise<void> {
  validateClients(clients);

  await bounded(timeoutMs, async () => {
    assertBothReady(clients);

    await Promise.all([
      probeClient(clients.publisher),
      probeClient(clients.subscriber),
    ]);

    assertBothReady(clients);
  });
}
