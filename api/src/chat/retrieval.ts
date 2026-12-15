import type { PoolClient } from 'pg';
import { config } from '../config/env.js';
import { pool, withWorkspace } from '../db/pool.js';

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
  /**
   * Where each search placed this chunk (1 = best). Missing when that search
   * didn't return it, and in messages saved before hybrid search. Saved with
   * the answer, so "why did this chunk come up?" can be answered later.
   */
  vectorRank?: number;
  keywordRank?: number;
  /** The reranker's score (3 = answers the question ... 0 = unrelated), when reranking is on. */
  rerankScore?: number;
}

/**
 * hybrid: vector search AND keyword search, merged.
 * vector / keyword: one of them alone (for comparing in the eval).
 */
export type SearchMode = 'hybrid' | 'vector' | 'keyword';

export interface SearchQuery {
  /** The question as text, for keyword search. */
  text: string;
  /** The question as a vector, for vector search. */
  embedding: number[];
  /** Vectors from different models can't be compared, so only this model's chunks are searched. */
  embeddingModel: string;
}

export interface SearchOptions {
  mode: SearchMode;
  /** How many chunks each search brings before the two lists are merged. */
  candidates: number;
  /**
   * Keyword matches that score less than this share of the best keyword match
   * are dropped (0 to 1; 0 keeps every match). See keyword_hits below for why.
   */
  keywordMinShare: number;
}

/**
 * Reciprocal rank fusion constant. Each list gives a chunk 1 / (RRF_K + rank),
 * so 1st place = 1/61 and 10th = 1/70. A large K keeps one list's top result
 * from outweighing everything else: a chunk ranked well in BOTH lists wins.
 * 60 is the value from the original RRF paper, and what most systems use.
 */
const RRF_K = 60;

