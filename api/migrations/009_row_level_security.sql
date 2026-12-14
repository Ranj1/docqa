-- Row-Level Security (RLS): the database itself keeps each workspace's rows apart.
--
-- Every query in the API already says "WHERE workspace_id = $1". RLS is the
-- safety net for the day someone forgets that line: Postgres adds the check
-- to every query on these tables, so a missing WHERE returns nothing from
-- other workspaces instead of leaking them.
--
-- How it works:
-- 1. A role called docqa_app, with no password (NOLOGIN). Nobody logs in as
--    it. The API switches to it for each request's transaction.
-- 2. Each transaction also sets app.workspace_id. The policies below only
--    let a row through when its workspace_id matches that setting.
-- 3. The table owner (the user that runs migrations, the worker and the
--    cleanup jobs) skips RLS. Those are system processes that work across
--    workspaces on purpose.
--
-- New tables don't get these grants by themselves: a new table that the API
-- reads during requests needs its own GRANT (and a policy, if it holds
-- workspace data) in a later migration.

-- Roles belong to the whole Postgres server, not one database. The dev and
-- test databases both run this file, so create the role only if it's missing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'docqa_app') THEN
    CREATE ROLE docqa_app NOLOGIN;
  END IF;
END
$$;

-- The user the API logs in as must be allowed to switch to docqa_app.
-- (A superuser can switch anyway; a normal owner user needs this.)
GRANT docqa_app TO CURRENT_USER;

-- Only what the API needs during requests, nothing more.
GRANT USAGE ON SCHEMA public TO docqa_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON documents     TO docqa_app;
GRANT SELECT                         ON document_chunks TO docqa_app; -- only the worker writes chunks
GRANT SELECT, INSERT, UPDATE, DELETE ON conversations TO docqa_app;
GRANT SELECT, INSERT                 ON messages      TO docqa_app; -- removed with their conversation
-- Queuing a document saves its job in the outbox in the same transaction.
-- "RETURNING id" needs SELECT on that one column; the payloads stay hidden.
GRANT INSERT ON outbox TO docqa_app;
GRANT SELECT (id) ON outbox TO docqa_app;
GRANT USAGE ON SEQUENCE outbox_id_seq TO docqa_app;

-- The workspace this transaction works on, or NULL when none is set.
-- After a SET LOCAL ends, current_setting() returns '' (not NULL) on that
-- connection, so '' is turned into NULL too. NULL matches no row: if the
-- API forgets to set it, queries see nothing ("fail closed").
CREATE FUNCTION current_workspace_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid $$;

ALTER TABLE documents       ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations   ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages        ENABLE ROW LEVEL SECURITY;

-- USING      decides which existing rows a query can see, change or delete.
-- WITH CHECK decides which rows an INSERT or UPDATE may write, so a row
--            can't be written into, or moved to, another workspace.
CREATE POLICY workspace_isolation ON documents TO docqa_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());

CREATE POLICY workspace_isolation ON document_chunks TO docqa_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());

CREATE POLICY workspace_isolation ON conversations TO docqa_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());

CREATE POLICY workspace_isolation ON messages TO docqa_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
