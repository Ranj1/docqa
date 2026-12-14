import { pool, type Queryable } from '../db/pool.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { publishIngestJob, type IngestJob } from './ingestQueue.js';

/**
 * The transactional outbox: how a job reaches RabbitMQ without ever being lost.
 *
 * 1. enqueueIngestJob() saves the job as a row, using the SAME transaction
 *    as the change it belongs to (for example: document -> "queued").
 * 2. relayOutbox() sends unsent rows to RabbitMQ and marks them sent.
 *
 * Delivery is "at least once": if the API crashes after RabbitMQ stored a
 * message but before the row was marked sent, the message is sent again
 * later. The worker's save is idempotent, so a duplicate does no harm.
 */

/** Saves a job in the outbox. Pass the client of the transaction it belongs to. */
export async function enqueueIngestJob(client: Queryable, job: IngestJob): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO outbox (topic, payload) VALUES ('ingest', $1) RETURNING id`,
    [job],
  );
  return rows[0]!.id;
}

interface OutboxRow {
  id: string;
  payload: IngestJob;
  attempts: number;
}

/**
 * Sends due, unsent rows (oldest first) and marks them sent.
 *
 * FOR UPDATE SKIP LOCKED: each API server locks the rows it is sending, and
 * the others skip those rows instead of waiting. So several servers can run
 * the relay at once without sending the same row twice.
 *
 * On a failed send, the row waits longer each time (1, 2, 4 ... up to 60
 * seconds), and the batch stops: RabbitMQ is probably down, so there is no
 * point trying the other rows right now.
 */
export async function relayOutbox(options: { limit?: number; onlyId?: string } = {}): Promise<{ sent: number; failed: number }> {
  const limit = options.limit ?? 100;
  const client = await pool.connect();
  const result = { sent: 0, failed: 0 };
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, payload, attempts FROM outbox
       WHERE published_at IS NULL AND available_at <= now()
         AND ($2::bigint IS NULL OR id = $2)
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit, options.onlyId ?? null],
    );

    for (const row of rows) {
      try {
        await publishIngestJob(row.payload, { outboxId: row.id });
        await client.query(
          'UPDATE outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1',
          [row.id],
        );
        result.sent++;
      } catch (err) {
        const reason = describeError(err);
        const waitSeconds = Math.min(2 ** row.attempts, 60);
        await client.query(
          `UPDATE outbox SET attempts = attempts + 1, last_error = $2,
                  available_at = now() + make_interval(secs => $3)
           WHERE id = $1`,
          [row.id, reason, waitSeconds],
        );
        result.failed++;
        logger.warn({ err: reason, outboxId: row.id }, `Could not send a job; next try in ${waitSeconds}s`);
        break;
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return result;
}

/**
 * Runs the relay every `intervalMs` until stopped. If a run filled a whole
 * batch, it goes again at once to empty the backlog.
 */
export function startOutboxRelay(intervalMs: number, batchSize = 100): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const tick = () => {
    running = relayOutbox({ limit: batchSize })
      .then((r) => r.sent === batchSize)
      .catch((err) => {
        logger.error({ err }, 'Outbox relay failed');
        return false;
      })
      .then((more) => {
        if (!stopped) timer = setTimeout(tick, more ? 0 : intervalMs);
      });
  };
  timer = setTimeout(tick, 0);

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
