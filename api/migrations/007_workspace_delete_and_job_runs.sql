-- Phase 4, part 2: deleting a workspace, and cleanup jobs.

-- Soft delete: deleting a workspace only sets this time. The workspace
-- disappears for every member at once; the cleanup job removes its files
-- and rows later, in small batches.
ALTER TABLE workspaces ADD COLUMN deleted_at timestamptz;

-- The "one name per creator" rule (migration 004) should only count
-- workspaces that still exist. Otherwise, after deleting "Account team"
-- you could never create a new "Account team".
DROP INDEX workspaces_created_by_name_key;
CREATE UNIQUE INDEX workspaces_created_by_name_key
  ON workspaces (created_by, lower(name))
  WHERE deleted_at IS NULL;

-- The cleanup job looks for deleted workspaces and deleted documents.
-- Partial indexes hold only those few rows, so the lookups stay fast.
CREATE INDEX workspaces_deleted_idx ON workspaces (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX documents_deleted_idx ON documents (deleted_at) WHERE deleted_at IS NOT NULL;

-- ...and for documents stuck in one state for too long.
CREATE INDEX documents_unfinished_idx
  ON documents (status, updated_at)
  WHERE deleted_at IS NULL AND status IN ('uploading', 'queued', 'processing');

-- One row per cleanup job run: what it did, or why it failed.
-- Look at it with: SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 20;
CREATE TABLE job_runs (
  id          bigserial PRIMARY KEY,
  job         text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  -- Counts, for example {"purged": 3, "failed": 0}
  result      jsonb,
  error       text
);

CREATE INDEX job_runs_job_started_idx ON job_runs (job, started_at DESC);
