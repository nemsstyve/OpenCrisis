/**
 * Configuration du transport evenementiel Redis.
 *
 * Module pur : aucune connexion reseau, aucune lecture
 * de fichier et aucune modification de process.env.
 *
 * Les erreurs ne doivent jamais contenir les valeurs
 * des URL, les identifiants ou les mots de passe.
 */

export type RedisEnvironment = Readonly<{
  NODE_ENV?: string;
  REDIS_URL?: string;
  REDIS_PUBLISHER_URL?: string;
  REDIS_SUBSCRIBER_URL?: string;
}>;

export type RedisConnectionConfig = Readonly<{
  publisherUrl: string;
  subscriberUrl: string;
  mode: 'legacy' | 'acl';
  tls: boolean;
}>;

export type RedisConfigErrorCode =
  | 'INVALID_ENVIRONMENT'
  | 'MISSING_CONFIGURATION'
  | 'PARTIAL_CONFIGURATION'
  | 'AMBIGUOUS_CONFIGURATION'
  | 'LEGACY_FORBIDDEN'
  | 'INVALID_URL'
  | 'INVALID_PROTOCOL'
  | 'INVALID_ENDPOINT'
  | 'INVALID_DATABASE'
  | 'UNSUPPORTED_URL_OPTIONS'
  | 'MISSING_CREDENTIALS'
  | 'DEFAULT_IDENTITY_FORBIDDEN'
  | 'SHARED_IDENTITY'
  | 'SHARED_PASSWORD'
  | 'ENDPOINT_MISMATCH'
  | 'TLS_REQUIRED';

export class RedisConfigError extends Error {
  constructor(
    public readonly code: RedisConfigErrorCode,
  ) {
    super(
      '[redis-config] Configuration refusee : '
      + code,
    );

    this.name = 'RedisConfigError';
  }
}

function fail(
  code: RedisConfigErrorCode,
): never {
  throw new RedisConfigError(code);
}

function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return fail('INVALID_URL');
  }
}

function parseRedisUrl(
  value: string,
  authenticated: boolean,
): URL {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    return fail('INVALID_URL');
  }

  // Refuser toute normalisation implicite des caracteres
  // de controle ASCII avant interpretation de l'URL.
  if (/[\x00-\x20\x7f]/.test(value)) {
    return fail('INVALID_URL');
  }

  // Les delimiteurs vides sont egalement interdits.
  // Les caracteres percent-encodes restent acceptables.
  if (value.includes('?') || value.includes('#')) {
    return fail('UNSUPPORTED_URL_OPTIONS');
  }

  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    return fail('INVALID_URL');
  }

  if (
    parsed.protocol !== 'redis:' &&
    parsed.protocol !== 'rediss:'
  ) {
    return fail('INVALID_PROTOCOL');
  }

  // ioredis detecte TLS a partir du prefixe litteral
  // rediss://. Imposer une forme canonique.
  if (
    !value.startsWith('redis://') &&
    !value.startsWith('rediss://')
  ) {
    return fail('INVALID_URL');
  }

  if (!parsed.hostname) {
    return fail('INVALID_ENDPOINT');
  }

  const port = Number(parsed.port || '6379');

  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return fail('INVALID_ENDPOINT');
  }

  if (
    parsed.pathname !== '' &&
    parsed.pathname !== '/' &&
    parsed.pathname !== '/0'
  ) {
    return fail('INVALID_DATABASE');
  }

  if (
    parsed.search ||
    parsed.hash
  ) {
    return fail('UNSUPPORTED_URL_OPTIONS');
  }

  const username = decodeCredential(
    parsed.username,
  );

  const password = decodeCredential(
    parsed.password,
  );

  if (authenticated) {
    if (
      username.trim().length === 0 ||
      password.trim().length === 0
    ) {
      return fail('MISSING_CREDENTIALS');
    }

    if (username === 'default') {
      return fail('DEFAULT_IDENTITY_FORBIDDEN');
    }
  }

  return parsed;
}

function endpoint(url: URL): string {
  return [
    url.protocol,
    url.hostname.toLowerCase(),
    url.port || '6379',
  ].join('|');
}

/**
 * Production :
 * - deux connexions authentifiees distinctes ;
 * - aucun mode legacy ;
 * - TLS obligatoire ;
 * - endpoint commun ;
 * - base Redis 0.
 *
 * Developpement et test :
 * - mode ACL accepte ;
 * - REDIS_URL historique accepte explicitement ;
 * - aucun fallback silencieux dans ce module.
 */
export function resolveRedisConfig(
  env: RedisEnvironment,
): RedisConnectionConfig {
  const environment =
    env.NODE_ENV ?? 'development';

  if (
    environment !== 'development' &&
    environment !== 'test' &&
    environment !== 'production'
  ) {
    return fail('INVALID_ENVIRONMENT');
  }

  const production =
    environment === 'production';

  const hasLegacy =
    env.REDIS_URL !== undefined;

  const hasPublisher =
    env.REDIS_PUBLISHER_URL !== undefined;

  const hasSubscriber =
    env.REDIS_SUBSCRIBER_URL !== undefined;

  if (hasPublisher !== hasSubscriber) {
    return fail('PARTIAL_CONFIGURATION');
  }

  if (
    hasLegacy &&
    hasPublisher &&
    hasSubscriber
  ) {
    return fail('AMBIGUOUS_CONFIGURATION');
  }

  if (hasPublisher && hasSubscriber) {
    const publisher = parseRedisUrl(
      env.REDIS_PUBLISHER_URL!,
      true,
    );

    const subscriber = parseRedisUrl(
      env.REDIS_SUBSCRIBER_URL!,
      true,
    );

    if (
      decodeCredential(publisher.username) ===
      decodeCredential(subscriber.username)
    ) {
      return fail('SHARED_IDENTITY');
    }

    if (
      decodeCredential(publisher.password) ===
      decodeCredential(subscriber.password)
    ) {
      return fail('SHARED_PASSWORD');
    }

    if (
      endpoint(publisher) !==
      endpoint(subscriber)
    ) {
      return fail('ENDPOINT_MISMATCH');
    }

    const tls =
      publisher.protocol === 'rediss:';

    if (production && !tls) {
      return fail('TLS_REQUIRED');
    }

    return Object.freeze({
      publisherUrl: env.REDIS_PUBLISHER_URL!,
      subscriberUrl: env.REDIS_SUBSCRIBER_URL!,
      mode: 'acl' as const,
      tls,
    });
  }

  if (hasLegacy) {
    if (production) {
      return fail('LEGACY_FORBIDDEN');
    }

    const parsed = parseRedisUrl(
      env.REDIS_URL!,
      false,
    );

    return Object.freeze({
      publisherUrl: env.REDIS_URL!,
      subscriberUrl: env.REDIS_URL!,
      mode: 'legacy' as const,
      tls: parsed.protocol === 'rediss:',
    });
  }

  return fail('MISSING_CONFIGURATION');
}
