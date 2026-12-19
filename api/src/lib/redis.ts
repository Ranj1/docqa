import { Redis } from 'ioredis';
import { config } from '../config/env.js';
import { describeError } from './errors.js';
import { logger } from './logger.js';

let client: Redis | null = null;
/** true once the client has connected, or the start-up wait has ended. After that, readyRedis never waits. */
let startupOver = false;
/** The one start-up wait, shared by every request that arrives during it. */
let firstWait: Promise<void> | null = null;

/**
 * One Redis connection for the app, opened on first use.
 *
 * Rate limits and the embedding cache must never slow down or break the app
 * when Redis is down, so:
 * - enableOfflineQueue: false -> while disconnected, commands fail at once
 *   instead of waiting in a queue;
 * - maxRetriesPerRequest: 1 and a short connect timeout -> a dead Redis is
 *   noticed in about a second.
 * ioredis keeps reconnecting in the background, so limits come back by
 * themselves when Redis does.
 */
export function getRedis(): Redis {
  if (!client) {
    const c = new Redis(config.redis.url, {
      keyPrefix: config.redis.prefix,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
      retryStrategy: (times) => Math.min(times * 200, 5_000),
    });
    c.on('error', (err) => logger.warn({ err: describeError(err) }, 'Redis connection problem'));
    c.once('ready', () => {
      if (client === c) startupOver = true;
    });
    client = c;
    startupOver = false;
    firstWait = null;
  }
  return client;
}

/**
 * The client connects in the background. At start-up, wait for it briefly
 * (up to `timeoutMs`) instead of failing the first requests.
 *
 * Only at start-up: after that, a Redis that isn't connected fails at once.
 * Waiting on every request during an outage made each rate-limited request
 * a second slower (found by checking the app with Redis stopped).
 */
export async function readyRedis(timeoutMs = 1_000): Promise<Redis> {
  const redis = getRedis();
  if (redis.status === 'ready') return redis;
  if (startupOver) throw new Error(`Redis is not connected (status: ${redis.status})`);
  firstWait ??= waitUntilReady(redis, timeoutMs).finally(() => {
    if (client === redis) startupOver = true;
  });
  await firstWait;
  return redis;
}

function waitUntilReady(redis: Redis, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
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
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const c = client;
  client = null;
  firstWait = null;
  await c.quit().catch(() => c.disconnect());
}
