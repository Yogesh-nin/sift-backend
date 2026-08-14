import type { RedisOptions } from 'ioredis';

/**
 * Turn a `REDIS_URL` into connection options BullMQ can own.
 *
 * The obvious alternative is to hand BullMQ an `new IORedis(url)` instance, and it
 * works — but **BullMQ does not close a connection it did not create**, so the
 * socket outlives `app.close()`. In production that leaves a handle open through
 * shutdown, which is exactly what `enableShutdownHooks` exists to avoid; in tests
 * it is visible as Jest reporting a worker process that "failed to exit
 * gracefully", which is how this was noticed.
 *
 * Passing options instead makes BullMQ responsible for the connection's whole
 * lifecycle, so Nest's shutdown closes it.
 *
 * `maxRetriesPerRequest: null` is required by BullMQ workers rather than chosen:
 * with ioredis's default, a blocking command that outlives the retry budget throws
 * and takes the worker's connection down during any Redis hiccup, when the correct
 * behaviour is to keep waiting.
 */
export function redisConnectionOptions(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  const database = url.pathname.replace('/', '');

  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    // Empty strings rather than absent values would be sent as real credentials.
    username: url.username.length > 0 ? url.username : undefined,
    password: url.password.length > 0 ? url.password : undefined,
    db: database.length > 0 ? Number(database) : 0,
    // `rediss://` is the TLS scheme. Dropping it silently would produce a
    // connection failure against any managed Redis, which almost all require TLS.
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}
