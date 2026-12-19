/**
 * Saves the embedding of each question in Redis, so the same question asked
 * again in the same workspace doesn't call the embedding model again.
 *
 * Why only this, and not answers or database reads: the load test showed that
 * pages take a few milliseconds, so caching them would save almost nothing
 * and could show old data. An answer depends on the documents and on the
 * conversation, so a saved answer could be wrong. An embedding depends only
 * on the text and the model: the same text always gives the same numbers,
 * so a saved one is never out of date, even when documents change.
 *
 * The key holds:
 * - the workspace ID: each workspace has its own entries, so one team can't
 *   tell from a fast reply what another team asked;
 * - the model and the number of dimensions: a new model never reads old vectors;
 * - a SHA-256 hash of the question: Redis never holds the question text.
 *
 * Fail open, like the rate limits: if Redis is down, slow or returns
 * something odd, the model is called as before. The cache can only make a
 * question faster, never break it.
 */
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from '../config/env.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { embeddingCacheTotal } from '../lib/metrics.js';
import { getRedis } from '../lib/redis.js';
import type { QueryEmbedder } from './embeddings.js';

/** A Redis read or write that takes longer than this is given up on. A normal one takes about 1 ms. */
const REDIS_TIMEOUT_MS = 100;

/** Tests swap these. The eval sets ttlSeconds to 0, so it never needs Redis. */
export const embeddingCacheDeps = {
  /** null = Redis isn't connected right now: skip the cache without waiting. */
  redis: (): Pick<Redis, 'getBuffer' | 'set'> | null => {
    const redis = getRedis();
    return redis.status === 'ready' ? redis : null;
  },
  /** How long an entry lasts. 0 = the cache is off. */
  ttlSeconds: config.ai.embeddingCacheTtlSeconds,
};

/** "  What is the  hotel limit? " -> "What is the hotel limit?". Letter case is kept: it can change the embedding. */
export function cleanQuestion(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function embeddingCacheKey(workspaceId: string, modelName: string, question: string): string {
  const hash = createHash('sha256').update(question).digest('hex');
  return `qemb:v1:${workspaceId}:${modelName}:${config.ai.embeddingDimensions}:${hash}`;
}

/**
 * Embeds a search question, using a saved embedding when there is one.
 * Errors from the model are passed on, exactly as without the cache.
 */
export async function embedQuestion(embedder: QueryEmbedder, workspaceId: string, question: string): Promise<number[]> {
  const ttlSeconds = embeddingCacheDeps.ttlSeconds;
  if (ttlSeconds <= 0) return embedder.embedQuery(question);

  // The model gets the cleaned text too, so a saved vector is exactly what
  // the model would have returned for this question.
  const text = cleanQuestion(question);
  const key = embeddingCacheKey(workspaceId, embedder.modelName, text);
  const redis = embeddingCacheDeps.redis();
  if (!redis) {
    embeddingCacheTotal.inc({ result: 'error' });
    return embedder.embedQuery(text);
  }

  try {
    const saved = await withTimeout(redis.getBuffer(key), REDIS_TIMEOUT_MS);
    const vector = saved ? fromBytes(saved) : null;
    if (vector) {
      embeddingCacheTotal.inc({ result: 'hit' });
      return vector;
    }
    embeddingCacheTotal.inc({ result: 'miss' });
  } catch (err) {
    logger.warn({ err: describeError(err) }, 'Embedding cache skipped: Redis read failed');
    embeddingCacheTotal.inc({ result: 'error' });
    return embedder.embedQuery(text);
  }

  const vector = await embedder.embedQuery(text);
  try {
    await withTimeout(redis.set(key, toBytes(vector), 'EX', ttlSeconds), REDIS_TIMEOUT_MS);
  } catch (err) {
    // The question still gets its answer; only the next one misses the cache.
    logger.warn({ err: describeError(err) }, 'Embedding cache: saving failed');
  }
  return vector;
}

/** 8 bytes per number (a JavaScript number is a 64-bit float), so nothing is rounded: 768 numbers = 6 KB. */
function toBytes(vector: number[]): Buffer {
  const bytes = Buffer.alloc(vector.length * 8);
  vector.forEach((x, i) => bytes.writeDoubleLE(x, i * 8));
  return bytes;
}

/** null when the saved value isn't a vector of the right size: then it is a miss, and gets replaced. */
function fromBytes(bytes: Buffer): number[] | null {
  const dimensions = config.ai.embeddingDimensions;
  if (bytes.length !== dimensions * 8) return null;
  const vector = Array.from({ length: dimensions }, (_, i) => bytes.readDoubleLE(i * 8));
  return vector.every(Number.isFinite) ? vector : null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
