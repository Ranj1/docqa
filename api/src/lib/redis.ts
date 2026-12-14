import { Redis } from 'ioredis';
import { config } from '../config/env.js';
import { describeError } from './errors.js';
import { logger } from './logger.js';

let client: Redis | null = null;

/**
 * One Redis connection for the app, opened on first use.
 *
 * Rate limits must never slow down or break the app when Redis is down, so:
 * - enableOfflineQueue: false -> while disconnected, commands fail at once
 *   instead of waiting in a queue;
 * - maxRetriesPerRequest: 1 and a short connect timeout -> a dead Redis is
 *   noticed in about a second.
 * ioredis keeps reconnecting in the background, so limits come back by
 * themselves when Redis does.
 */
export function getRedis(): Redis {
  if (!client) {
    client = new Redis(config.redis.url, {
      keyPrefix: config.redis.prefix,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
      retryStrategy: (times) => Math.min(times * 200, 5_000),
    });
    client.on('error', (err) => logger.warn({ err: describeError(err) }, 'Redis connection problem'));
  }
  return client;
}

/**
 * The client connects in the background. Right after start-up, wait for it
 * briefly (up to `timeoutMs`) instead of failing the first requests.
 */
export async function readyRedis(timeoutMs = 1_000): Promise<Redis> {
  const redis = getRedis();
  if (redis.status === 'ready') return redis;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      redis.off('ready', onReady);
      reject(new Error(`Redis is not ready (status: ${redis.status})`));
    }, timeoutMs);
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    redis.once('ready', onReady);
  });
  return redis;
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const c = client;
  client = null;
  await c.quit().catch(() => c.disconnect());
}
