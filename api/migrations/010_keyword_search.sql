-- Hybrid search: keyword search next to vector search.
--
-- Vector search finds chunks with the same MEANING, but it is weak at exact
-- words: "extension 4460" and "extension 4480" mean almost the same thing to
-- an embedding model. Keyword search finds the exact word "4460".
--
-- content_tsv is the chunk's words in search form. 'english' stems them
-- ("refunds" -> "refund") and drops stop words ("the", "is", "what").
-- It is a GENERATED column: Postgres fills it from content on every insert,
-- so the worker doesn't change, and the existing chunks are filled now.
ALTER TABLE document_chunks
  ADD COLUMN content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;

-- GIN is an "inverted index": for each word, the list of chunks that contain
-- it. It is the index type for full-text search, as HNSW is for vectors.
CREATE INDEX document_chunks_content_tsv_idx ON document_chunks USING gin (content_tsv);
