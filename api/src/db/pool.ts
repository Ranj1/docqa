import pg from 'pg';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

// One shared pool of connections for the whole app.
// Opening a new connection per request is slow; a pool reuses them.
export const pool = new pg.Pool({
  connectionString: config.db.url,
  max: config.db.poolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// An idle client can lose its connection (for example, the database restarts).
// Without this handler, that error would crash the process.
pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected error on idle database client');
});

/**
 * Something that can run a query: the pool itself, or one client inside a
 * transaction. Service functions accept either, so they work in both cases.
 */
export type Queryable = Pick<pg.Pool, 'query'> | pg.PoolClient;

/**
 * Runs `work` inside one database transaction.
 * If `work` throws, everything it did is rolled back.
 */
export async function withTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** The role the API uses for workspace data. Row-Level Security applies to it (migration 009). */
export const APP_ROLE = 'docqa_app';

/**
 * Runs `work` in a transaction that can only see ONE workspace's rows.
 *
 * Inside it, Postgres itself hides other workspaces' documents, chunks,
 * conversations and messages, even if a query forgets its WHERE clause.
 * Both settings are "local" (the `true` below): they end with the
 * transaction, so the next request on this connection starts clean.
 *
 * Keep the WHERE workspace_id = ... in queries anyway: it's clearer to read
 * and helps the planner. RLS is the safety net, not the main filter.
 */
export async function withWorkspace<T>(workspaceId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(`SELECT set_config('role', $1, true), set_config('app.workspace_id', $2, true)`, [
      APP_ROLE,
      workspaceId,
    ]);
    return work(client);
  });
}
