import type { Request, RequestHandler } from 'express';
import { config } from '../config/env.js';
import { AppError, describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { rateLimitedTotal, rateLimitSkippedTotal } from '../lib/metrics.js';
import { readyRedis } from '../lib/redis.js';
import { takeToken, type BucketResult } from './tokenBucket.js';

export type RuleName = keyof typeof config.rateLimits;

/** One bucket to take a token from: which rule, and whose bucket. */
export interface LimitCheck {
  rule: RuleName;
  key: string;
}

/** Tests swap this to act as if Redis were down. */
export const rateLimitDeps = { redis: () => readyRedis() };

/**
 * Express middleware: takes one token from each bucket. If any bucket is
 * empty, the request stops with 429 Too Many Requests and a Retry-After
 * header (in seconds) that tells the client when to try again.
 *
 * Fail open: if Redis is down we let the request through and log a warning.
 * A rate limiter that is down should not take the whole app down with it.
 */
export function rateLimit(checks: (req: Request) => LimitCheck[], message: (wait: string) => string): RequestHandler {
  return async (req, res, next) => {
    let results: Array<LimitCheck & BucketResult>;
    try {
      const redis = await rateLimitDeps.redis();
      results = await Promise.all(
        checks(req).map(async (check) => ({
          ...check,
          ...(await takeToken(redis, `rl:${check.rule}:${check.key}`, config.rateLimits[check.rule])),
        })),
      );
    } catch (err) {
      logger.warn({ err: describeError(err) }, 'Rate limit skipped: Redis unavailable');
      rateLimitSkippedTotal.inc();
      next();
      return;
    }

    // Tell the client about the tightest limit.
    const tightest = results.reduce((a, b) => (b.remaining < a.remaining ? b : a));
    res.setHeader('RateLimit-Limit', config.rateLimits[tightest.rule].capacity);
    res.setHeader('RateLimit-Remaining', tightest.remaining);

    const blocked = results.filter((r) => !r.allowed);
    if (blocked.length === 0) {
      next();
      return;
    }
    const waitMs = Math.max(...blocked.map((r) => r.retryAfterMs));
    const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    res.setHeader('Retry-After', waitSeconds);
    logger.info({ rules: blocked.map((r) => r.rule) }, 'Rate limited');
    for (const r of blocked) rateLimitedTotal.inc({ rule: r.rule });
    throw new AppError(429, 'RATE_LIMITED', message(describeWait(waitSeconds)));
  };
}

/** "8 seconds", "1 minute", "12 minutes". */
export function describeWait(seconds: number): string {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}
