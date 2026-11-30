/**
 * Iterateur filtrant dont l'annulation ne depend pas
 * de la resolution du next() actuellement en attente.
 */

export type EventDecision =
  | 'emit'
  | 'skip'
  | 'close';

export function cancellableIterator<T>(
  source: AsyncIterator<T>,
  decide: (event: T) => Promise<EventDecision>,
): AsyncIterableIterator<T> {
  let closed = false;
  let closing: Promise<void> | undefined;
  let serial: Promise<void> = Promise.resolve();

  const cancellationListeners =
    new Set<() => void>();

  function done(): IteratorResult<T> {
    return {
      value: undefined,
      done: true,
    };
  }

  function close(): Promise<void> {
    if (closing) return closing;

    closed = true;

    // Planifier la fermeture une seule fois.
    // Ne jamais attendre la file des next().
    closing = Promise.resolve().then(async () => {
      await source.return?.(undefined);
    });

    for (const listener of cancellationListeners) {
      listener();
    }

    cancellationListeners.clear();

    return closing;
  }

  /**
   * Une annulation reveille l'attente courante.
   * Les promesses tardives restent observees pour
   * eviter les rejets non geres.
   */
  function untilCancelled<R>(
    work: Promise<R>,
  ): Promise<
    | { cancelled: true }
    | { cancelled: false; value: R }
  > {
    return new Promise((resolve, reject) => {
      let settled = false;

      function onCancel() {
        if (settled) return;

        settled = true;
        cancellationListeners.delete(onCancel);

        resolve({ cancelled: true });
      }

      cancellationListeners.add(onCancel);

      work.then(
        value => {
          if (settled) return;

          settled = true;
          cancellationListeners.delete(onCancel);

          resolve({
            cancelled: false,
            value,
          });
        },
        error => {
          if (settled) return;

          settled = true;
          cancellationListeners.delete(onCancel);

          reject(error);
        },
      );

      if (closed) onCancel();
    });
  }

  async function pull(): Promise<IteratorResult<T>> {
    try {
      while (!closed) {
        const incoming = await untilCancelled(
          Promise.resolve().then(() => {
            if (closed) return done();

            return source.next();
          }),
        );

        if (incoming.cancelled || closed) {
          return done();
        }

        const event = incoming.value;

        if (event.done) {
          await close();
          return done();
        }

        const decision = await untilCancelled(
          Promise.resolve().then(() => {
            if (closed) {
              return 'close' as EventDecision;
            }

            return decide(event.value);
          }),
        );

        if (decision.cancelled || closed) {
          return done();
        }

        if (decision.value === 'skip') {
          continue;
        }

        // Toute decision inconnue ferme le flux.
        if (decision.value !== 'emit') {
          await close();
          return done();
        }

        return {
          value: event.value,
          done: false,
        };
      }

      return done();

    } catch (error) {
      try {
        await close();
      } catch {
        // Conserver l'erreur initiale.
      }

      throw error;
    }
  }

  const iterator: AsyncIterableIterator<T> = {
    next(): Promise<IteratorResult<T>> {
      if (closed) {
        return Promise.resolve(done());
      }

      // Serialiser les lectures concurrentes
      // sans bloquer la methode return().
      const operation = serial.then(pull);

      serial = operation.then(
        () => undefined,
        () => undefined,
      );

      return operation.then(result => {
        return closed ? done() : result;
      });
    },

    async return(): Promise<IteratorResult<T>> {
      await close();
      return done();
    },

    async throw(error?: unknown): Promise<IteratorResult<T>> {
      try {
        await close();
      } catch {
        // Conserver l'erreur fournie par l'appelant.
      }

      throw error;
    },

    [Symbol.asyncIterator]() {
      return this;
    },
  };

  return iterator;
}
