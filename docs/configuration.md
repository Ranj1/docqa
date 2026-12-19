# Configuration and commands

All settings live in `.env` at the project root. Copy `.env.example` to start; it lists every setting with a short note. Both the API and the worker check every setting when they start, and stop with a clear message if one is missing or wrong.

`.env` is in `.gitignore`, so your secrets stay out of Git. Run `git status` before every commit to check.

[Back to the README](../README.md)

## Settings

<details open>
<summary><b>Must set</b></summary>

| Setting | What it is |
| --- | --- |
| `JWT_ACCESS_SECRET` | Signs access tokens. At least 32 characters. Make one with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `GEMINI_API_KEY` | Free key from https://aistudio.google.com/apikey. Not needed when both providers are `fake` |

</details>

<details>
<summary><b>Services</b> (Postgres, RabbitMQ, S3, Redis)</summary>

| Setting | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://docqa:docqa@localhost:5432/docqa` | Dev database |
| `TEST_DATABASE_URL` | `.../docqa_test` | Tests refuse to run on a database whose name doesn't end in `_test` |
| `RABBITMQ_URL` | `amqp://docqa:docqa@localhost:5672` | |
| `INGEST_QUEUE` | `ingest.jobs` | Retry queues and `ingest.jobs.dead` are named after it |
| `S3_ENDPOINT` | `http://localhost:8333` | SeaweedFS locally |
| `S3_PUBLIC_ENDPOINT` | same as `S3_ENDPOINT` | The address the **browser** uses for uploads, when it differs. In Docker the API reaches the store as `seaweedfs:8333`, the browser as `localhost:8333` |
| `S3_BUCKET` | `docqa-documents` | Created by the API at start, with a CORS rule for `WEB_ORIGIN` |
| `S3_CREATE_BUCKET` | `true`, or `false` in production | Create the bucket at startup. In production it's made once by infrastructure tools |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | local keys | Must match `infra/seaweedfs/s3.json` |
| `REDIS_URL` | `redis://localhost:6379` | Rate limits and the question embedding cache. Both carry on without Redis |
| `WEB_ORIGIN` | `http://localhost:5173` | The web app's address, or several separated by commas. These sites may upload to the bucket |
| `WEB_PORT` | `8080` | Docker only: where the web app is served with `--profile app` |

</details>

<details>
<summary><b>AI</b></summary>

| Setting | Default | Notes |
| --- | --- | --- |
| `EMBEDDING_PROVIDER` | `gemini` | `fake` matches words instead of meaning, but needs no key or network. Must be the same for the API and the worker |
| `EMBEDDING_MODEL` | `gemini-embedding-001` | |
| `EMBEDDING_DIMENSIONS` | `768` | Must match the `vector(768)` column |
| `EMBEDDING_CACHE_TTL_SECONDS` | `86400` (1 day) | API only. How long Redis keeps a question's embedding, so the same question asked again in the same workspace skips the embedding call. `0` turns the cache off. See [Monitoring](monitoring.md) for the hit numbers |
| `CHAT_PROVIDER` | `gemini` | `fake` repeats the first sentence of the best source |
| `FAKE_CHAT_DELAY_MS`, `FAKE_EMBEDDING_DELAY_MS` | `0` | Load tests only: make the fake models take about as long as real ones (see [Load testing](load-testing.md)). The worker reads `FAKE_EMBEDDING_DELAY_MS` too |
| `CHAT_MODEL` | `gemini-3.1-flash-lite` | |
| `CHAT_MAX_OUTPUT_TOKENS` | `1024` | |
| `RETRIEVAL_TOP_K` | `8` | Chunks sent with each question |
| `CHAT_HISTORY_MESSAGES` | `6` | Earlier messages sent for follow-up questions |
| `SEARCH_MODE` | `hybrid` | `hybrid` = vector search and keyword search, merged. `vector` or `keyword` = one of them alone, to compare in the [evaluation](evaluation.md) |
| `SEARCH_CANDIDATES` | `20` | How many chunks each search brings before the two lists are merged |
| `KEYWORD_MIN_SHARE` | `0.5` | Keyword matches that score less than this share of the best match are dropped before merging, so chunks that only share a common word ("extension") can't outvote the exact match. `0` keeps every match |
| `FOLLOWUP_REWRITE` | `model` | How a follow-up ("And for P2?") becomes a search question. `model` = one short call to the chat model, `join` = add the previous question (no AI call), `off` = search as typed. With `CHAT_PROVIDER=fake`, `model` works like `join` |
| `REWRITE_TIMEOUT_MS` | `8000` | If the rewrite takes longer, search for the question as typed |
| `RERANK` | `off` | `model` = the chat model scores search's top chunks for how well they answer the question, and only the best go to the answer model. Costs one more model call per question. With `CHAT_PROVIDER=fake`, a simple word-overlap score is used instead. Off is the better default here: see [what reranking showed](evaluation.md#what-reranking-showed) |
| `RERANK_CANDIDATES` | `12` | How many of search's chunks the reranker reads |
| `RERANK_TOP_K` | `4` | The most chunks sent to the answer model after reranking |
| `RERANK_MIN_SCORE` | `2` | Chunks scoring lower are dropped: 3 = answers it, 2 = partly, 1 = same topic only, 0 = unrelated. If none is left, the answer is "not found" without calling the answer model |
| `RERANK_TIMEOUT_MS` | `10000` | If reranking takes longer, search's own order is used |

