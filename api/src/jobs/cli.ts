/**
 * Run the cleanup jobs from the command line.
 *
 *   npm run jobs -- --once   one round, print what it did, exit
 *   npm run jobs             a round every JOBS_INTERVAL_SECONDS, until Ctrl+C
 *
 * By default the API already runs these jobs itself (JOBS_ENABLED=true).
 * In production you can turn that off on the API servers and run this
 * instead, as its own small process.
 */
import { config } from '../config/env.js';
import { pool } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { closeQueue } from '../queue/ingestQueue.js';
import { runCleanupRound, startCleanupLoop } from './runner.js';

async function main() {
  if (process.argv.includes('--once')) {
    const round = await runCleanupRound();
    console.log(
      round.ran ? JSON.stringify(round.results, null, 2) : 'Another process is running the cleanup jobs right now.',
    );
    return;
  }

  const stop = startCleanupLoop(config.jobs.intervalMs);
  logger.info(`Cleanup jobs running every ${config.jobs.intervalMs / 1000} seconds. Press Ctrl+C to stop.`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await stop();
}

main()
  .catch((err) => {
    logger.error({ err }, 'Cleanup jobs stopped with an error');
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([pool.end(), closeQueue()]);
  });
