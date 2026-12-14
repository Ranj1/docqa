-- Phase 4, part 3: the transactional outbox.
--
-- The problem ("dual write"): saving a document as "queued" (Postgres) and
-- sending its job (RabbitMQ) are two separate writes. A crash, or RabbitMQ
-- being down, between them leaves a "queued" document that no worker will
-- ever see.
--
-- The fix: write the job into this table in the SAME transaction as the
-- status change. Both are saved, or neither is. A relay then reads unsent
-- rows, sends them to RabbitMQ, and marks them sent. If sending fails, the
-- row simply waits for the next try.
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  -- Which queue the message is for (only 'ingest' today).
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Not before this time: pushed later after each failed try (backoff).
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  -- NULL until RabbitMQ has confirmed it stored the message.
  published_at timestamptz
);

-- The relay's only question: "which rows are unsent and due?"
-- The partial index holds just those rows, so it stays tiny.
CREATE INDEX outbox_unsent_idx ON outbox (available_at, id) WHERE published_at IS NULL;

-- For the cleanup job that removes old sent rows.
CREATE INDEX outbox_sent_idx ON outbox (published_at) WHERE published_at IS NOT NULL;