</details>

<details>
<summary><b>Limits and safety</b></summary>

| Setting | Default | Notes |
| --- | --- | --- |
| `MAX_UPLOAD_MB` | `50` | |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | 15 minutes |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | |
| `COOKIE_SECURE` | `false`, or `true` in production | Send the refresh-token cookie over HTTPS only. The Docker stack sets `false` because it runs on plain http://localhost |
| `RATE_LIMIT_ASK_PER_MINUTE` | `10` | Per person |
| `RATE_LIMIT_UPLOADS_PER_HOUR` | `30` | Per person |
| `RATE_LIMIT_LOGINS_PER_15_MIN` | `10` | Per email; per IP address it's 5 times this |
| `TRUST_PROXY_HOPS` | `0` | Proxies in front of the API (load balancer, nginx). Used to read the real client IP |

</details>

<details>
<summary><b>Background work</b> (cleanup jobs and outbox)</summary>

| Setting | Default | Notes |
| --- | --- | --- |
| `JOBS_ENABLED` | `true` | `false` to run the jobs as a separate process instead (`npm run jobs`) |
| `JOBS_INTERVAL_SECONDS` | `60` | |
| `STUCK_UPLOAD_MINUTES` | `20` | Upload links last 15 minutes |
| `STUCK_PROCESSING_MINUTES` | `30` | |
| `MAX_PROCESSING_ATTEMPTS` | `5` | Then the document is marked failed |
| `PURGE_AFTER_MINUTES` | `1` | Wait after a delete before removing files and rows |
| `ORPHAN_FILE_HOURS` | `24` | Remove files that no document row knows about, once this old |
| `OUTBOX_POLL_MS` | `1000` | How often the API looks for unsent jobs |

</details>

<details>
<summary><b>Monitoring</b> (see <a href="monitoring.md">Monitoring</a>)</summary>

| Setting | Default | Notes |
| --- | --- | --- |
| `API_METRICS_PORT` | `9464` | The API's `/metrics` page for Prometheus, on its own port. nginx never passes it on. `0` = off |
| `WORKER_METRICS_PORT` | `9465` | The worker's `/metrics` page. Its own name because the API and the worker share one `.env`. `0` = off |
| `GRAFANA_PORT` | `3000` | Docker only, with `--profile monitoring` |
| `PROMETHEUS_PORT` | `9090` | Docker only, with `--profile monitoring` |
| `GRAFANA_ADMIN_PASSWORD` | `admin` | Needed only to change dashboards; looking needs no login. Read on Grafana's first start only (it is then saved in Grafana's volume). Grafana listens on this computer only |

</details>

## Commands

**API** (in `api/`)

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when code changes |
| `npm test` | Run all API tests (needs Postgres, RabbitMQ, Redis and SeaweedFS running) |
| `npm run typecheck` | Check TypeScript types without building |
| `npm run migrate` / `npm run migrate:test` | Apply new migrations to the dev / test database |
| `npm run jobs -- --once` | Run the cleanup jobs once now and print what they did |
| `npm run eval -- --label <name>` | Score answer quality on the 47 test questions ([Evaluation](evaluation.md)) |
| `npm run build` then `npm start` | Build and run the production version |

