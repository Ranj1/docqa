import { config } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import { COLUMNS, queueForProcessing, type DocumentRow } from '../documents/documents.service.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { enqueueIngestJob } from '../queue/outbox.js';
import { deleteObject, listObjects } from '../storage/s3.js';

/**
 * The cleanup jobs. Each one:
 * - works in small batches (at most `batchSize` rows per run), so one run
 *   never holds big locks or takes long;
 * - is safe to run again and again: running it twice does no harm, and a run
 *   that stops half way is simply finished by the next run;
 * - returns counts, which the runner saves in the job_runs table.
 *
 * The time limits come from config.jobs; tests pass their own.
 */
export interface CleanupSettings {
  stuckUploadMs: number;
  stuckProcessingMs: number;
  maxProcessingAttempts: number;
  purgeAfterMs: number;
  orphanFileMs: number;
  /** Sent outbox rows are kept this long (useful when debugging), then removed. */
  outboxKeepMs: number;
  batchSize: number;
}

export type JobResult = Record<string, number>;

/**
 * 1. Uploads that never finished.
 *
 * The browser uploads the file, then calls /complete. If the tab was closed
 * in between, or the upload failed, the row stays "uploading" for ever.
 * After the upload link has expired:
 * - file in storage   -> finish the upload for the user (queue it);
 * - no file in storage -> mark the document failed, with a clear message.
 */
export async function finishStuckUploads(s: CleanupSettings): Promise<JobResult> {
  const { rows } = await pool.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents
     WHERE status = 'uploading' AND deleted_at IS NULL
       AND updated_at < now() - make_interval(secs => $1)
     ORDER BY updated_at
     LIMIT $2`,
    [s.stuckUploadMs / 1000, s.batchSize],
  );

  const result = { queued: 0, failed: 0, retryLater: 0 };
  for (const doc of rows) {
    try {
      await queueForProcessing(doc);
      result.queued++;
    } catch (err) {
      if (err instanceof AppError && err.code === 'UPLOAD_MISSING') {
        await pool.query(
          `UPDATE documents SET status = 'failed', error_message = $2
           WHERE id = $1 AND status = 'uploading'`,
          [doc.id, "The upload didn't finish. Please upload the file again."],
        );
        result.failed++;
      } else if (err instanceof AppError && err.code === 'INVALID_UPLOAD') {
        result.failed++; // queueForProcessing already marked it failed
      } else {
        result.retryLater++; // for example S3 is down: try next run
        logger.warn({ err, documentId: doc.id }, 'Could not finish a stuck upload; will retry');
      }
    }
  }
  return result;
}

/**
 * 2. Documents waiting or processing for too long.
 *
 * With the outbox, a job can't be lost on the way to RabbitMQ. But a worker
 * can still die in a way that never hands the job back, or a message can be
 * removed by hand. We save the job again (through the outbox); the worker's
 * save is idempotent, so a duplicate does no harm. Documents whose job is
 * still waiting in the outbox (RabbitMQ is down) are skipped: they're not
 * stuck, just waiting. After `maxProcessingAttempts` tries we stop and mark
 * the document failed, so a file that always crashes the worker can't loop.
 */
export async function retryStuckProcessing(s: CleanupSettings): Promise<JobResult> {
  const { rows } = await pool.query<DocumentRow & { attempts: number }>(
    `SELECT ${COLUMNS},
            (SELECT count(*)::int FROM ingestion_jobs j WHERE j.document_id = documents.id) AS attempts
     FROM documents
     WHERE status IN ('queued', 'processing') AND deleted_at IS NULL
       AND updated_at < now() - make_interval(secs => $1)
       AND NOT EXISTS (
         SELECT 1 FROM outbox o
         WHERE o.published_at IS NULL AND o.payload->>'documentId' = documents.id::text)
     ORDER BY updated_at
     LIMIT $2`,
    [s.stuckProcessingMs / 1000, s.batchSize],
  );

  const result = { requeued: 0, failed: 0 };
  for (const doc of rows) {
    if (doc.attempts >= s.maxProcessingAttempts) {
      await pool.query(
        `UPDATE documents SET status = 'failed', error_message = $2
         WHERE id = $1 AND status = $3`,
        [doc.id, 'Processing kept stopping before it finished. Please upload the file again.', doc.status],
      );
      result.failed++;
      continue;
    }
    await withTransaction(async (client) => {
      await enqueueIngestJob(client, {
        version: 1,
        documentId: doc.id,
        workspaceId: doc.workspace_id,
        storageKey: doc.storage_key,
      });
      // Touch updated_at (the trigger sets it), so we wait a full period
      // again before the next retry.
      await client.query('UPDATE documents SET status = status WHERE id = $1', [doc.id]);
    });
    result.requeued++;
  }
  return result;
}

/**
 * 3. Deleted documents: remove the file, then the row.
 *
 * Deleting a document hides it at once (deleted_at). Removing the file can
 * fail (storage down), and deleting a workspace marks all its documents at
 * once. This job finishes both. The file goes FIRST: if that fails, the row
 * is still there and the next run tries again, so no file is ever forgotten.
 * Chunks and job rows go with the document row (ON DELETE CASCADE).
 */
export async function purgeDeletedDocuments(s: CleanupSettings): Promise<JobResult> {
  const { rows } = await pool.query<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM documents
     WHERE deleted_at IS NOT NULL AND deleted_at < now() - make_interval(secs => $1)
     ORDER BY deleted_at
     LIMIT $2`,
    [s.purgeAfterMs / 1000, s.batchSize],
  );

  const result = { purged: 0, retryLater: 0 };
  for (const doc of rows) {
    try {
      await deleteObject(doc.storage_key);
      await pool.query('DELETE FROM documents WHERE id = $1', [doc.id]);
      result.purged++;
    } catch (err) {
      result.retryLater++;
      logger.warn({ err, documentId: doc.id }, 'Could not purge a deleted document; will retry');
    }
  }
  return result;
}

