<div align="center">

# DocQA

**Ask questions about your team's documents. Every answer comes only from those documents and points to the exact passage and page.**

![TypeScript](https://img.shields.io/badge/TypeScript-API_%26_web-3178C6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/Python-worker-3776AB?logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-19-149ECA?logo=react&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169E1?logo=postgresql&logoColor=white)
![RabbitMQ](https://img.shields.io/badge/RabbitMQ-queue-FF6600?logo=rabbitmq&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-rate_limits_%26_cache-DC382D?logo=redis&logoColor=white)
![Gemini](https://img.shields.io/badge/Gemini-embeddings_%26_answers-8E75B2?logo=googlegemini&logoColor=white)
[![CI](https://github.com/Ranj1/docqa/actions/workflows/ci.yml/badge.svg)](https://github.com/Ranj1/docqa/actions/workflows/ci.yml)

<img src="docs/images/login-demo.webp" alt="DocQA login page: a live demo answers 'What is the hotel limit per night in Pune?' and shows the cited passage from page 2 of a PDF" width="820">

</div>

## What it does

- **Upload** PDF, Word, text and Markdown files. They are processed in the background into small, searchable pieces ("chunks").
- **Ask** in plain words. The answer streams in word by word, and each claim carries a note number like `[1]` that opens the exact passage and page it came from.
- **Work as a team.** Each workspace has members with roles (owner, admin, member, viewer). One team's data is kept apart from every other team's, down to the database.
- **Honest answers.** If the documents don't say it, DocQA says it couldn't find it, instead of guessing.

## Architecture

```mermaid
flowchart LR
  browser([Browser<br/>React app])
  api["API · Node.js<br/>routes · outbox relay · cleanup jobs"]
  mq{{RabbitMQ}}
  worker["Worker · Python"]
  redis[(Redis)]
  pg[("Postgres<br/>+ pgvector")]
  gemini[[Gemini API]]
  s3[(S3 storage)]

  browser -- REST + streaming --> api
  api -- rate limits, cache --> redis
  api --> pg
  api -- question, answer --> gemini
  api -- jobs --> mq
  mq --> worker
  worker -- chunks + vectors --> pg
  worker -- embeddings --> gemini
  worker -- reads file --> s3
  browser -- uploads the file --> s3

  prom[(Prometheus)]
  grafana([Grafana])
  prom -. reads /metrics .-> api
  prom -.-> worker
  prom -.-> mq
  grafana --> prom
```

| Part | What it does |
| --- | --- |
| **Web app** | React screens: library, conversation, the "Margin" with cited passages, members |
| **API** | Sign-in, workspaces and roles, uploads, search and streaming answers. Also runs the outbox relay and the cleanup jobs |
| **Worker** | Turns an uploaded file into chunks with vectors: download, check the real file type, read the text, split, embed, save |
| **Postgres + pgvector** | All data, including the vectors and their search index |
| **RabbitMQ** | Carries "process this document" jobs from the API to the worker, with retries |
| **Redis** | Counters for rate limits, and a cache of question embeddings |
| **S3** | The original files (SeaweedFS locally, AWS S3 in production) |
| **Prometheus + Grafana** | Read the `/metrics` pages of the API, worker and RabbitMQ; a dashboard and alert rules (optional: `--profile monitoring`) |

## How it works

### Uploading a document

The file goes from the browser straight to storage. The API never handles the file's bytes, so a large upload can't slow it down.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as API
  participant S as S3
  participant P as Postgres
  participant Q as RabbitMQ
  participant W as Worker
  participant G as Gemini

  B->>A: Start upload (file name, size)
  A->>P: New document, status "uploading"
  A-->>B: Pre-signed upload URL
  B->>S: PUT the file
  B->>A: "Done"
  A->>S: Is the file really there? How big?
  A->>P: One transaction: status "queued" + job saved in the outbox
  A-->>B: 202 Accepted
  A->>Q: Outbox relay sends the job
  Q->>W: Job
  W->>S: Download the file
  W->>W: Check type, read text, split into chunks
  W->>G: Embed the chunks
  W->>P: Save chunks + vectors, status "ready"
```

### Asking a question

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as API
  participant R as Redis
  participant P as Postgres
  participant G as Gemini

  B->>A: Ask "How long do refunds take?"
  A->>R: Rate limit check
  A->>P: Check access, save the question, read recent messages
  A->>R: Asked before in this workspace? Use the saved embedding
  A->>G: If not: embed the question, save it in Redis for a day
  A->>P: Find the 8 closest chunks in this workspace
  A-->>B: event: sources (the numbered passages)
  Note over A,G: Nothing found? A fixed "I couldn't find this" answer, no model call.
  A->>G: Rules + numbered sources + recent messages + question
  loop While Gemini writes
    G-->>A: Text
    A-->>B: event: token
  end
  A->>P: Save the answer and its citations
  A-->>B: event: done
```

The answer streams over Server-Sent Events on the same request. If the user closes the page, the API stops the model and saves the answer as `stopped`.

### A document's life

```mermaid
stateDiagram-v2
  direction LR
  [*] --> uploading
  uploading --> queued: file checked
  uploading --> failed: missing, empty or too big
  queued --> processing: worker takes the job
  processing --> ready: chunks saved
  processing --> failed: bad file, or 5 attempts
  ready --> deleting: deleted
  failed --> deleting: deleted
  deleting --> [*]: cleanup removes file and rows
```

### Data model

```mermaid
erDiagram
  users ||--o{ workspace_members : "belongs to"
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ documents : holds
  documents ||--o{ document_chunks : "split into"
  workspaces ||--o{ conversations : has
  users ||--o{ conversations : starts
  conversations ||--o{ messages : contains

  workspace_members {
    uuid workspace_id FK
    uuid user_id FK
    text role "owner, admin, member, viewer"
  }
  documents {
    uuid id PK
    uuid workspace_id FK
    text status
    text storage_key
  }
  document_chunks {
    uuid id PK
    uuid workspace_id FK
    text content
    vector embedding "768 numbers, HNSW index"
    tsvector content_tsv "words for keyword search, GIN index"
    int page_start
  }
  messages {
    uuid id PK
    uuid workspace_id FK
    text role "user or assistant"
    jsonb sources
    jsonb citations
  }
```

Also in the database: `refresh_tokens` (sign-in sessions), `outbox` (jobs waiting to go to RabbitMQ), `ingestion_jobs` (each processing attempt) and `job_runs` (what each cleanup run did). Documents, chunks, conversations and messages are protected by Row-Level Security.

## Design decisions

| Problem | How DocQA solves it |
| --- | --- |
| Big files would slow down the API | The browser uploads **straight to S3** with a pre-signed URL. The API only checks that the file arrived |
| A job can be lost between the database and the queue | **Transactional outbox**: the status change and the job are saved in one transaction; a relay sends the job to RabbitMQ and retries until it's stored |
| A job can arrive twice, or fail half way | The worker's save is **idempotent** (same result if run twice). Temporary errors retry after 10 s, 1 min and 5 min, then go to a **dead-letter queue** |
| One team must never see another's data | A role check on every route (non-members get 404), plus **Postgres Row-Level Security** as a safety net under every query |
| Many teams share one vector index | **pgvector HNSW with iterative scan**, so a small workspace still gets its 8 results when the index is full of other teams' chunks |
| Vector search can't tell "extension 4460" from "extension 4480" | **Hybrid search**: Postgres full-text (keyword) search runs next to vector search, and the two lists are merged with **reciprocal rank fusion**. Rare words weigh more (**IDF**, as in BM25), and weak keyword matches are dropped, so a common word can't outvote an exact match |
| Search compares quickly, but doesn't read | Optional **reranking**: the chat model reads search's top 12 chunks with the question, scores each 0 to 3, and only the best go to the answer model. No chunk good enough means "not found" without an answer call. Off by default: measured, it didn't improve the answers here and used 54% more tokens |
| "And for P2?" means nothing to a search engine | **Follow-up rewriting**: one short model call turns it into a full question for search. If the call fails or is slow, search uses the question as typed |
| "Better answers" can't be a feeling | An **evaluation set** of 47 questions with known answers, scored on every change to search or prompts |
| Users need to trust the answer | Sources are numbered in the prompt; the answer's **citations** open the exact passage and page |
| Cost and abuse | **Token-bucket rate limits** in Redis (one atomic Lua script per check) |
| The same question costs a model call every time | A **cache of question embeddings** in Redis, per workspace, for a day. Only after the load test showed where time goes: pages took 3 to 5 ms, so database reads aren't cached, and answers aren't cached because they could go out of date. If Redis is down, the model is called as before |
| Deleted data must really go | **Soft delete**, then background **cleanup jobs**; a Postgres advisory lock makes sure only one server runs them |
| Sessions | A 15-minute access token kept in memory, and a **rotating refresh token** in an httpOnly cookie with reuse detection |
| You can't fix what you can't see | **Metrics** on a private port, read by **Prometheus**: a **Grafana** dashboard and alert rules. One **request ID** follows an upload from nginx through the API to the worker's log lines |

## Tech stack

| Layer | Technology |
| --- | --- |
| Web | React 19, TypeScript, Vite |
| API | Node.js 22, TypeScript, Express 5, zod, pino |
| Worker | Python 3.11+, uv, pypdf, python-docx, aio-pika |
| Data | PostgreSQL 17 + pgvector, Redis 7, S3 (SeaweedFS locally) |
| Queue | RabbitMQ 4 (publisher confirms, retry queues, dead-letter queue) |
| AI | Gemini: `gemini-embedding-001` (768 dimensions) and `gemini-3.1-flash-lite` |
| Containers | Docker multi-stage images (non-root), Docker Compose, nginx in front of the API |
| Monitoring | Prometheus 3, Grafana 13, `@prometheus-io/client` (API), `prometheus-client` (worker) |
| Tests | Vitest + Supertest (API), pytest (worker), all against real services; k6 load tests |
| CI | GitHub Actions: type-checks, 228 tests, image builds, an end-to-end smoke test, a monitoring check and a short load test on every push |

## Quick start

You need **Docker Desktop** and a free **[Gemini API key](https://aistudio.google.com/apikey)**.

**The whole app in Docker** (the quickest way to try it):

1. Copy the example settings. The second command makes a secret: put it in `.env` as `JWT_ACCESS_SECRET`, and add your `GEMINI_API_KEY` too.

   ```bash
   cp .env.example .env
   openssl rand -base64 48
   ```

2. Start everything. The first build takes a few minutes.

   ```bash
   docker compose --profile app up -d --build
   ```

Open http://localhost:8080. To check that everything works end to end, run `node scripts/smoke-test.mjs`. See [Running in Docker](docs/docker.md) for what runs where and the everyday commands. Add `--profile monitoring` for a Grafana dashboard at http://localhost:3000 (see [Monitoring](docs/monitoring.md)).

**For development** (you also need **Node.js 22+** and **[uv](https://docs.astral.sh/uv/)**): the services run in Docker, and you run the API, worker and web app yourself, with live reload.

1. Copy the example settings. The second command makes a secret: put it in `.env` as `JWT_ACCESS_SECRET`, and add your `GEMINI_API_KEY` too.

   ```bash
   cp .env.example .env
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

2. Start the services: Postgres, RabbitMQ, SeaweedFS and Redis.

   ```bash
   docker compose up -d
   ```

3. Install the packages and set up the databases.

   ```bash
   (cd api && npm install && npm run migrate && npm run migrate:test)
   (cd worker && uv sync)
   (cd web && npm install)
   ```

4. Run the API, the worker and the web app, each in its own terminal. The API listens on http://localhost:4000; open the app at http://localhost:5173.

   ```bash
   cd api && npm run dev
   ```

   ```bash
   cd worker && uv run docqa-worker
   ```

   ```bash
   cd web && npm run dev
   ```

Create an account, create a workspace, add a file from `api/samples/` and ask *"What is the hotel limit per night in Pune?"*

> [!IMPORTANT]
> On Gemini's free tier, Google may use what you send to improve its products. Use only public or made-up documents (like the ones in `api/samples/`), never private or personal ones. To work fully offline, run the API with `EMBEDDING_PROVIDER=fake CHAT_PROVIDER=fake` and the worker with `EMBEDDING_PROVIDER=fake`.

More: [all settings and commands](docs/configuration.md) · [if something goes wrong](docs/troubleshooting.md)

## Testing

The API has 182 tests and the worker 46:

```bash
cd api && npm test
```

```bash
cd worker && uv run pytest
```

The tests run against real Postgres, RabbitMQ, Redis and S3, with fake AI models, so they need no key and no network. GitHub Actions runs them on every push, together with a smoke test of the whole app in Docker (see [CI](docs/ci.md)). They cover sign-in and token reuse, roles, uploads, the outbox with RabbitMQ stopped, the retry and dead-letter path, search with a crowded vector index, streaming and citations, rate limits, the embedding cache (including Redis down or slow), cleanup jobs, Row-Level Security, and the metrics and request IDs.

How many people can use it at once is measured with a [load test](docs/load-testing.md): `bash loadtest/run.sh` runs pretend users who browse, ask and upload at the same time, with fake AI that takes as long as a real model.

Answer quality is measured separately, with a fixed set of 47 questions about the sample documents: `npm run eval` in `api/`. See [Evaluation](docs/evaluation.md). Each step of Phase 5 was kept only if the numbers said so:

| Step | Right chunk first | Right chunk in top 3 | Answers correct |
| --- | --- | --- | --- |
| Vector search only | 72% | 85% | 43 of 45 |
| + keyword search (hybrid) | 79% | 92% | 43 of 45 |
| + follow-ups rewritten | 90% | 95% | 43 of 45 |
| + rare words weigh more | 93% | 100% | 46 of 47 |
| + reranking (optional, off by default) | 95% | 100% | 46 of 47 |

Measured with `gemini-embedding-001` and `gemini-3.1-flash-lite` on 14 made-up documents (33 chunks).

Reranking was measured too, and stays **off by default**: the answers didn't improve, but the run used 54% more input tokens and each question took 2.8 s longer. See [what reranking showed](docs/evaluation.md#what-reranking-showed).

## Project structure

```
docqa/
├── api/          Node.js API: routes, search, streaming answers, outbox relay, cleanup jobs
│   ├── migrations/   Plain SQL, applied in order
│   ├── samples/      Made-up documents to try
│   ├── src/
│   ├── test/
│   └── Dockerfile    Compiled JS + production packages only
├── worker/       Python worker: file → text → chunks → vectors (+ Dockerfile)
├── web/          React app (+ Dockerfile, and nginx.conf for serving it)
├── infra/        Local service settings (Postgres init, SeaweedFS keys)
├── monitoring/   Prometheus settings and alert rules; Grafana data source and dashboard
├── loadtest/     k6 load test, its load test mode (compose.yml) and run.sh
├── scripts/      smoke-test.mjs and check-monitoring.mjs: check the running app end to end
├── .github/      CI workflow (GitHub Actions) and its helper scripts
├── docs/         API, settings, Docker, CI, monitoring, load testing, operations, troubleshooting
└── docker-compose.yml   The services; the whole app with --profile app; monitoring with --profile monitoring
```

<details>
<summary><b>Full folder guide</b></summary>

```
api/src/
├── app.ts            Builds the Express app (used by tests too)
├── server.ts         Starts it; graceful shutdown
├── config/env.ts     Reads and checks every setting at startup
├── db/               Connection pool, transactions, withWorkspace (RLS), migration runner
├── auth/             Passwords, tokens, signup / login / refresh / logout
├── workspaces/       Workspaces, members, roles
├── documents/        Upload, complete, list, delete
├── storage/s3.ts     Pre-signed URLs, file checks, bucket CORS
├── queue/            Outbox and relay, RabbitMQ with publisher confirms
├── ai/               Gemini embeddings and chat (and fakes for tests); every call timed for /metrics;
│                     the question embedding cache
├── chat/             Search, prompt, streaming, conversations
├── rateLimit/        Token bucket (Lua script in Redis)
├── jobs/             Cleanup jobs and their runner
├── middleware/       requireAuth, requireWorkspaceRole, error handler
└── lib/              Errors, roles, logger, metrics (/metrics for Prometheus)

worker/src/docqa_worker/
├── consumer.py       RabbitMQ: jobs, retries, dead-letter queue
├── pipeline.py       The steps for one document
├── filetypes.py      Real file type from the bytes, not the name
├── parsers.py        PDF, DOCX and text → text with page numbers
├── chunker.py        Overlapping chunks (2,000 characters, 200 overlap)
├── embeddings.py     Gemini (and a fake for tests)
├── metrics.py        Numbers for Prometheus (/metrics on its own port)
├── request_id.py     The API request's ID on every log line of a job
└── db.py             All the worker's SQL

web/src/
├── api/              fetch wrapper: token in memory, one refresh at a time
├── auth/             Logged-in user, login, signup, logout
├── lib/              Stream reader, upload with progress, role rules
├── pages/            Login (with a live demo), workspaces, one workspace, members
└── components/       Library, conversation and History, Margin (sources)
```

</details>

## Roadmap

| Phase | Focus | Status |
| --- | --- | --- |
| 1. Foundations | Project setup, migrations, sign-up and login, workspaces and roles | ✅ Done |
| 2. Upload pipeline | Storage, queue, Python worker, parsing, chunking, embeddings | ✅ Done |
| 3. Ask | Search, prompt, streaming answers, citations, React app | ✅ Done |
| 4. Teams and safety | Rate limits, cleanup jobs, transactional outbox, Row-Level Security | ✅ Done |
| 5. Answer quality | Measure first, then improve (see below) | ✅ Done |
| 6. Production | Run the whole app in Docker and deploy it (see below) | In progress |

**Phase 5: answer quality**

- ✅ An **evaluation set**: questions with known answers, scored on every change, so "better" is a number, not a feeling
- ✅ **Hybrid search**: keyword search (Postgres full text) together with vector search, merged with reciprocal rank fusion
- ✅ **Reranking** (optional, `RERANK=model`): the chat model scores search's top chunks, and only the best go to the answer model. Measured and left off by default: same answers, 54% more tokens
- ✅ **Follow-up questions** rewritten into full questions before searching ("and for Pune?")
- ✅ **A relevance cutoff**, so weak matches aren't sent to the model. A raw vector-distance cutoff was tested first and rejected: in the eval, unanswerable questions had distances as good as answerable ones. The cutoff uses the reranker's score instead (when reranking is on)

**Phase 6: production**

- ✅ **Docker images** for the API, worker and web app, and one command for everything: `docker compose --profile app up -d --build`
- ✅ **CI** with GitHub Actions: on every push, type-checks, all tests, the three images, and a smoke test of the whole app (deploying comes with the AWS step)
- ✅ **Monitoring**: Prometheus and a Grafana dashboard for the API, worker and queue, nine alert rules, and one request ID across the logs of nginx, the API and the worker
- ✅ **Load tests** with k6: pretend users browse, ask and upload at the same time, with fake AI as slow as a real model
- ✅ **Caching** where the load test showed it pays off: the question's embedding, in Redis. Not database reads (already 3 to 5 ms) and not answers (they could go out of date)
- **Deploy to AWS**: managed Postgres, S3, a managed queue and containers

**Later ideas**

- More file types, and **OCR** for scanned PDFs
- **Chunk size tuning**, measured with the evaluation set
- **Harder eval questions**: at 46 of 47 the set is close to full marks, so it can't show the next gain
- Show in the web app whether each source was found **by keyword or by meaning** (both ranks are already saved)
- **Tracing** with OpenTelemetry: the timing of every step of one request, across the API and the worker

## Documentation

| Page | What's in it |
| --- | --- |
| [API reference](docs/api.md) | Every route, who can call it, the streaming events, errors and rate limits |
| [Configuration](docs/configuration.md) | Every setting in `.env`, everyday commands, local dashboards |
| [Running in Docker](docs/docker.md) | The whole app in containers: what runs where, the images, everyday commands |
| [CI](docs/ci.md) | What GitHub Actions checks on every push, the smoke test, and how to read a failure |
| [Monitoring](docs/monitoring.md) | Prometheus, Grafana, the numbers and alerts, and following one request through the logs |
| [Load testing](docs/load-testing.md) | How many people can use DocQA at once: the k6 test, load test mode, and how to find the limit |
| [Operations](docs/operations.md) | Cleanup jobs, the outbox, Row-Level Security, and how to check each one |
| [Evaluation](docs/evaluation.md) | The question set that measures answer quality, and how to run it |
| [Troubleshooting](docs/troubleshooting.md) | Common problems and their fixes |
