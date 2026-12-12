-- pgvector: stores embeddings and finds the closest ones (used from Phase 2).
CREATE EXTENSION IF NOT EXISTS vector;

-- Keeps updated_at correct on every UPDATE, so app code can't forget it.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
