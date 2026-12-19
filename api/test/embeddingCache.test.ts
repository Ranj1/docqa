import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { HashingEmbedder, type QueryEmbedder } from '../src/ai/embeddings.js';
import { cleanQuestion, embeddingCacheDeps, embeddingCacheKey, embedQuestion } from '../src/ai/embeddingCache.js';
import { config } from '../src/config/env.js';
import { embeddingCacheTotal } from '../src/lib/metrics.js';
import { closeRedis, getRedis, readyRedis } from '../src/lib/redis.js';
import { metricValue } from './helpers.js';

// A second client WITHOUT the key prefix, to look at and clean up the test keys.
const raw = new Redis(config.redis.url);
const defaults = { ...embeddingCacheDeps };

/** The fake embedder, but it notes every text it is asked to embed. */
class CountingEmbedder implements QueryEmbedder {
  readonly calls: string[] = [];
  private readonly hashing = new HashingEmbedder();
  constructor(readonly modelName = 'counting-v1') {}

  async embedQuery(text: string): Promise<number[]> {
    this.calls.push(text);
    return this.hashing.embed(text);
  }
}

const QUESTION = 'What is the hotel limit per night in Pune?';
const rawKey = (workspaceId: string, embedder: QueryEmbedder, question = QUESTION) =>
  `${config.redis.prefix}${embeddingCacheKey(workspaceId, embedder.modelName, question)}`;

async function counts() {
  return {
    hit: await metricValue(embeddingCacheTotal, { result: 'hit' }),
    miss: await metricValue(embeddingCacheTotal, { result: 'miss' }),
    error: await metricValue(embeddingCacheTotal, { result: 'error' }),
  };
}

async function clearCacheKeys() {
  const keys = await raw.keys(`${config.redis.prefix}qemb:*`);
  if (keys.length > 0) await raw.del(...keys);
}

beforeEach(async () => {
  Object.assign(embeddingCacheDeps, defaults);
  await readyRedis();
  await clearCacheKeys();
});

afterAll(async () => {
  await clearCacheKeys();
  await raw.quit();
  await closeRedis();
});

