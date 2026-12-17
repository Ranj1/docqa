import { createApp } from './app.js';
import { config } from './config/env.js';
import { pool } from './db/pool.js';
import { startCleanupLoop } from './jobs/runner.js';
import { logger } from './lib/logger.js';
import { createMetricsApp } from './lib/metrics.js';
import { closeRedis, readyRedis } from './lib/redis.js';
import { closeQueue } from './queue/ingestQueue.js';
import { startOutboxRelay } from './queue/outbox.js';
import { ensureBucket } from './storage/s3.js';

// Locally (and in the local Docker stack), create the S3 bucket if it's
// missing. In production the bucket is created once by infrastructure tools.
// It runs in the background with a few tries, because in Docker the API can
// start a few seconds before the file store is ready.
if (config.storage.createBucket) {
  void prepareBucket();
}

async function prepareBucket(tries = 10, waitMs = 3_000) {
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureBucket();
      return;
    } catch (err) {
      if (attempt >= tries) {
        logger.warn({ err }, `Could not reach S3 at ${config.storage.endpoint}. Is SeaweedFS running? Uploads will fail.`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

// Connect to Redis early so the first requests don't wait. Rate limits
// fail open, so the API still starts without Redis (with a warning).
readyRedis(2_000).catch(() =>
  logger.warn(`Could not reach Redis at ${config.redis.url}. Rate limits are off until it is back.`),
);

const app = createApp();

// Express 5 calls this with an error if the port can't be used (for
// example, another copy of the API already runs on it).
const server = app.listen(config.port, (err?: Error) => {
  if (err) {
    logger.fatal({ err }, `Could not start the API on port ${config.port}`);
    process.exit(1);
  }
  logger.info(`API listening on http://localhost:${config.port}`);
});

// /metrics for Prometheus, on its own port. If that port is taken, the API
// still runs: the numbers are useful, but not worth refusing requests over.
const metricsServer = config.metricsPort
  ? createMetricsApp().listen(config.metricsPort, (err?: Error) => {
      if (err) logger.error({ err }, `Metrics are off: could not use port ${config.metricsPort}`);
      else logger.info(`Metrics on http://localhost:${config.metricsPort}/metrics`);
    })
  : undefined;

// Cleanup jobs (stuck uploads, deleted documents and workspaces, orphan
// files). Safe with many API servers: a Postgres lock lets one run at a time.
const stopJobs = config.jobs.enabled ? startCleanupLoop(config.jobs.intervalMs) : async () => {};

// Sends jobs waiting in the outbox to RabbitMQ (normally they're sent at
// once; this catches the ones that couldn't be, for example RabbitMQ was down).
const stopRelay = startOutboxRelay(config.outbox.pollMs);

/**
 * Graceful shutdown: when Docker or Kubernetes stops the app, it sends
 * SIGTERM. We stop taking new requests, let running ones finish, close the
 * database pool and the queue connection, then exit. Without this, users
 * would see cut-off requests on every deploy.
 */
let shuttingDown = false;

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down`);

  // If something hangs, give up after 10 seconds.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown took too long, forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  metricsServer?.close();
  server.close(async (err) => {
    if (err) logger.error({ err }, 'Error while closing the HTTP server');
    await Promise.all([stopJobs(), stopRelay()]); // let running rounds finish first
    await Promise.allSettled([pool.end(), closeQueue(), closeRedis()]);
    logger.info('Shutdown complete');
    process.exit(err ? 1 : 0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
