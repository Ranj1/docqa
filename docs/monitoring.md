# Monitoring

Logs tell you what happened to one request. Metrics tell you how the whole app is doing: how many requests, how slow, how many errors, how many documents are waiting. DocQA has both:

- **Metrics.** The API, the worker and RabbitMQ each serve a `/metrics` page. Prometheus reads them every 15 seconds, and Grafana shows them on a dashboard.
- **Alerts.** Prometheus checks nine rules, such as "more than 5% of requests fail" or "a job has waited 5 minutes to reach RabbitMQ".
- **One request ID across the logs.** nginx gives every request an ID. The API and the worker write it on their log lines, so one search finds the whole story of a request.

[Back to the README](../README.md)

## Start it

Start the app with monitoring, make some traffic to look at with the smoke test, then check every part of the monitoring:

```bash
docker compose --profile app --profile monitoring up -d --build
node scripts/smoke-test.mjs
node scripts/check-monitoring.mjs
```

| Page | Address | What you see |
| --- | --- | --- |
| Grafana | http://localhost:3000 | The "DocQA overview" dashboard. No login needed to look; `admin` / `admin` to change things |
| Prometheus | http://localhost:9090 | Status > Targets (is every page being read?), Alerts, and a box to try queries |

Both listen on 127.0.0.1 only, so other computers on your network can't reach them. Without `--profile monitoring`, nothing changes: the app still serves its `/metrics` pages, but nobody reads them.

## How it works

```
API       :9464/metrics  ─┐
worker    :9465/metrics  ─┼──>  Prometheus  ──>  Grafana
RabbitMQ  :15692/metrics ─┘     reads every 15 s,      the dashboard
                                keeps 7 days,
                                checks the alert rules
```

- **Prometheus pulls.** It visits each `/metrics` page; the app never sends anything. The app only keeps a few counters in memory, so if Prometheus is down, the app doesn't notice.
- **A separate port, never public.** The numbers are on ports 9464 (API) and 9465 (worker), not on the API's port 4000. nginx passes on only `/api`, so users can't read them. The smoke test checks this on every push.
- **Every container is found.** Prometheus looks up the service names `api` and `worker` in Docker's DNS. With `docker compose up --scale worker=3`, it reads all three workers.
- **Set up from files in Git.** `monitoring/prometheus/` holds what to read and the alert rules; `monitoring/grafana/` holds the data source and the dashboard. Grafana loads them at start ("provisioning"), so a fresh laptop gets the same dashboard, and a change to it is reviewed like code.

## The dashboard

| Row | What it answers |
| --- | --- |
| Top numbers | Requests per second, share of server errors, how long users wait for the first words of an answer (p95), documents waiting, failed jobs to look at, services Prometheus can't read |
| API | Requests and response time per route, errors by status code, requests refused by rate limits |
| Questions and AI | How questions ended, how long users wait, where the time goes (search or which AI call), tokens per minute, AI calls that failed or timed out, and the question embedding cache (hits and misses) |
| Documents | Jobs by outcome, processing time per document and per step, the queue, the outbox |
| Processes | Memory and CPU of each API and worker container, the API's event loop delay, and its database connections |

**p95** means "95% were faster than this". An average hides the slow requests; the p95 shows what the unlucky 1 in 20 users see. p50 is the middle: half were faster.

## The numbers

Every name starts with `docqa_`, so ours are easy to tell apart from the standard ones.

**API** (`api/src/lib/metrics.ts`)

| Name | Kind | Split by | What it means |
| --- | --- | --- | --- |
| `docqa_http_request_duration_seconds` | histogram | method, route, status | Time per request. Its `_count` is the number of requests |
| `docqa_questions_total` | counter | outcome | Questions: `answered` (cites a source), `uncited`, `no_sources`, `stopped`, `error` |
| `docqa_answer_first_token_seconds` | histogram | – | From the question arriving to the first words sent: what the user waits for |
| `docqa_search_duration_seconds` | histogram | – | Time for the hybrid search in Postgres |
| `docqa_ai_requests_total` | counter | purpose, model, outcome | AI calls: `ok`, `error`, `timeout`, `stopped` |
| `docqa_ai_request_duration_seconds` | histogram | purpose, model | Time per AI call |
| `docqa_ai_first_token_seconds` | histogram | purpose, model | Time until the chat model sends its first words |
| `docqa_ai_tokens_total` | counter | purpose, model, direction | Tokens in and out. Providers charge per token |
| `docqa_rate_limited_total` | counter | rule | Requests refused by a rate limit |
| `docqa_rate_limit_skipped_total` | counter | – | Requests let through unchecked because Redis was down |
| `docqa_embedding_cache_total` | counter | result | Question embeddings looked up in Redis: `hit` (no model call), `miss` (the model was called and the result saved), `error` (Redis was down or slow, so the model was called) |
| `docqa_outbox_pending_jobs` | gauge | – | Jobs not yet sent to RabbitMQ (read from Postgres at each visit) |
| `docqa_outbox_oldest_pending_seconds` | gauge | – | How long the oldest of them has waited |
| `docqa_db_pool_connections` | gauge | state | The API's Postgres connections: `in_use`, `idle`, and `waiting` (requests waiting for a free one) |
| `docqa_db_pool_max_connections` | gauge | – | The pool's size (`DB_POOL_MAX`) |

