import { randomUUID } from 'node:crypto';
import { config } from '../config/env.js';
import { pool } from '../db/pool.js';
import { AppError, conflict, forbidden, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { hasAtLeast, type Role } from '../lib/roles.js';
import { publishIngestJob } from '../queue/ingestQueue.js';
import { createUploadUrl, deleteObject, getObjectSize } from '../storage/s3.js';
import { mimeTypeFor } from './documents.schemas.js';

export type DocumentStatus = 'uploading' | 'queued' | 'processing' | 'ready' | 'failed' | 'deleting';

export interface Document {
  id: string;
  workspaceId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  errorMessage: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  uploadedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface DocumentRow {
  id: string;
  workspace_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: string; // Postgres bigint arrives as a string in Node
  status: DocumentStatus;
  error_message: string | null;
  page_count: number | null;
  chunk_count: number | null;
  uploaded_by: string | null;
  storage_key: string;
  created_at: Date;
  updated_at: Date;
}

interface Actor {
  userId: string;
  role: Role;
}

const toDocument = (row: DocumentRow): Document => ({
  id: row.id,
  workspaceId: row.workspace_id,
  fileName: row.file_name,
  mimeType: row.mime_type,
  sizeBytes: Number(row.size_bytes),
  status: row.status,
  errorMessage: row.error_message,
  pageCount: row.page_count,
  chunkCount: row.chunk_count,
  uploadedBy: row.uploaded_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const COLUMNS = `id, workspace_id, file_name, mime_type, size_bytes, status, error_message,
  page_count, chunk_count, uploaded_by, storage_key, created_at, updated_at`;

/** The S3 key is built from IDs only, never from the user's file name. */
const storageKeyFor = (workspaceId: string, documentId: string) =>
  `workspaces/${workspaceId}/documents/${documentId}/original`;

/** Step 1 of an upload: create the row and hand back a pre-signed upload URL. */
export async function createDocument(
  workspaceId: string,
  userId: string,
  input: { fileName: string; sizeBytes: number },
) {
  const id = randomUUID();
  const mimeType = mimeTypeFor(input.fileName);
  const storageKey = storageKeyFor(workspaceId, id);

  const { rows } = await pool.query<DocumentRow>(
    `INSERT INTO documents (id, workspace_id, uploaded_by, file_name, mime_type, size_bytes, storage_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLUMNS}`,
    [id, workspaceId, userId, input.fileName, mimeType, input.sizeBytes, storageKey],
  );

  const url = await createUploadUrl(storageKey, mimeType);
  return {
    document: toDocument(rows[0]!),
    upload: {
      method: 'PUT' as const,
      url,
      // The signature covers Content-Type, so the upload must send exactly this.
      headers: { 'Content-Type': mimeType },
      expiresIn: config.storage.uploadUrlTtlSeconds,
    },
  };
}

/**
 * Step 2 of an upload: the client says "done". We check the file really is
 * in S3, then queue it for the worker.
 *
 * Safe to call more than once:
 * - uploading -> checks S3, sets queued, sends the job
 * - queued    -> sends the job again (covers a send that failed last time;
 *                the worker handles duplicate jobs safely)
 * - later states -> nothing to do, returns the document as it is
 */
export async function completeUpload(workspaceId: string, actor: Actor, documentId: string): Promise<Document> {
  const doc = await findDocumentRow(workspaceId, documentId);
  requireCanModify(actor, doc);

  if (doc.status === 'failed') {
    throw conflict(`Processing this document failed: ${doc.error_message ?? 'unknown error'}. Delete it and upload again.`);
  }
  if (doc.status !== 'uploading' && doc.status !== 'queued') {
    return toDocument(doc);
  }

  let current = doc;
  if (doc.status === 'uploading') {
    // Trust S3, not the client: check the file exists and how big it really is.
    const actualSize = await getObjectSize(doc.storage_key);
    if (actualSize === null) {
      throw new AppError(409, 'UPLOAD_MISSING', "The file hasn't been uploaded yet. Upload it, then try again.");
    }
    if (actualSize === 0 || actualSize > config.storage.maxUploadBytes) {
      await deleteObject(doc.storage_key);
      const reason = actualSize === 0 ? 'The file is empty.' : 'The file is larger than the upload limit.';
      await pool.query(`UPDATE documents SET status = 'failed', error_message = $2 WHERE id = $1`, [doc.id, reason]);
      throw new AppError(400, 'INVALID_UPLOAD', reason);
    }

    // "AND status = 'uploading'" makes this safe if two requests arrive at
    // once: only one of them changes the row.
    const { rows } = await pool.query<DocumentRow>(
      `UPDATE documents SET status = 'queued', size_bytes = $2
       WHERE id = $1 AND status = 'uploading'
       RETURNING ${COLUMNS}`,
      [doc.id, actualSize],
    );
    current = rows[0] ?? (await findDocumentRow(workspaceId, documentId));
    if (current.status !== 'queued') return toDocument(current);
  }

  try {
    await publishIngestJob({
      version: 1,
      documentId: current.id,
      workspaceId: current.workspace_id,
      storageKey: current.storage_key,
    });
  } catch (err) {
    // The row stays "queued", so calling /complete again will retry the send.
    logger.error({ err, documentId: current.id }, 'Could not publish ingest job');
    throw new AppError(503, 'QUEUE_UNAVAILABLE', 'Could not start processing right now. Please try again.');
  }
  return toDocument(current);
}

export async function listDocuments(workspaceId: string): Promise<Document[]> {
  const { rows } = await pool.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents
     WHERE workspace_id = $1 AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 200`,
    [workspaceId],
  );
  return rows.map(toDocument);
}

export async function getDocument(workspaceId: string, documentId: string): Promise<Document> {
  return toDocument(await findDocumentRow(workspaceId, documentId));
}

/**
 * Hides the document at once, then removes the file and the rows.
 * If removing the file fails, the row stays as "deleting" (still hidden), so
 * a cleanup job can finish it later. Chunks go with the row (ON DELETE CASCADE).
 */
export async function deleteDocument(workspaceId: string, actor: Actor, documentId: string): Promise<void> {
  const doc = await findDocumentRow(workspaceId, documentId);
  requireCanModify(actor, doc);

  await pool.query(`UPDATE documents SET status = 'deleting', deleted_at = now() WHERE id = $1`, [doc.id]);

  try {
    await deleteObject(doc.storage_key);
    await pool.query('DELETE FROM documents WHERE id = $1', [doc.id]);
  } catch (err) {
    logger.error({ err, documentId: doc.id }, 'Document hidden, but cleanup failed; left for the cleanup job');
  }
}

async function findDocumentRow(workspaceId: string, documentId: string): Promise<DocumentRow> {
  const { rows } = await pool.query<DocumentRow>(
    `SELECT ${COLUMNS} FROM documents
     WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
    [documentId, workspaceId],
  );
  if (!rows[0]) throw notFound('Document not found.');
  return rows[0];
}

/** The uploader can change their own document; admins and owners can change any. */
function requireCanModify(actor: Actor, doc: DocumentRow): void {
  if (doc.uploaded_by !== actor.userId && !hasAtLeast(actor.role, 'admin')) {
    throw forbidden('Only the uploader, an admin or the owner can do this.');
  }
}
