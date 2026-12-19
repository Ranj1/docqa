# Operations

How the background parts work, and how to check each one. The SQL below runs in psql:

```bash
docker compose exec postgres psql -U docqa
```

[Back to the README](../README.md)

## Cleanup jobs

The API runs six small jobs every minute. A Postgres advisory lock (`pg_try_advisory_lock`) makes sure only one API server runs them at a time, even with many servers. Each job works in batches of 50, so a run is always short, and every job is safe to run again and again.

| Job | What it fixes |
| --- | --- |
| Finish stuck uploads | Still `uploading` after 20 minutes: if the file is in storage, queue it; if not, mark it failed with a clear message |
| Retry stuck processing | `queued` or `processing` for 30 minutes: send the job again (through the outbox); after 5 attempts, mark it failed |
| Purge deleted documents | Remove the stored file first, then the row and its chunks |
| Purge deleted workspaces | Once its documents are gone, remove the workspace with its members and conversations |
| Remove orphan files | Remove files over 24 hours old that no document row knows about |
| Prune the outbox | Remove sent outbox rows older than 7 days |

Deleting a document or a workspace is a **soft delete**: it disappears for everyone at once, and these jobs remove the files and rows a minute later.

```sql
-- What the last runs did
SELECT job, started_at, result, error FROM job_runs ORDER BY id DESC LIMIT 10;
```

Run them once now, from `api/`: `npm run jobs -- --once`.

## Transactional outbox

**The problem.** Queuing a document means two writes to two systems: the database (status `queued`) and RabbitMQ (the job). If the API crashes between them, or RabbitMQ is down, the document says `queued` but no job exists. It waits forever.

**The fix.** The status change and the job are saved in **one database transaction**: the job goes into the `outbox` table. Both are saved, or neither is. A relay then sends unsent rows to RabbitMQ and marks them sent:

```mermaid
flowchart LR
  A["API request<br/>one transaction"] -->|status = queued<br/>+ outbox row| P[(Postgres)]
  R[Outbox relay] -->|"unsent rows<br/>FOR UPDATE SKIP LOCKED"| P
  R -->|publish, wait for confirm| Q{{RabbitMQ}}
  R -->|mark sent| P
```

- **Right after commit**, the API tries to send that one row at once, so the worker starts without delay.
- **Every second**, the relay also checks for anything left unsent (RabbitMQ was down, the API restarted).
- `FOR UPDATE SKIP LOCKED` lets several API servers run the relay at once without sending the same row twice.
- After a failed send, the row waits longer each time: 1, 2, 4 … up to 60 seconds.
- Delivery is **at least once**: a crash after RabbitMQ stored the job but before the row was marked sent means it's sent again. The worker's save is idempotent, so a duplicate does no harm.

```sql
-- Jobs not sent yet, and why
SELECT id, attempts, available_at, left(last_error, 60) AS last_error
FROM outbox WHERE published_at IS NULL ORDER BY id;
```

## Row-Level Security

Every query already filters by `workspace_id`. Row-Level Security (RLS) is the safety net for the day someone forgets: Postgres adds the check to every query on `documents`, `document_chunks`, `conversations` and `messages`, so a missing filter returns nothing from other workspaces instead of leaking them.

How it works (migration `009_row_level_security.sql`):

1. A role called **`docqa_app`**, with no password. Nobody logs in as it.
2. For each request, the API opens a transaction with `withWorkspace(workspaceId, …)`, which switches to `docqa_app` and sets `app.workspace_id`. Both settings are local: they end with the transaction, so a pooled connection never carries them into the next request.
3. A policy on each table lets a row through only when its `workspace_id` matches. `WITH CHECK` also stops a row being written into, or moved to, another workspace.
4. If the workspace isn't set, nothing matches ("fails closed").
5. The table owner skips RLS. The worker, the cleanup jobs and migrations use it, because they work across workspaces on purpose.
6. `docqa_app` can only reach the tables it needs: it can't read `users`, `refresh_tokens` or the outbox payloads.

See it for yourself:

```sql
BEGIN;
SELECT set_config('role', 'docqa_app', true),
       set_config('app.workspace_id', '<a workspace id>', true);
SELECT workspace_id, file_name FROM documents;   -- no WHERE, still only that workspace
COMMIT;
```

A new table that holds workspace data needs, in a new migration: `GRANT` to `docqa_app`, `ENABLE ROW LEVEL SECURITY`, and a policy.

## Rate limits

Counters live in Redis under keys starting with `docqa:`. Each check runs one Lua script inside Redis, so reading and updating a counter is a single step, even with many API servers. If Redis is down, limits are skipped and the API logs `Rate limit skipped: Redis unavailable`.

The API waits for Redis only at start-up (up to 2 seconds). After that, if Redis isn't connected, requests go through at once. Before this was fixed, every rate-limited request waited 1 second for Redis during an outage.

## Question embedding cache

Before searching, the API turns the question into an embedding (a list of 768 numbers) with one call to the embedding model. The same question with the same model always gives the same numbers, so the API saves them in Redis, and the same question asked again in the same workspace skips the call. The [load test](load-testing.md#caching) measured what it saves.

| Part | Value |
| --- | --- |
| Key | `docqa:qemb:v1:<workspace id>:<model>:768:<SHA-256 of the question>` |
| Value | The 768 numbers, 8 bytes each (about 6 KB), exactly as the model returned them |
| Expires | After `EMBEDDING_CACHE_TTL_SECONDS` (default 1 day). `0` turns the cache off |
| Counted in | `docqa_embedding_cache_total{result="hit"\|"miss"\|"error"}` on `/metrics`, and the dashboard |

- **Per workspace.** With one shared cache, a team could notice that a question was answered faster and guess that another team had asked it. The workspace ID in the key prevents that.
- **No question text in Redis.** The key holds a hash of the question; the value holds only numbers.
- **Cleaned first.** Spaces at the ends and repeated spaces are removed before the lookup and before the model call, so "refunds?" and " refunds? " share one entry. Letter case is kept, because it can change the embedding.
- **Never out of date.** The numbers depend only on the question and the model, not on the documents, so a document change doesn't affect them. A new model has its own keys; the old ones expire by themselves.
- **Not cached on purpose:** database reads (pages already take 3 to 5 ms, and a cache could show old data) and answers (they depend on the documents and on the conversation, so a saved answer could be wrong).
- **Redis down or slow.** If Redis isn't connected, or doesn't answer within 100 ms, the model is called as before. The log says `Embedding cache skipped: Redis read failed` for a failed read.
- **Deleting a workspace** leaves its entries until they expire (at most a day). They hold no text, and a workspace ID is never used again.
- **Memory.** Redis is capped at 128 MB in `docker-compose.yml`. When full, it removes the least recently used keys that have an expiry time, and every DocQA key has one.

## Processing retries

The worker sorts failures into two kinds:

- **The file's fault** (damaged, password-protected, scanned with no text, wrong type): failed at once, with a message for the user.
- **Temporary** (Gemini or storage didn't answer): retried after 10 seconds, 1 minute and 5 minutes. After that, the job goes to the `ingest.jobs.dead` queue for a person to look at (see the RabbitMQ page at http://localhost:15672).
