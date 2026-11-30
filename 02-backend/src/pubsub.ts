import { RedisPubSub } from 'graphql-redis-subscriptions';
import Redis from 'ioredis';
import { deserializeTransportEvent } from './middleware/eventTransport';
import { resolveRedisConfig } from './utils/redisConfig';
import type { RedisOptions } from 'ioredis';

// Valider la configuration avant toute creation de client.
const redisConfig = resolveRedisConfig(process.env);

const retryStrategy = (times: number) =>
  Math.min(times * 50, 2000);

function connectionOptions(): RedisOptions {
  return {
    retryStrategy,

    // Borner les operations et limiter les attentes
    // lors de la perte du transport evenementiel.
    connectTimeout: 3000,
    commandTimeout: 1500,
    maxRetriesPerRequest: 1,

    // Les identites ACL ne disposent pas de INFO.
    enableReadyCheck: redisConfig.mode === 'legacy',

    autoResubscribe: true,
    autoResendUnfulfilledCommands: false,

    // Conserver la verification TLS des certificats.
    ...(redisConfig.tls
      ? { tls: { rejectUnauthorized: true } }
      : {}),
  };
}

function createRedisClient(
  url: string,
  identity: 'publisher' | 'subscriber',
): Redis {
  const client = new Redis(
    url,
    connectionOptions(),
  );

  // Ne jamais journaliser les URL, options de
  // connexion ou objets d'erreur contenant des secrets.
  client.on('error', () => {
    console.error(
      '[redis] Erreur de connexion : ' + identity,
    );
  });

  return client;
}

export const pubsub = new RedisPubSub({
  publisher: createRedisClient(
    redisConfig.publisherUrl,
    'publisher',
  ),
  subscriber: createRedisClient(
    redisConfig.subscriberUrl,
    'subscriber',
  ),
  deserializer: (message, context) =>
    deserializeTransportEvent(message, context),
});

// ─── Topics ───────────────────────────────────────────────────────────────────

export const TOPICS = {
  INCIDENT_CREATED: 'INCIDENT_CREATED',
  INCIDENT_STATUS_CHANGED: (id: string) => `INCIDENT_STATUS_CHANGED_${id}`,
  LOG_ENTRY_ADDED: (incidentId: string, cell: string) => `LOG_ENTRY_ADDED_${incidentId}_${cell}`,
  LOG_ENTRY_UPDATED: (incidentId: string, cell: string) => `LOG_ENTRY_UPDATED_${incidentId}_${cell}`,
  TIMELINE_EVENT_ADDED: (incidentId: string) => `TIMELINE_EVENT_ADDED_${incidentId}`,
  DOCUMENT_UPLOADED: (incidentId: string) => `DOCUMENT_UPLOADED_${incidentId}`,
} as const;