`purpose` is what an AI call was for: `question` (embedding the question), `rewrite` (a follow-up made into a full question), `rerank`, or `answer`.

**Worker** (`worker/src/docqa_worker/metrics.py`)

| Name | Kind | Split by | What it means |
| --- | --- | --- | --- |
| `docqa_worker_jobs_total` | counter | outcome | `ready`, `skipped`, `failed`, `retried`, `gave_up` (dead-letter queue), `unreadable` |
| `docqa_worker_job_duration_seconds` | histogram | outcome | Time per job |
| `docqa_worker_stage_duration_seconds` | histogram | stage | Time per step: `download`, `parse`, `embed`, `save` |
| `docqa_worker_jobs_in_progress` | gauge | – | 0 or 1 per worker |
| `docqa_worker_chunks_total` | counter | – | Chunks saved |
| `docqa_worker_embedding_retries_total` | counter | code | Embedding calls tried again after a 429 or 5xx |

**RabbitMQ** (its own `rabbitmq_prometheus` plugin): `rabbitmq_detailed_queue_messages_ready` (waiting), `..._unacked` (being processed), `..._messages` (both), `..._consumers` (workers listening), one series per queue.

**Standard ones**, added by the client libraries: `process_resident_memory_bytes`, `process_cpu_seconds_total`, `nodejs_eventloop_lag_p99_seconds` and more.

### Three kinds of numbers

- **Counter**: only goes up (questions asked). Prometheus works out the rate, for example "questions per minute over the last 5 minutes". When a container restarts, its counters start again from 0, and Prometheus handles that.
- **Gauge**: goes up and down (jobs waiting right now).
- **Histogram**: counts values in ranges called buckets (under 0.5 s, under 1 s ...). Prometheus works out p50 and p95 from the buckets, and the buckets of three containers can be added together, which averages can't.

### Labels: a few known values only

Each different label value is a separate series that Prometheus stores. So labels never hold user IDs, emails, questions or raw URLs. The API turns `/api/v1/workspaces/3f2a.../documents` into `/api/v1/workspaces/:id/documents`. A URL that matches no route is counted as `no_route`, so bots trying random URLs can't create new series.

## Alerts

Prometheus checks these every 15 seconds (`monitoring/prometheus/alerts.yml`). An alert fires only when the problem lasts the "for" time, so one slow moment doesn't count.

| Alert | Fires when | First thing to check |
| --- | --- | --- |
| `TargetDown` | A `/metrics` page doesn't answer for 1 minute | `docker compose ps`, then that service's logs |
| `NoApiRunning`, `NoWorkerRunning` | No API, or no worker, has answered for 1 minute | Is the container running? See the note below |
| `ApiErrors` | Over 5% of requests fail with 5xx for 5 minutes | The failing route on the dashboard, then the API logs |
| `SlowAnswers` | p95 wait for the first words is over 8 s for 10 minutes | "Where the time goes": search or an AI call? |
| `AiCallsFailing` | Over 20% of AI calls for one purpose fail or time out for 5 minutes | The provider's status page. A 429 is the free-tier limit |
| `DocumentsWaiting` | Over 20 documents wait for 10 minutes | Is the worker running? Start more with `--scale worker=3` |
| `JobsInDeadLetterQueue` | A job failed every attempt | The message's `last_error` in the RabbitMQ UI |
| `OutboxStuck` | A job has waited 5 minutes to reach RabbitMQ | RabbitMQ is probably down |

Why two rules for "down"? Prometheus finds the API and worker containers by DNS. A stopped container disappears from DNS, so it isn't "down", it is simply gone, and `TargetDown` can't see it. `NoWorkerRunning` asks a different question: is at least one worker up?

See them at http://localhost:9090/alerts. To get an email or a Slack message, Prometheus would send them to Alertmanager; on a laptop the page is enough.

