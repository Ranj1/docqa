-- A chat thread. Each conversation belongs to one user in one workspace:
-- other members of the workspace can't read it.
CREATE TABLE conversations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Filled from the first question.
  title        text CHECK (length(title) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER conversations_set_updated_at
  BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- "My conversations in this workspace, most recent first."
CREATE INDEX conversations_user_recent_idx ON conversations (workspace_id, user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  workspace_id    uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL,
  -- complete: a normal answer; stopped: the user left before it finished;
  -- error: the model failed part-way. Only complete messages go back into the prompt.
  status          text NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'stopped', 'error')),
  -- Assistant messages only: the chunks that were sent to the model, and
  -- which of them (by number) the answer actually cited.
  sources         jsonb NOT NULL DEFAULT '[]',
  citations       jsonb NOT NULL DEFAULT '[]',
  model           text,
  input_tokens    integer,
  output_tokens   integer,
  latency_ms      integer,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX messages_conversation_created_idx ON messages (conversation_id, created_at);
