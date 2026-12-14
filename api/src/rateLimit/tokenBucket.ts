import type { Redis } from 'ioredis';

export interface BucketRule {
  /** How many requests are allowed at once (the bucket size). */
  capacity: number;
  /** How long an empty bucket takes to fill up completely again. */
  windowMs: number;
}

export interface BucketResult {
  allowed: boolean;
  /** Whole tokens left after this request. */
  remaining: number;
  /** When `allowed` is false: how long until one token is back. */
  retryAfterMs: number;
}

/**
 * Token bucket, run INSIDE Redis as one Lua script.
 *
 * Each key stores two numbers: how many tokens are left, and when we last
 * looked. On every request we first add the tokens that dripped back since
 * then (capacity / windowMs per millisecond), then try to take one.
 *
 * Why a Lua script: Redis runs a script as one step, so two API servers
 * handling requests for the same user at the same moment can't both read
 * "1 token left" and both let the request through.
 *
 * Why Redis's own clock (TIME): every API server then uses the same clock,
 * even if the servers' clocks drift apart.
 */
const SCRIPT = `
local capacity = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local rate = capacity / window

local saved = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(saved[1])
local ts = tonumber(saved[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)

local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) / rate)
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
-- After one full window without requests the bucket is full again,
-- so the key can go: Redis memory stays small.
redis.call('PEXPIRE', KEYS[1], window)
return { allowed, math.floor(tokens), retry }
`;

interface WithTakeToken {
  takeToken(key: string, capacity: number, windowMs: number, cost: number): Promise<[number, number, number]>;
}

const defined = new WeakSet<Redis>();

export async function takeToken(redis: Redis, key: string, rule: BucketRule, cost = 1): Promise<BucketResult> {
  // defineCommand sends the script once (SCRIPT LOAD) and then calls it by
  // its SHA hash (EVALSHA); if Redis restarted and forgot it, ioredis sends
  // it again automatically.
  if (!defined.has(redis)) {
    redis.defineCommand('takeToken', { numberOfKeys: 1, lua: SCRIPT });
    defined.add(redis);
  }
  const [allowed, remaining, retryAfterMs] = await (redis as unknown as WithTakeToken).takeToken(
    key,
    rule.capacity,
    rule.windowMs,
    cost,
  );
  return { allowed: allowed === 1, remaining, retryAfterMs };
}