**Worker** (in `worker/`)

| Command | What it does |
| --- | --- |
| `uv run docqa-worker` | Start the worker. Ctrl+C finishes the current job, then stops |
| `uv run pytest` | Run all worker tests |
| `EMBEDDING_PROVIDER=fake uv run docqa-worker` | Run without Gemini |

**Web app** (in `web/`)

| Command | What it does |
| --- | --- |
| `npm run dev` | Start on http://localhost:5173; passes `/api` requests to the API on port 4000 |
| `API_URL=http://localhost:4300 npm run dev` | Same, with the API on another port |
| `npm run typecheck` | Check TypeScript types |
| `npm run build` | Build the production files into `web/dist` |

**Services** (in the project root)

| Command | What it does |
| --- | --- |
| `docker compose up -d` | Start the services (Postgres, RabbitMQ, SeaweedFS, Redis) |
| `docker compose --profile app up -d --build` | Start the whole app in containers: http://localhost:8080 ([Running in Docker](docker.md)) |
| `docker compose ps` | See what is running |
| `docker compose down` | Stop the services (data is kept). Add `--profile app` to stop the app too |
| `docker compose down -v` | Stop everything and **delete all data** |

## Running without Gemini

Start the worker with `EMBEDDING_PROVIDER=fake uv run docqa-worker` and the API with `EMBEDDING_PROVIDER=fake CHAT_PROVIDER=fake npm run dev`. Everything works offline; search matches words instead of meaning, and the answer repeats one sentence from the best source.

Chunks made with one provider can't be found with the other. After switching, delete the documents and upload them again.

## Local dashboards

| Page | Address | Login |
| --- | --- | --- |
| RabbitMQ (queues, waiting jobs, dead-letter queue) | http://localhost:15672 | `docqa` / `docqa` |
| SeaweedFS file browser (under `buckets/docqa-documents`) | http://localhost:8888 | none |
| API health | http://localhost:4000/health/ready | none |
| API and worker numbers, raw (development) | http://localhost:9464/metrics and http://localhost:9465/metrics | none |
| The app in Docker | http://localhost:8080 | your DocQA account |
| Grafana dashboard (Docker, `--profile monitoring`) | http://localhost:3000 | none to look; `admin` / `admin` to change |
| Prometheus: targets, alerts, queries (Docker, `--profile monitoring`) | http://localhost:9090 | none |

## Sample documents

All about a made-up company, so they are safe to send to Gemini:

| File | Type | Try asking |
| --- | --- | --- |
| `api/samples/payment-policy.txt` | Text | How long do refunds take? |
| `api/samples/expense-policy-sample.pdf` | PDF, 3 pages | What is the hotel limit per night in Pune? |
| `api/samples/vendor-payment-procedure-sample.docx` | Word | On which days are vendors paid? |
| `api/samples/leave-policy.md` | Markdown | How many leave days can I carry forward? |
| `api/samples/information-security-policy.pdf` | PDF, 3 pages | How quickly must I report a lost laptop? |
| `api/samples/travel-desk-faq.txt` | Text | How many days before a trip should I ask the travel desk? |
| `api/samples/customer-refund-handbook.docx` | Word | Up to what amount can a support agent approve a refund? |
| `api/samples/it-service-desk-guide.pdf` | PDF, 4 pages | How quickly does IT respond to a P1 ticket? |
| `api/samples/employee-benefits-guide.pdf` | PDF, 3 pages | How much is the yearly learning budget? |
| `api/samples/procurement-policy.docx` | Word | How many quotes do I need for a Rs. 2 lakh purchase? |
| `api/samples/office-facilities-handbook.txt` | Text | How far ahead must I register a visitor? |
| `api/samples/customer-support-sla.md` | Markdown | How fast does support reply to a Premium P1 ticket? |
| `api/samples/records-retention-schedule.md` | Markdown | How long is CCTV footage kept? |
| `api/samples/team-directory.md` | Markdown | Which team is on extension 4461? |
