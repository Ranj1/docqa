/**
 * Numbers about the running API, for Prometheus.
 *
 * Prometheus visits GET /metrics every 15 seconds and saves what it reads.
 * We use three kinds of numbers:
 *
 *   Counter    only goes up (questions asked). Prometheus works out the
 *              rate: "questions per minute over the last 5 minutes".
 *   Gauge      goes up and down (jobs waiting right now).
 *   Histogram  counts values in ranges called buckets (under 0.5 s, under
 *              1 s ...), so Prometheus can work out percentiles: "95% of
 *              answers started within 3 seconds".
 *
 * Labels split a number into groups (by route, by status code). Every
 * different label value is a separate series that Prometheus stores, so
 * labels only ever hold a few known values: never user IDs, emails or raw URLs.
 */
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from '@prometheus-io/client';
import express, { type Request, type RequestHandler } from 'express';
import { config } from '../config/env.js';
import { pool } from '../db/pool.js';
import { logger } from './logger.js';

export const registry = new Registry();

// Standard process numbers: CPU, memory, event loop delay, garbage collection.
collectDefaultMetrics({ register: registry });

// ---- HTTP requests ----

const httpRequestDuration = new Histogram({
  name: 'docqa_http_request_duration_seconds',
  help: 'How long API requests take, by method, route and status code. Its _count is the number of requests.',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [registry],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORD = /^[a-z][a-z0-9-]{0,39}$/; // "workspaces", "v1", "complete"
const MAX_ROUTES = 100;
const seenRoutes = new Set<string>();

/**
 * The route label: "/api/v1/workspaces/3f2a.../documents" becomes
 * "/api/v1/workspaces/:id/documents", so every request to one endpoint
 * shares one label.
 *
 * "no_route": the request stopped before reaching an endpoint (an unknown
 * URL, or refused by the login check). Bots trying random URLs would
 * otherwise create a new label each time. As a last safety net, after 100
 * different routes, new ones are counted as "other".
 */
export function routeLabel(req: Request): string {
  if (!req.route) return 'no_route';
  const path = (req.originalUrl.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
  const label = path
    .split('/')
    .map((part) => (UUID.test(part) ? ':id' : part === '' || WORD.test(part) ? part : ':value'))
    .join('/');
  if (seenRoutes.has(label)) return label;
  if (seenRoutes.size >= MAX_ROUTES) return 'other';
  seenRoutes.add(label);
  return label;
}

/** Express middleware: times every request. "close" fires even when the user leaves early. */
export const httpMetrics: RequestHandler = (req, res, next) => {
  const stopTimer = httpRequestDuration.startTimer();
  res.once('close', () => {
    stopTimer({ method: req.method, route: routeLabel(req), status: String(res.statusCode) });
  });
  next();
};

// ---- Questions and answers ----

export type QuestionOutcome = 'answered' | 'uncited' | 'no_sources' | 'stopped' | 'error';

export const questionsTotal = new Counter({
  name: 'docqa_questions_total',
  help:
    'Questions asked, by how they ended: answered (cites a source), uncited (finished without citing one), ' +
    'no_sources (search found nothing), stopped (the user left), error.',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const answerFirstTokenSeconds = new Histogram({
  name: 'docqa_answer_first_token_seconds',
  help: 'Time from receiving a question to sending the first words of the answer: what the user waits for.',
  buckets: [0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 13, 20, 30],
  registers: [registry],
});

export const searchSeconds = new Histogram({
  name: 'docqa_search_duration_seconds',
  help: 'Time to search the document chunks in Postgres (vector and keyword search).',
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
  registers: [registry],
});

// ---- AI provider calls (see ai/measured.ts) ----

export const aiRequests = new Counter({
  name: 'docqa_ai_requests_total',
  help: 'Calls to the AI provider, by purpose (answer, rewrite, rerank, question), model and outcome (ok, error, timeout, stopped).',
  labelNames: ['purpose', 'model', 'outcome'] as const,
  registers: [registry],
});

export const aiSeconds = new Histogram({
  name: 'docqa_ai_request_duration_seconds',
  help: 'How long AI calls take, from the start to the last word.',
  labelNames: ['purpose', 'model'] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
  registers: [registry],
});

export const aiFirstTokenSeconds = new Histogram({
  name: 'docqa_ai_first_token_seconds',
  help: 'How long the chat model takes to send its first words.',
  labelNames: ['purpose', 'model'] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30],
  registers: [registry],
});

export const aiTokens = new Counter({
  name: 'docqa_ai_tokens_total',
  help: 'Tokens used by the chat model, by purpose, model and direction (input or output). Providers charge per token.',
  labelNames: ['purpose', 'model', 'direction'] as const,
  registers: [registry],
});

export const embeddingCacheTotal = new Counter({
  name: 'docqa_embedding_cache_total',
  help:
    'Question embeddings looked up in the Redis cache: hit (no model call), miss (the model was called and the result saved), ' +
    'error (Redis was down or too slow, so the model was called).',
  labelNames: ['result'] as const,
  registers: [registry],
});

// ---- Rate limits ----

export const rateLimitedTotal = new Counter({
  name: 'docqa_rate_limited_total',
  help: 'Requests refused by a rate limit, by rule (ask, upload, loginEmail, authIp).',
  labelNames: ['rule'] as const,
  registers: [registry],
});

export const rateLimitSkippedTotal = new Counter({
  name: 'docqa_rate_limit_skipped_total',
  help: 'Requests let through without a rate-limit check because Redis was down.',
  registers: [registry],
});

// ---- Postgres connections (read from the pool at each scrape) ----
// Registered before the outbox numbers on purpose: Prometheus' visit reads
// these first, so the outbox query below isn't counted as "waiting".

new Gauge({
  name: 'docqa_db_pool_connections',
  help:
    "Connections in the API's Postgres pool: in_use, idle, and waiting (requests waiting for a free connection). " +
    'Waiting above 0 for a while means DB_POOL_MAX is too small for the load.',
  labelNames: ['state'] as const,
  registers: [registry],
  collect() {
    this.set({ state: 'in_use' }, pool.totalCount - pool.idleCount);
    this.set({ state: 'idle' }, pool.idleCount);
    this.set({ state: 'waiting' }, pool.waitingCount);
  },
});

new Gauge({
  name: 'docqa_db_pool_max_connections',
  help: 'The most connections the pool may open (DB_POOL_MAX).',
  registers: [registry],
  collect() {
    this.set(config.db.poolMax);
  },
});

// ---- The outbox (read from Postgres at each scrape) ----

interface OutboxState {
  pending: number;
  oldestSeconds: number;
}

let outboxRead: Promise<OutboxState | null> | undefined;

/**
 * Both outbox numbers come from one small query. Prometheus reads all
 * metrics at once, so the second number reuses the query that is already
 * running instead of starting another.
 */
function readOutbox(): Promise<OutboxState | null> {
  outboxRead ??= pool
    .query<{ pending: string; oldest_seconds: string | null }>(
      `SELECT count(*) AS pending,
              extract(epoch FROM now() - min(created_at)) AS oldest_seconds
       FROM outbox WHERE published_at IS NULL`,
    )
    .then(({ rows }) => ({ pending: Number(rows[0]!.pending), oldestSeconds: Number(rows[0]!.oldest_seconds ?? 0) }))
    .catch((err: unknown) => {
      logger.warn({ err }, 'Could not read the outbox for /metrics');
      return null;
    })
    .finally(() => {
      outboxRead = undefined;
    });
  return outboxRead;
}

new Gauge({
  name: 'docqa_outbox_pending_jobs',
  help: 'Jobs saved in the outbox but not yet sent to RabbitMQ. Normally 0; it grows while RabbitMQ is down.',
  registers: [registry],
  async collect() {
    const state = await readOutbox();
    // NaN means "unknown": better than a 0 that looks healthy.
    this.set(state ? state.pending : NaN);
  },
});

new Gauge({
  name: 'docqa_outbox_oldest_pending_seconds',
  help: 'Age of the oldest job still waiting in the outbox (0 when none is waiting).',
  registers: [registry],
  async collect() {
    const state = await readOutbox();
    this.set(state ? state.oldestSeconds : NaN);
  },
});

// ---- The /metrics endpoint ----

/**
 * A tiny app that only serves /metrics. It runs on its own port
 * (API_METRICS_PORT), so the numbers stay inside the private network even
 * if the main port is open to the internet.
 */
export function createMetricsApp() {
  const app = express();
  app.disable('x-powered-by');
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });
  return app;
}

/** Seconds since a performance.now() reading. */
export const secondsSince = (start: number) => (performance.now() - start) / 1000;
