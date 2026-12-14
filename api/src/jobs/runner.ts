import { pool } from '../db/pool.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { CLEANUP_JOBS, settingsFromConfig, type CleanupSettings, type JobResult } from './cleanup.js';

/**
 * Runs all cleanup jobs once, but only if no other process is running them.
 *
 * Several API servers may run this loop at the same time. A Postgres
 * "advisory lock" picks one of them for each round: pg_try_advisory_lock
 * returns true for the first caller and false for everyone else, without
 * waiting. The lock belongs to the database connection, so if the process
 * crashes, the connection closes and the lock is freed automatically. No
 * extra tool (like ZooKeeper) is needed to choose a leader.
 */
const JOBS_LOCK_ID = 727_002; // migrations use 727_001

export type RoundResult = { ran: false } | { ran: true; results: Record<string, JobResult | { error: string }> };

export async function runCleanupRound(settings: CleanupSettings = settingsFromConfig()): Promise<RoundResult> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [JOBS_LOCK_ID]);
    if (!rows[0]?.locked) return { ran: false };

    try {
      const results: Record<string, JobResult | { error: string }> = {};
      for (const [name, job] of CLEANUP_JOBS) {
        results[name] = await recordRun(name, () => job(settings));
      }
      return { ran: true, results };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [JOBS_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

/** Runs one job and saves what happened in job_runs. One failing job doesn't stop the others. */
async function recordRun(name: string, job: () => Promise<JobResult>): Promise<JobResult | { error: string }> {
  const { rows } = await pool.query<{ id: string }>('INSERT INTO job_runs (job) VALUES ($1) RETURNING id', [name]);
  const runId = rows[0]!.id;
  try {
    const result = await job();
    await pool.query('UPDATE job_runs SET finished_at = now(), result = $2 WHERE id = $1', [runId, result]);
    if (Object.values(result).some((n) => n > 0)) logger.info({ job: name, ...result }, 'Cleanup job did work');
    return result;
  } catch (err) {
    const message = describeError(err);
    await pool.query('UPDATE job_runs SET finished_at = now(), error = $2 WHERE id = $1', [runId, message]);
    logger.error({ err, job: name }, 'Cleanup job failed');
    return { error: message };
  }
}

/**
 * Runs a round now and then every `intervalMs`, until the returned stop
 * function is called. A new round never starts while one is still running.
 */
export function startCleanupLoop(intervalMs: number): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const tick = () => {
    running = runCleanupRound()
      .catch((err) => logger.error({ err }, 'Cleanup round failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  // Wait a little after start-up, so the API is serving requests first.
  timer = setTimeout(tick, Math.min(intervalMs, 5_000));

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
