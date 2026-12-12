import { createApp } from './app.js';
import { config } from './config/env.js';
import { pool } from './db/pool.js';
import { logger } from './lib/logger.js';

const app = createApp();

const server = app.listen(config.port, () => {
  logger.info(`API listening on http://localhost:${config.port}`);
});

/**
 * Graceful shutdown: when Docker or Kubernetes stops the app, it sends
 * SIGTERM. We stop taking new requests, let running ones finish, close the
 * database pool, then exit. Without this, users would see cut-off requests
 * on every deploy.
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

  server.close(async (err) => {
    if (err) logger.error({ err }, 'Error while closing the HTTP server');
    await pool.end();
    logger.info('Shutdown complete');
    process.exit(err ? 1 : 0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