## Follow one request

1. nginx makes an ID for every request (`$request_id`, 32 characters), writes it in its access log as `id=...`, and sends it to the API in the `X-Request-Id` header.
2. The API writes it on its log line (`req.id`) and sends it back in the response's `X-Request-Id` header.
3. When the request queues a document (`/complete`), the ID goes into the job. The worker writes it in brackets on every line for that job.

To follow a request, take the ID from the browser (DevTools > Network > the request > Response headers > `X-Request-Id`), then search every log for it:

```bash
docker compose --profile app logs web api worker | grep 2d1370980d14bf5d74e363f283b75240
```

```
web-1     | 172.18.0.1 [17/Dec/2026:15:16:54 +0530] "POST /api/v1/workspaces/ca74.../documents/c295.../complete HTTP/1.1" 202 399 rt=0.066 upstream=0.066 id=2d1370980d14bf5d74e363f283b75240
api-1     | {"level":30,...,"req":{"id":"2d1370980d14bf5d74e363f283b75240","method":"POST","url":"/api/v1/workspaces/ca74.../complete"},"res":{"statusCode":202},"responseTime":66,"msg":"request completed"}
worker-1  | 15:16:54 INFO    [2d1370980d14bf5d74e363f283b75240] docqa_worker.consumer: document=c295... attempt 1 of 4
worker-1  | 15:16:54 INFO    [2d1370980d14bf5d74e363f283b75240] docqa_worker.pipeline: document=c295... ready: 3 chunks, 3 pages, 0.0s
```

(From a local run; IDs shortened.)

The API keeps an ID it receives only if it is made of letters, digits, `-`, `_` and `.`, up to 100 characters. Anything else is replaced, so nobody can fake a log line through the header. Without nginx (development), the API makes the ID itself.

## Try it

| Do this | Then watch |
| --- | --- |
| `docker compose --profile app stop worker`, then upload a file | "Documents waiting" goes up, and `NoWorkerRunning` fires after a minute. Start it again: the queue empties |
| `docker compose stop rabbitmq`, then upload a file | The outbox fills up instead of the upload failing. Start RabbitMQ again: the outbox goes back to 0 |
| `docker compose --profile app up -d --scale worker=3` | Prometheus' Targets page shows three workers |
| Ask a few questions | "Where the time goes" shows search time next to each AI call |

## Choices behind it

- **Prometheus and Grafana.** Open source and the most common pair for this. The `/metrics` text format is a standard: most cloud monitoring services can read the same pages, so the app code doesn't change when the platform does.
- **The app counts; Prometheus does the maths.** The app only adds to counters and buckets, which is cheap. Rates, percentiles and sums over containers are worked out when someone asks.
- **One wrapper times every AI call.** `api/src/ai/measured.ts` wraps the chat model and the embedder (the "decorator" pattern). The answer, rewrite and rerank code didn't change; each just gets its own wrapper, so the numbers say which purpose was slow.
- **Metrics can't take the app down.** If a metrics port is busy, the app logs an error and keeps serving. If the outbox can't be read, its numbers show as unknown (NaN) instead of a 0 that looks healthy.
- **Look without a login, on this computer only.** Grafana allows anonymous viewers, and both pages listen on 127.0.0.1. On a real server, Grafana would sit behind a proper login.

## Without Docker (development)

With `npm run dev` and `uv run docqa-worker`, the pages are at http://localhost:9464/metrics (API) and http://localhost:9465/metrics (worker). Open them in the browser to see the raw numbers. Prometheus in Docker reads the containers, not programs running on your laptop, so for the dashboard use the full Docker stack. `API_METRICS_PORT=0` or `WORKER_METRICS_PORT=0` in `.env` turns a page off.

## When something goes wrong

| Problem | What to check |
| --- | --- |
| Panels say "No data" | Status > Targets in Prometheus. Right after a start, wait 30 seconds. Question and document panels stay empty until someone asks or uploads |
| Target `api` or `worker` is down with "no such host" | The app isn't running. Start it with `--profile app --profile monitoring` |
| Target `rabbitmq` is down | `docker compose ps rabbitmq`. Its metrics plugin listens on port 15692 inside Docker |
| Port 3000 or 9090 is already in use | Set `GRAFANA_PORT=3001` or `PROMETHEUS_PORT=9091` in `.env` |
| A dashboard change made in the browser can't be saved | It comes from a file. Use Export > Export as JSON and save it over `monitoring/grafana/dashboards/docqa-overview.json` |

## Next

The [load test](load-testing.md) uses this dashboard to find where the app slows down first.
