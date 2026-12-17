import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import express, { Router } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { authRouter } from './auth/auth.routes.js';
import { config } from './config/env.js';
import { pool } from './db/pool.js';
import { logger } from './lib/logger.js';
import { httpMetrics } from './lib/metrics.js';
import { readyRedis } from './lib/redis.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { workspacesRouter } from './workspaces/workspaces.routes.js';

/** Accepted request IDs: letters, digits, "-", "_" and ".", up to 100. Anything else could fake log lines. */
const REQUEST_ID = /^[\w.-]{1,100}$/;

/**
 * Builds the Express app without starting a server.
 * Tests import this directly; server.ts adds listen() and shutdown.
 */
export function createApp() {
  const app = express();

  // Security headers (and hides "X-Powered-By: Express").
  app.use(helmet());

  // Times every request for /metrics (by route and status code).
  app.use(httpMetrics);

  // One log line per request, tagged with a request ID. nginx makes the ID
  // and logs it too; without nginx (development) the API makes one. It is
  // sent back in the X-Request-Id header, so a user's error report can be
  // matched to the logs, and it travels with the document's job to the worker.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      // Keep log lines short: no headers, so no tokens or cookies either.
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  // Behind a load balancer every request comes from the balancer's address.
  // Trusting exactly N proxy hops makes req.ip the real client address (used
  // by the login rate limit). Trusting more than really exist would let a
  // client fake its IP with its own X-Forwarded-For header.
  app.set('trust proxy', config.trustProxyHops);

  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // Liveness: is the process running? (A load balancer restarts it if not.)
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Readiness: can it do real work? (Checks the database too.)
  app.get('/health/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      // Redis only powers rate limits, which fail open, so the API is still
      // "ready" without it. We report it so monitoring can see the problem.
      const redis = await readyRedis(500)
        .then((r) => r.ping())
        .then(
          () => 'ok',
          () => 'unreachable',
        );
      res.json({ status: 'ready', database: 'ok', redis });
    } catch {
      res.status(503).json({ status: 'not_ready', database: 'unreachable' });
    }
  });

  const api = Router();
  api.use('/auth', authRouter);
  api.use('/workspaces', workspacesRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