/**
 * 4. Deleted workspaces: once all their documents are gone (job 3), remove
 * the workspace row. Members, conversations and messages go with it
 * (ON DELETE CASCADE).
 */
export async function purgeDeletedWorkspaces(s: CleanupSettings): Promise<JobResult> {
  const { rowCount } = await pool.query(
    `DELETE FROM workspaces WHERE id IN (
       SELECT w.id FROM workspaces w
       WHERE w.deleted_at IS NOT NULL AND w.deleted_at < now() - make_interval(secs => $1)
         AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.workspace_id = w.id)
       ORDER BY w.deleted_at
       LIMIT $2)`,
    [s.purgeAfterMs / 1000, s.batchSize],
  );
  return { purged: rowCount ?? 0 };
}

/**
 * 5. Files in storage that no document row knows about ("orphans").
 *
 * They appear when a row is removed but its file isn't, for example an
 * upload sent after its document was deleted. We only remove files older
 * than `orphanFileMs`, so an upload that is happening right now is never
 * touched. At most `batchSize * 10` files are removed per run.
 *
 * At real scale, listing the whole bucket every run is too slow; S3
 * lifecycle rules or S3 Inventory reports do this job instead.
 */
export async function removeOrphanFiles(s: CleanupSettings): Promise<JobResult> {
  const cutoff = Date.now() - s.orphanFileMs;
  const maxDeletes = s.batchSize * 10;
  const result = { checked: 0, removed: 0 };
  let token: string | undefined;

  do {
    const page = await listObjects('workspaces/', token);
    token = page.nextToken;
    const old = page.objects.filter((o) => o.lastModified.getTime() < cutoff);
    result.checked += page.objects.length;
    if (old.length === 0) continue;

    const { rows } = await pool.query<{ storage_key: string }>(
      'SELECT storage_key FROM documents WHERE storage_key = ANY($1)',
      [old.map((o) => o.key)],
    );
    const known = new Set(rows.map((r) => r.storage_key));
    for (const object of old) {
      if (known.has(object.key)) continue;
      await deleteObject(object.key);
      result.removed++;
      if (result.removed >= maxDeletes) return result;
    }
  } while (token);

  return result;
}

/**
 * 6. Old outbox rows. Sent rows are kept for a while for debugging
 * ("was this job really sent, and when?"), then removed in batches.
 */
export async function pruneOutbox(s: CleanupSettings): Promise<JobResult> {
  const { rowCount } = await pool.query(
    `DELETE FROM outbox WHERE id IN (
       SELECT id FROM outbox
       WHERE published_at IS NOT NULL AND published_at < now() - make_interval(secs => $1)
       ORDER BY published_at
       LIMIT $2)`,
    [s.outboxKeepMs / 1000, s.batchSize * 20],
  );
  return { removed: rowCount ?? 0 };
}

export function settingsFromConfig(): CleanupSettings {
  const j = config.jobs;
  return {
    stuckUploadMs: j.stuckUploadMs,
    stuckProcessingMs: j.stuckProcessingMs,
    maxProcessingAttempts: j.maxProcessingAttempts,
    purgeAfterMs: j.purgeAfterMs,
    orphanFileMs: j.orphanFileMs,
    outboxKeepMs: 7 * 24 * 60 * 60_000,
    batchSize: j.batchSize,
  };
}

/** In this order: deleted documents first, so their workspaces can go in the same run. */
export const CLEANUP_JOBS = [
  ['finish-stuck-uploads', finishStuckUploads],
  ['retry-stuck-processing', retryStuckProcessing],
  ['purge-deleted-documents', purgeDeletedDocuments],
  ['purge-deleted-workspaces', purgeDeletedWorkspaces],
  ['remove-orphan-files', removeOrphanFiles],
  ['prune-outbox', pruneOutbox],
] as const;
