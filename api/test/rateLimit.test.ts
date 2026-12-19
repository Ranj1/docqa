import { Redis } from 'ioredis';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import { rateLimitedTotal, rateLimitSkippedTotal } from '../src/lib/metrics.js';
import { closeRedis, readyRedis } from '../src/lib/redis.js';
import { describeWait, rateLimitDeps, type RuleName } from '../src/rateLimit/rateLimit.js';
import { takeToken, type BucketRule } from '../src/rateLimit/tokenBucket.js';
import { api, bearer, createUser, metricValue, resetDatabase } from './helpers.js';

type User = Awaited<ReturnType<typeof createUser>>;

// A second client WITHOUT the key prefix, only to clean up the test keys.
const raw = new Redis(config.redis.url);
const defaults = structuredClone(config.rateLimits);

/** The app's config is read-only; tests change a limit through this. */
function setLimit(rule: RuleName, value: BucketRule) {
  (config.rateLimits as Record<RuleName, BucketRule>)[rule] = value;
}

async function clearTestKeys() {
  const keys = await raw.keys(`${config.redis.prefix}*`);
  if (keys.length > 0) await raw.del(...keys);
}

beforeEach(async () => {
  await resetDatabase();
  await clearTestKeys();
  Object.assign(config.rateLimits, structuredClone(defaults));
  rateLimitDeps.redis = () => readyRedis();
});

afterAll(async () => {
  await clearTestKeys();
  await raw.quit();
  await closeRedis();
  await pool.end();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('token bucket (in Redis)', () => {
  const rule = { capacity: 3, windowMs: 1_500 }; // 1 token back every 500 ms

  it('allows a burst up to the capacity, then refuses and says how long to wait', async () => {
    const redis = await readyRedis();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await takeToken(redis, 'unit:a', rule));

    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0, 0]);
    expect(results[3]!.retryAfterMs).toBeGreaterThan(0);
    expect(results[3]!.retryAfterMs).toBeLessThanOrEqual(500);
  });

  it('refills over time', async () => {
    const redis = await readyRedis();
    for (let i = 0; i < 3; i++) await takeToken(redis, 'unit:b', rule);
    expect((await takeToken(redis, 'unit:b', rule)).allowed).toBe(false);

    await sleep(550);
    expect((await takeToken(redis, 'unit:b', rule)).allowed).toBe(true);
  });

  it('keeps a separate bucket per key', async () => {
    const redis = await readyRedis();
    for (let i = 0; i < 3; i++) await takeToken(redis, 'unit:c', rule);
    expect((await takeToken(redis, 'unit:c', rule)).allowed).toBe(false);
    expect((await takeToken(redis, 'unit:d', rule)).allowed).toBe(true);
  });

  it('never lets more through than the capacity, even with requests at the same moment', async () => {
    // The check and the update happen in one Lua script, so parallel
    // requests can't both see "1 token left".
    const redis = await readyRedis();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => takeToken(redis, 'unit:race', { capacity: 5, windowMs: 60_000 })),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it('lets the key expire once the bucket would be full again', async () => {
    const redis = await readyRedis();
    await takeToken(redis, 'unit:ttl', rule);
    const ttl = await raw.pttl(`${config.redis.prefix}unit:ttl`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1_500);
  });
});

async function workspaceWithConversation(user: User) {
  const ws = await api().post('/api/v1/workspaces').set(bearer(user.token)).send({ name: 'Limits' }).expect(201);
  const wid = ws.body.workspace.id as string;
  const conv = await api().post(`/api/v1/workspaces/${wid}/conversations`).set(bearer(user.token)).expect(201);
  return { wid, cid: conv.body.conversation.id as string };
}

const ask = (user: User, wid: string, cid: string) =>
  api()
    .post(`/api/v1/workspaces/${wid}/conversations/${cid}/messages`)
    .set(bearer(user.token))
    .send({ content: 'How long do refunds take?' });