describe('the question embedding cache', () => {
  it('the second time, gives back exactly the same numbers without calling the model', async () => {
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();
    const before = await counts();

    const first = await embedQuestion(embedder, workspaceId, QUESTION);
    const second = await embedQuestion(embedder, workspaceId, QUESTION);

    expect(embedder.calls).toEqual([QUESTION]);
    expect(second).toEqual(first); // every number, to the last bit
    expect(await counts()).toEqual({ hit: before.hit + 1, miss: before.miss + 1, error: before.error });
  });

  it('ignores extra spaces, but not letter case', async () => {
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();

    await embedQuestion(embedder, workspaceId, `  What is the  hotel limit\nper night in Pune?  `);
    await embedQuestion(embedder, workspaceId, QUESTION);
    await embedQuestion(embedder, workspaceId, QUESTION.toLowerCase());

    // The model always gets the cleaned text, so a saved vector is what it would have returned.
    expect(embedder.calls).toEqual([QUESTION, QUESTION.toLowerCase()]);
    expect(cleanQuestion(' a \t b\n\nc ')).toBe('a b c');
  });

  it('keeps separate entries for each workspace and each model', async () => {
    const embedder = new CountingEmbedder();
    const otherModel = new CountingEmbedder('counting-v2');
    const workspaceId = randomUUID();

    await embedQuestion(embedder, workspaceId, QUESTION);
    await embedQuestion(embedder, workspaceId, QUESTION); // saved
    await embedQuestion(embedder, randomUUID(), QUESTION);
    await embedQuestion(otherModel, workspaceId, QUESTION);

    expect(embedder.calls).toHaveLength(2);
    expect(otherModel.calls).toHaveLength(1);
  });

  it('saves 8 bytes per number, with an expiry time, and never the question text', async () => {
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();
    await embedQuestion(embedder, workspaceId, QUESTION);

    const key = rawKey(workspaceId, embedder);
    expect(key).toMatch(new RegExp(`^${config.redis.prefix}qemb:v1:${workspaceId}:counting-v1:768:[0-9a-f]{64}$`));
    expect((await raw.getBuffer(key))!.length).toBe(768 * 8);
    const ttl = await raw.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(embeddingCacheDeps.ttlSeconds);
  });

  it('an entry is gone once it expires', async () => {
    embeddingCacheDeps.ttlSeconds = 1;
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();

    await embedQuestion(embedder, workspaceId, QUESTION);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await embedQuestion(embedder, workspaceId, QUESTION);

    expect(embedder.calls).toHaveLength(2);
  });

  it('is off when the expiry time is 0', async () => {
    embeddingCacheDeps.ttlSeconds = 0;
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();
    const before = await counts();

    await embedQuestion(embedder, workspaceId, ` ${QUESTION} `);
    await embedQuestion(embedder, workspaceId, ` ${QUESTION} `);

    expect(embedder.calls).toEqual([` ${QUESTION} `, ` ${QUESTION} `]); // exactly as before the cache existed
    expect(await raw.exists(rawKey(workspaceId, embedder))).toBe(0);
    expect(await counts()).toEqual(before);
  });

  it('a saved value of the wrong size counts as a miss and is replaced', async () => {
    const embedder = new CountingEmbedder();
    const workspaceId = randomUUID();
    const key = rawKey(workspaceId, embedder);
    await raw.set(key, 'not a vector');
    const before = await counts();

    const vector = await embedQuestion(embedder, workspaceId, QUESTION);

    expect(embedder.calls).toHaveLength(1);
    expect(vector).toHaveLength(768);
    expect((await raw.getBuffer(key))!.length).toBe(768 * 8);
    expect((await counts()).miss).toBe(before.miss + 1);
  });

  it('passes on a model error, and saves nothing', async () => {
    const broken: QueryEmbedder = {
      modelName: 'broken',
      embedQuery: async () => {
        throw new Error('network down');
      },
    };
    const workspaceId = randomUUID();

    await expect(embedQuestion(broken, workspaceId, QUESTION)).rejects.toThrow('network down');
    expect(await raw.exists(rawKey(workspaceId, broken))).toBe(0);
  });
});

describe('when Redis is down or slow, the model is called as usual', () => {
  it('Redis not connected: no waiting, counted as an error', async () => {
    embeddingCacheDeps.redis = () => null;
    const embedder = new CountingEmbedder();
    const before = await counts();

    await embedQuestion(embedder, randomUUID(), QUESTION);

    expect(embedder.calls).toEqual([QUESTION]);
    expect((await counts()).error).toBe(before.error + 1);
  });

  it('a read that fails', async () => {
    embeddingCacheDeps.redis = () => ({
      getBuffer: async () => {
        throw new Error('Connection is closed.');
      },
      set: async () => 'OK' as const,
    }) as unknown as ReturnType<typeof getRedis>;
    const embedder = new CountingEmbedder();
    const before = await counts();

    const vector = await embedQuestion(embedder, randomUUID(), QUESTION);

    expect(vector).toHaveLength(768);
    expect((await counts()).error).toBe(before.error + 1);
  });

  it('a read that never answers is given up on after 100 ms', async () => {
    embeddingCacheDeps.redis = () => ({
      getBuffer: () => new Promise(() => {}),
      set: () => new Promise(() => {}),
    }) as unknown as ReturnType<typeof getRedis>;
    const embedder = new CountingEmbedder();

    const started = performance.now();
    const vector = await embedQuestion(embedder, randomUUID(), QUESTION);
    const elapsed = performance.now() - started;

    expect(vector).toHaveLength(768);
    expect(elapsed).toBeGreaterThanOrEqual(95);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('a save that fails: the question still gets its vector', async () => {
    embeddingCacheDeps.redis = () => ({
      getBuffer: async () => null,
      set: async () => {
        throw new Error('OOM command not allowed when used memory > maxmemory');
      },
    }) as unknown as ReturnType<typeof getRedis>;
    const embedder = new CountingEmbedder();

    await expect(embedQuestion(embedder, randomUUID(), QUESTION)).resolves.toHaveLength(768);
  });
});
