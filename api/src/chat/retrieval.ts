import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';

/** One retrieved chunk, numbered the way the model sees it: [1], [2], ... */
export interface Source {
  n: number;
  chunkId: string;
  documentId: string;
  fileName: string;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  /** Cosine distance: 0 = same direction, 1 = unrelated, 2 = opposite. */
  distance: number;
}

interface SourceRow {
  chunk_id: string;
  document_id: string;
  file_name: string;
  page_start: number | null;
  page_end: number | null;
  content: string;
  distance: number;
}

let iterativeScanSupported: Promise<boolean> | undefined;

/** Iterative index scans arrived in pgvector 0.8.0. Checked once, then remembered. */
function supportsIterativeScan(): Promise<boolean> {
  iterativeScanSupported ??= pool
    .query<{ version: string }>(`SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'`)
    .then(({ rows }) => {
      const [major = 0, minor = 0] = (rows[0]?.version ?? '0.0').split('.').map(Number);
      return major > 0 || minor >= 8;
    })
    .catch(() => false);
  return iterativeScanSupported;
}

/**
 * Finds the k chunks closest to the question, in one workspace only.
 *
 * Why the extra settings: the HNSW index first finds the nearest vectors
 * across ALL workspaces (40 by default), and only then does the WHERE
 * clause drop the ones from other workspaces. A small workspace could get
 * back fewer than k chunks, or none. With hnsw.iterative_scan the index
 * keeps searching until enough rows pass the filter. "relaxed_order" is
 * faster but may return rows slightly out of order, so we sort again outside.
 *
 * For a small workspace, Postgres usually skips the vector index: it reads
 * that workspace's rows and sorts them exactly. The index (and this problem)
 * comes in for large workspaces, where sorting every row costs too much.
 */
export async function searchChunks(
  workspaceId: string,
  embedding: number[],
  embeddingModel: string,
  k: number,
): Promise<Source[]> {
  const client = await pool.connect();
  try {
    return await searchChunksOn(client, workspaceId, embedding, embeddingModel, k);
  } finally {
    client.release();
  }
}

/** The search itself, on a connection you provide. Tests use this to force the vector index. */
export async function searchChunksOn(
  client: PoolClient,
  workspaceId: string,
  embedding: number[],
  embeddingModel: string,
  k: number,
): Promise<Source[]> {
  try {
    await client.query('BEGIN');
    if (await supportsIterativeScan()) {
      // SET LOCAL lasts only until the end of this transaction.
      await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
    }
    const { rows } = await client.query<SourceRow>(
      `WITH nearest AS MATERIALIZED (
         SELECT c.id AS chunk_id, c.document_id, d.file_name, c.page_start, c.page_end, c.content,
                c.embedding <=> $2::vector AS distance
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.workspace_id = $1
           -- Vectors from different models can't be compared.
           AND c.embedding_model = $3
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
         ORDER BY c.embedding <=> $2::vector
         LIMIT $4
       )
       SELECT * FROM nearest ORDER BY distance`,
      [workspaceId, `[${embedding.join(',')}]`, embeddingModel, k],
    );
    await client.query('COMMIT');
    return rows.map((row, i) => ({
      n: i + 1,
      chunkId: row.chunk_id,
      documentId: row.document_id,
      fileName: row.file_name,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      content: row.content,
      distance: Number(row.distance),
    }));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}