describe('limits on the routes', () => {
  it('limits questions per person, with Retry-After and a clear message', async () => {
    setLimit('ask', { capacity: 2, windowMs: 60_000 });
    const ranj = await createUser('Ranj');
    const { wid, cid } = await workspaceWithConversation(ranj);

    const first = await ask(ranj, wid, cid).expect(200);
    expect(first.headers['ratelimit-limit']).toBe('2');
    expect(first.headers['ratelimit-remaining']).toBe('1');
    await ask(ranj, wid, cid).expect(200);

    const blocked = await ask(ranj, wid, cid).expect(429);
    expect(blocked.headers['content-type']).toMatch(/json/); // refused before the stream opens
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(blocked.body.error.message).toMatch(/^You're asking questions too quickly\. Try again in \d+ seconds\.$/);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(30);

    // Someone else is not affected.
    const archana = await createUser('Archana');
    const other = await workspaceWithConversation(archana);
    await ask(archana, other.wid, other.cid).expect(200);
  });

  it('limits upload starts per person', async () => {
    setLimit('upload', { capacity: 1, windowMs: 60 * 60_000 });
    const ranj = await createUser('Ranj');
    const ws = await api().post('/api/v1/workspaces').set(bearer(ranj.token)).send({ name: 'Uploads' }).expect(201);
    const path = `/api/v1/workspaces/${ws.body.workspace.id}/documents`;
    const body = { fileName: 'policy.txt', sizeBytes: 100 };

    await api().post(path).set(bearer(ranj.token)).send(body).expect(201);
    const before = await metricValue(rateLimitedTotal, { rule: 'upload' });
    const blocked = await api().post(path).set(bearer(ranj.token)).send(body).expect(429);
    expect(blocked.body.error.message).toMatch(/^Too many uploads in the last hour\. Try again in \d+ minutes?\.$/);
    // ...and /metrics counts it, so a wave of refusals shows on the dashboard.
    expect(await metricValue(rateLimitedTotal, { rule: 'upload' })).toBe(before + 1);
  });

  it('limits login attempts per email, even when the password is right', async () => {
    setLimit('loginEmail', { capacity: 3, windowMs: 15 * 60_000 });
    const ranj = await createUser('Ranj');
    const login = (email: string, password: string) =>
      api().post('/api/v1/auth/login').send({ email, password });

    for (let i = 0; i < 3; i++) await login(ranj.email, 'wrong-password-123').expect(401);
    const blocked = await login(ranj.email, 'correct-horse-battery').expect(429);
    expect(blocked.body.error.message).toMatch(/^Too many login attempts\. Try again in \d+ minutes?\.$/);

    // Upper case or spaces don't give a fresh bucket.
    await login(`  ${ranj.email.toUpperCase()} `, 'correct-horse-battery').expect(429);

    // Another account is not affected.
    const archana = await createUser('Archana');
    await login(archana.email, 'correct-horse-battery').expect(200);
  });

  it('limits logins per IP address across many emails', async () => {
    setLimit('authIp', { capacity: 3, windowMs: 15 * 60_000 });
    for (let i = 0; i < 3; i++) {
      await api().post('/api/v1/auth/login').send({ email: `guess${i}@example.com`, password: 'x-password-123' }).expect(401);
    }
    await api().post('/api/v1/auth/login').send({ email: 'guess9@example.com', password: 'x-password-123' }).expect(429);
  });

  it('lets requests through when Redis is down (fail open)', async () => {
    setLimit('ask', { capacity: 1, windowMs: 60_000 });
    rateLimitDeps.redis = () => Promise.reject(new Error('Redis is down'));
    const ranj = await createUser('Ranj');
    const { wid, cid } = await workspaceWithConversation(ranj);

    const before = await metricValue(rateLimitSkippedTotal);
    await ask(ranj, wid, cid).expect(200);
    const second = await ask(ranj, wid, cid).expect(200);
    expect(second.headers['ratelimit-limit']).toBeUndefined();
    expect(await metricValue(rateLimitSkippedTotal)).toBe(before + 2);
  });

  it('does not wait for Redis when it was connected and then went away', async () => {
    const redis = await readyRedis();
    const closed = new Promise((resolve) => redis.once('close', resolve));
    redis.disconnect(); // like Redis stopping: the client is no longer connected
    await closed;

    const started = performance.now();
    await expect(readyRedis()).rejects.toThrow('Redis is not connected');
    expect(performance.now() - started).toBeLessThan(100); // not the 1 s start-up wait

    await closeRedis(); // the next test gets a new connection
    await readyRedis();
  });

  it('waits for Redis only once when it is down from the start', async () => {
    await closeRedis();
    const url = config.redis.url;
    (config.redis as { url: string }).url = 'redis://127.0.0.1:1'; // nothing listens there
    try {
      await expect(readyRedis(300)).rejects.toThrow('Redis is not ready'); // the start-up wait

      const started = performance.now();
      await expect(readyRedis(300)).rejects.toThrow('Redis is not connected');
      expect(performance.now() - started).toBeLessThan(100);
    } finally {
      await closeRedis();
      (config.redis as { url: string }).url = url;
    }
    await readyRedis();
  });

  it('reports Redis in the readiness check', async () => {
    const res = await api().get('/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ready', database: 'ok', redis: 'ok' });
  });
});

describe('describeWait', () => {
  it('says seconds under a minute and rounds minutes up', () => {
    expect(describeWait(1)).toBe('1 second');
    expect(describeWait(12)).toBe('12 seconds');
    expect(describeWait(60)).toBe('1 minute');
    expect(describeWait(61)).toBe('2 minutes');
    expect(describeWait(900)).toBe('15 minutes');
  });
});
