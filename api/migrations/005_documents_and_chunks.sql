-- One row per uploaded file.
CREATE TABLE documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  -- If the uploader's account is deleted, the team keeps the document.
  uploaded_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  file_name       text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  mime_type       text NOT NULL,
  size_bytes      bigint NOT NULL CHECK (size_bytes > 0),
  -- Where the file lives in S3. Built from IDs only, never from the user's
  -- file name, so a name like "../../x" can't point somewhere else.
  storage_key     text NOT NULL UNIQUE,
  status          text NOT NULL DEFAULT 'uploading'
                  CHECK (status IN ('uploading', 'queued', 'processing', 'ready', 'failed', 'deleting')),
  error_message   text,
  -- Filled in by the worker after it reads the file.
  checksum_sha256 text,
  page_count      integer,
  chunk_count     integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);

CREATE TRIGGER documents_set_updated_at
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- "List this workspace's documents, newest first", skipping deleted ones.
-- A partial index (WHERE ...) only holds the rows that query can return.
CREATE INDEX documents_workspace_created_idx
  ON documents (workspace_id, created_at DESC)
  WHERE deleted_at IS NULL;

-- One row per piece of text, with its embedding.
CREATE TABLE document_chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Copied from the document, so search can filter by workspace without a join.
  workspace_id    uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  document_id     uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  chunk_index     integer NOT NULL,
  content         text NOT NULL,
  -- Pages this chunk came from (PDF only; NULL for TXT and DOCX).
  page_start      integer,
  page_end        integer,
  token_count     integer NOT NULL,
  -- 768 numbers. Changing the size later needs a new migration and re-embedding.
  embedding       vector(768) NOT NULL,
  -- Which model made this vector. Vectors from different models can't be compared.
  embedding_model text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX document_chunks_workspace_idx ON document_chunks (workspace_id);

-- HNSW: a graph index for fast "closest vectors" search.
-- vector_cosine_ops matches the <=> (cosine distance) operator we search with.
CREATE INDEX document_chunks_embedding_idx
  ON document_chunks USING hnsw (embedding vector_cosine_ops);

-- One row per processing attempt, for debugging and metrics.
CREATE TABLE ingestion_jobs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  attempt     integer NOT NULL,
  status      text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX ingestion_jobs_document_idx ON ingestion_jobs (document_id);
