# Troubleshooting

[Back to the README](../README.md)

## Setup

- **"port is already allocated", or the API can't log in to Postgres:** another Postgres (for example one installed with pgAdmin) is already using port 5432. In `.env`, set `POSTGRES_PORT=5433` and change `5432` to `5433` in both `DATABASE_URL` and `TEST_DATABASE_URL`. Then run `docker compose up -d postgres` again.
- **"Invalid environment settings" or "Invalid worker settings":** a value in `.env` is missing or wrong; the message names it.
- **"GEMINI_API_KEY is empty":** add your key to `.env`, or run with `EMBEDDING_PROVIDER=fake` (and `CHAT_PROVIDER=fake` for the API).
- **Tests fail with `database "docqa_test" does not exist`:** the test database is only created when the Postgres volume is first made. Run `docker compose exec postgres createdb -U docqa docqa_test`, then `npm run migrate:test`.
- **"Migration ... was changed after it was applied":** never edit a migration that already ran. Put the change in a new file.

## Uploads and processing

- **A document stays `uploading`, or the page says "Couldn't send the file to storage":** the browser couldn't send the file to SeaweedFS. Check it's running (`docker compose ps`). When the API starts, it adds a CORS rule to the bucket for `WEB_ORIGIN` (default http://localhost:5173). If you open the web app at another address, set `WEB_ORIGIN` in `.env` and restart the API. After 20 minutes a cleanup job marks the document failed, so you can delete it and upload again.
- **A document stays `queued`:** usually the worker isn't running. Start it with `uv run docqa-worker` and watch its log. If the worker is running, check that the job reached RabbitMQ: the outbox query in [Operations](operations.md#transactional-outbox) shows jobs not sent yet and why.
- **A document is `failed`:** read its `errorMessage`. File problems (damaged, password-protected, scanned PDF, wrong type) fail at once. Temporary problems are retried 3 times first; the job is then kept in the `ingest.jobs.dead` queue.
- **Uploads fail with a connection error:** SeaweedFS isn't running (`docker compose up -d seaweedfs`), or another program uses port 8333 or 8888.
- **A deleted workspace's files are still in storage:** the cleanup jobs remove them about a minute after the delete. Run `npm run jobs -- --once` in `api/` to do it now, and check `job_runs` for errors.

## Answers

- **Every answer says "I couldn't find this":** the documents aren't `ready` yet, or were processed with a different embedding model. Chunks made with `EMBEDDING_PROVIDER=fake` can't be found by Gemini questions, and the other way round. Delete and upload them again.
- **Asking returns `AI_UNAVAILABLE` (503):** Gemini didn't answer, often because of the free-tier rate limit. Wait a minute and try again.
- **"You're asking questions too quickly":** the rate limit (10 questions per person per minute) is working. Wait the time it says, or raise `RATE_LIMIT_ASK_PER_MINUTE` in `.env` while testing, and restart the API.

## Running

- **You need to know what happened to one request:** copy its `X-Request-Id` (browser DevTools > Network > the request > Response headers), then search the logs for it. nginx, the API and the worker all write it (see [Follow one request](monitoring.md#follow-one-request)).
- **Every API call through http://localhost:8080 gets 502, and nginx's log (`docker compose --profile app logs web`) says `connect() ... failed`:** nginx may still have the old address of an API container that was replaced. `docker compose --profile app restart web` fixes it. Compose normally does this by itself (`restart: true` on the web service).
- **The web page says "Can't reach the server":** the API isn't running on port 4000. Start it (`cd api && npm run dev`), or run the web app with `API_URL` set to the right address.
- **The API log says "Rate limit skipped: Redis unavailable":** Redis isn't running, so no limits apply. Start it with `docker compose up -d redis`. `curl localhost:4000/health/ready` shows `"redis":"ok"` when it's back.
- **"permission denied for table ..." in the API log:** a request touched a table that the `docqa_app` role has no grant for. A new table used during requests needs a `GRANT` in a migration (see [Row-Level Security](operations.md#row-level-security)).
- **"new row violates row-level security policy":** the code tried to write a row for a different workspace than the one set by `withWorkspace`. Check which workspace id the query uses.