interface SourceRow {
  chunk_id: string;
  document_id: string;
  file_name: string;
  page_start: number | null;
  page_end: number | null;
  content: string;
  distance: number;
  vector_rank: number | null;
  keyword_rank: number | null;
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

const defaultOptions = (): SearchOptions => ({
  mode: config.ai.searchMode,
  candidates: config.ai.searchCandidates,
  keywordMinShare: config.ai.keywordMinShare,
});

/**
 * Finds the k chunks that best answer the question, in one workspace only.
 * Runs inside withWorkspace(), so Row-Level Security also limits it to this
 * workspace's chunks.
 */
export async function searchChunks(
  workspaceId: string,
  query: SearchQuery,
  k: number,
  options: SearchOptions = defaultOptions(),
): Promise<Source[]> {
  return withWorkspace(workspaceId, (client) => searchChunksOn(client, workspaceId, query, k, options));
}

/**
 * The search itself, on a client that is already inside a transaction
 * (SET LOCAL needs one). Tests call this directly to force the vector index.
 *
 * Hybrid search, in one SQL query:
 * 1. Vector search: the `candidates` chunks closest in meaning.
 * 2. Keyword search: the chunks that share the question's words. Each word
 *    weighs as much as it is rare in this workspace (IDF, as in BM25): "4460"
 *    in 1 of 33 chunks weighs about 3.1, "extension" in 14 of 33 about 0.85.
 *    A chunk's score is the sum of the weights of the words it contains, and
 *    weak matches (under `keywordMinShare` of the best score) are dropped.
 * 3. Merge with reciprocal rank fusion (RRF): add up 1 / (60 + rank) from each
 *    list, and keep the best k. RRF uses only the positions, never the raw
 *    scores, because a cosine distance and a ts_rank score can't be compared.
 * In "vector" or "keyword" mode, the other list is simply empty (LIMIT 0).
 *
 * Why hnsw.iterative_scan: the HNSW index first finds the nearest vectors
 * across ALL workspaces (40 by default), and only then does the WHERE clause
 * drop the ones from other workspaces. A small workspace could get back fewer
 * chunks than asked, or none. With iterative_scan the index keeps searching
 * until enough rows pass the filter. "relaxed_order" is faster but may return
 * rows slightly out of order, so the outer query numbers them by distance again.
 * For a small workspace Postgres usually skips the index and sorts that
 * workspace's rows exactly; the index (and this problem) comes in at scale.
 */
export async function searchChunksOn(
  client: PoolClient,
  workspaceId: string,
  query: SearchQuery,
  k: number,
  options: SearchOptions = defaultOptions(),
): Promise<Source[]> {
  if (await supportsIterativeScan()) {
    // SET LOCAL lasts only until the end of this transaction.
    await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
  }
  // Each list must be able to fill k places on its own.
  const candidates = Math.max(options.candidates, k);
  const vectorLimit = options.mode === 'keyword' ? 0 : candidates;
  const keywordLimit = options.mode === 'vector' ? 0 : candidates;

  const { rows } = await client.query<SourceRow>(
    `WITH vector_hits AS (
       SELECT id, row_number() OVER (ORDER BY distance) AS rank
       FROM (
         SELECT c.id, c.embedding <=> $2::vector AS distance
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.workspace_id = $1
           AND c.embedding_model = $3
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
         ORDER BY c.embedding <=> $2::vector
         LIMIT $5
       ) nearest
     ),
     -- The chunks keyword search may look at. NOT MATERIALIZED: Postgres
     -- puts this into each query below, so each one can use its own index.
     searchable AS NOT MATERIALIZED (
       SELECT c.id, c.content_tsv
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.workspace_id = $1
         AND c.embedding_model = $3
         AND d.status = 'ready'
         AND d.deleted_at IS NULL
     ),
     keyword_terms AS (
       -- The question's words, stemmed the same way as the chunks
       -- ("What is extension 4460 for?" -> extens, 4460; stop words are dropped),
       -- each with its IDF: ln(1 + (chunks - chunks with the word + 0.5) / (chunks with the word + 0.5)).
       -- Casting text to tsquery takes the word as it is (no second stemming).
       SELECT term.q, ln(1 + (total.n - matches.n + 0.5) / (matches.n + 0.5)) AS idf
       FROM (
         SELECT DISTINCT quote_literal(word)::tsquery AS q
         FROM unnest(tsvector_to_array(to_tsvector('english', $4))) AS word
       ) term
       CROSS JOIN (SELECT count(*) AS n FROM searchable) total
       CROSS JOIN LATERAL (SELECT count(*) AS n FROM searchable s WHERE s.content_tsv @@ term.q) matches
       WHERE $6 > 0
     ),
     keyword_scores AS (
       SELECT s.id, sum(t.idf) AS score
       FROM searchable s
       JOIN keyword_terms t ON s.content_tsv @@ t.q
       GROUP BY s.id
     ),
     keyword_hits AS (
       -- rank(), not row_number(): chunks with the same score share a place.
       -- For "Who approves it?" every chunk with "approve" ties, and an
       -- arbitrary order among them would only add noise to the merge.
       SELECT id, rank() OVER (ORDER BY score DESC) AS rank
       FROM keyword_scores
       -- Why weak matches are dropped: a chunk that only shares a common word
       -- ("extension") would get a little credit here AND a little from vector
       -- search, and RRF adds them up. Many "a bit relevant in both" chunks
       -- then beat the one chunk that is exactly right in one list.
       WHERE score >= $8 * (SELECT max(score) FROM keyword_scores)
       ORDER BY score DESC, id
       LIMIT $6
     ),
     fused AS (
       SELECT id,
              min(rank) FILTER (WHERE list = 'vector') AS vector_rank,
              min(rank) FILTER (WHERE list = 'keyword') AS keyword_rank,
              sum(1.0 / (${RRF_K} + rank)) AS score
       FROM (
         SELECT id, rank, 'vector' AS list FROM vector_hits
         UNION ALL
         SELECT id, rank, 'keyword' AS list FROM keyword_hits
       ) hits
       GROUP BY id
     )
     SELECT c.id AS chunk_id, c.document_id, d.file_name, c.page_start, c.page_end, c.content,
            c.embedding <=> $2::vector AS distance, f.vector_rank, f.keyword_rank
     FROM fused f
     JOIN document_chunks c ON c.id = f.id
     JOIN documents d ON d.id = c.document_id
     -- On a tie (say, 1st in one list only vs 1st in the other only), the closer meaning wins.
     ORDER BY f.score DESC, distance, c.id
     LIMIT $7`,
    [workspaceId, `[${query.embedding.join(',')}]`, query.embeddingModel, query.text, vectorLimit, keywordLimit, k, options.keywordMinShare],
  );
  return rows.map((row, i) => ({
    n: i + 1,
    chunkId: row.chunk_id,
    documentId: row.document_id,
    fileName: row.file_name,
    pageStart: row.page_start,
    pageEnd: row.page_end,
    content: row.content,
    distance: Number(row.distance),
    ...(row.vector_rank !== null && { vectorRank: Number(row.vector_rank) }),
    ...(row.keyword_rank !== null && { keywordRank: Number(row.keyword_rank) }),
  }));
}
