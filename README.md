# DocQA

Teams upload documents, ask questions, and get answers taken only from those documents, with sources.

Built in phases. Each phase works end to end before the next starts.

| Phase | What | Status |
| --- | --- | --- |
| 1. Foundations | Project setup, Postgres, migrations, sign-up and login, workspaces and roles | Done |
| 2. Upload pipeline | File storage, queue, Python worker, parsing, chunking, embeddings | Done |
| 3. Ask | Search, prompt, streaming answers, citations, React UI | Next |
| 4. Teams and safety | Row-Level Security, rate limits, file checks, cleanup jobs | |
| 5. Answer quality | Evals, hybrid search, reranking, more file types, OCR | |
| 6. Production | Caching, monitoring, load tests, CI/CD, AWS | |

## How an upload works

```
Browser ──1. "I want to upload report.pdf"──> API ──> documents row (status: uploading)
        <──── pre-signed upload URL ────────
Browser ──2. PUT the file bytes ────────────> S3 (SeaweedFS locally)
Browser ──3. "done" ────────────────────────> API ──checks S3──> status: queued
                                               └──> job ──> RabbitMQ ──> Python worker
Worker: download -> check real file type -> read text -> split into chunks
        -> embeddings (Gemini) -> save chunks + vectors -> status: ready
```

The API never handles the file's bytes. The worker retries temporary failures (after 10 s, 1 min, 5 min); after that the job goes to a dead-letter queue.

## What you need

- **Docker Desktop**, running
- **Node.js 22 or newer** (`node -v`)
- **uv**, the Python package manager (`uv --version`). Install with `brew install uv` or `curl -LsSf https://astral.sh/uv/install.sh | sh`
- About **3 GB of free disk** for the Docker images and the Python environment
- A free **Gemini API key** from https://aistudio.google.com/apikey

## First-time setup

```bash
# 1. Create your .env file from the example
cp .env.example .env

# 2. In .env: paste a token secret after JWT_ACCESS_SECRET= (make one with the line below)
#    and your Gemini key after GEMINI_API_KEY=
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

# 3. Start Postgres, RabbitMQ and SeaweedFS (file storage)
docker compose up -d postgres rabbitmq seaweedfs

# 4. API: install packages, set up both databases, run the tests
cd api
npm install
npm run migrate        # dev database
npm run migrate:test   # test database
npm test               # 58 tests

# 5. Worker: install packages and run the tests
cd ../worker
uv sync
uv run pytest          # 36 tests

# 6. Start both, each in its own terminal
cd api && npm run dev              # terminal 1: http://localhost:4000
cd worker && uv run docqa-worker   # terminal 2
```

Check the API with `curl localhost:4000/health/ready`. To try requests by hand, open `api/requests.http` in VS Code with the REST Client extension: steps 9 to 14 upload a sample file and watch it become `ready`.

Useful pages while it runs:

- RabbitMQ: http://localhost:15672 (user `docqa`, password `docqa`): queues, waiting jobs, the dead-letter queue
- SeaweedFS file browser: http://localhost:8888, under `buckets/docqa-documents`

## Everyday commands

In the `api` folder:

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when code changes |
| `npm test` | Run all API tests (needs Postgres, RabbitMQ and SeaweedFS running) |
| `npm run typecheck` | Check TypeScript types without building |
| `npm run migrate` | Apply new migrations to the dev database |
| `npm run build` then `npm start` | Build and run the production version |

In the `worker` folder:

| Command | What it does |
| --- | --- |
| `uv run docqa-worker` | Start the worker. Ctrl+C finishes the current job, then stops |
| `uv run pytest` | Run all worker tests |
| `EMBEDDING_PROVIDER=fake uv run docqa-worker` | Run without Gemini (meaningless vectors, for offline testing) |

From the project root:

| Command | What it does |
| --- | --- |
| `docker compose up -d postgres rabbitmq seaweedfs` | Start what Phase 2 needs |
| `docker compose ps` | See what is running |
| `docker compose down` | Stop everything (data is kept) |
| `docker compose down -v` | Stop everything and **delete all data** |

## API

All routes start with `/api/v1`. Routes with a role need `Authorization: Bearer <accessToken>`.

| Method | Path | What it does | Who can |
| --- | --- | --- | --- |
| POST | /auth/signup | Create an account; returns an access token and sets a refresh cookie | Anyone |
| POST | /auth/login | Log in; same response as signup | Anyone |
| POST | /auth/refresh | Swap the refresh cookie for a new access token and a new cookie | Has refresh cookie |
| POST | /auth/logout | End the session and clear the cookie | Anyone |
| GET | /auth/me | The logged-in user | Logged in |
| POST | /workspaces | Create a workspace; you become its owner | Logged in |
| GET | /workspaces | List my workspaces with my role in each | Logged in |
| GET | /workspaces/:wid | One workspace | Viewer and above |
| GET | /workspaces/:wid/members | List members | Viewer and above |
| POST | /workspaces/:wid/members | Add a registered user by email | Admin and above |
| PATCH | /workspaces/:wid/members/:uid | Change a member's role | Admin and above |
| DELETE | /workspaces/:wid/members/:uid | Remove a member, or leave (your own id) | Admin and above; anyone to leave |
| POST | /workspaces/:wid/documents | Start an upload: creates the document, returns a pre-signed URL | Member and above |
| POST | /workspaces/:wid/documents/:did/complete | Finish an upload: checks S3, queues processing | The uploader, admin, owner |
| GET | /workspaces/:wid/documents | List documents with their status, newest first | Viewer and above |
| GET | /workspaces/:wid/documents/:did | One document and its status | Viewer and above |
| DELETE | /workspaces/:wid/documents/:did | Delete the document, its chunks and its file | The uploader, admin, owner |

**Rules:**

- You can only give, change or remove a role lower than your own. The owner can't leave.
- One user can't create two workspaces with the same name (letter case ignored).
- Uploads: PDF, DOCX, TXT and MD, up to 50 MB (`MAX_UPLOAD_MB`).
- Document status: `uploading` -> `queued` -> `processing` -> `ready`, or `failed` with an `errorMessage` that says why.

**Errors** always look like this:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Some fields are not valid.", "details": [] } }
```

## Project layout

```
docqa/
├── docker-compose.yml        Postgres (pgvector), RabbitMQ, SeaweedFS (S3), Redis
├── .env.example              All settings, with safe defaults
├── infra/
│   ├── postgres/init/        Creates the test database on first start
│   └── seaweedfs/s3.json     Local S3 access keys (development only)
├── api/                      Node.js + TypeScript + Express
│   ├── migrations/           Plain SQL, applied in name order
│   ├── requests.http         Sample requests for VS Code REST Client
│   ├── samples/              A sample file to upload
│   ├── src/
│   │   ├── app.ts            Builds the Express app (used by tests too)
│   │   ├── server.ts         Starts it; graceful shutdown
│   │   ├── config/env.ts     Reads and checks settings at startup
│   │   ├── db/               Connection pool, transactions, migration runner
│   │   ├── auth/             Passwords, tokens, signup/login/refresh/logout
│   │   ├── workspaces/       Workspaces, members, roles
│   │   ├── documents/        Upload, complete, list, delete
│   │   ├── storage/s3.ts     Pre-signed URLs, file checks
│   │   ├── queue/            Sends jobs to RabbitMQ (with confirms)
│   │   ├── middleware/       requireAuth, requireWorkspaceRole, error handler
│   │   └── lib/              Errors, roles, logger
│   └── test/                 Integration tests against real services
└── worker/                   Python: turns uploaded files into searchable chunks
    ├── pyproject.toml        Packages (managed with uv)
    ├── src/docqa_worker/
    │   ├── __main__.py       Start-up and Ctrl+C handling
    │   ├── config.py         Reads and checks settings at startup
    │   ├── consumer.py       RabbitMQ: jobs, retries, dead-letter queue
    │   ├── pipeline.py       The steps for one document
    │   ├── filetypes.py      Real file type from the bytes
    │   ├── parsers.py        PDF, DOCX and text -> text with page numbers
    │   ├── chunker.py        Overlapping chunks, page ranges
    │   ├── embeddings.py     Gemini (and a fake for tests)
    │   ├── storage.py        Reads files from S3
    │   └── db.py             All the worker's SQL
    └── tests/                Unit tests + integration tests
```

## If something goes wrong

- **"port is already allocated" or the API can't log in to Postgres:** another Postgres (for example one installed with pgAdmin) is already using port 5432. In `.env`, set `POSTGRES_PORT=5433` and change `5432` to `5433` in both `DATABASE_URL` and `TEST_DATABASE_URL`. Then run `docker compose up -d postgres` again.
- **"Invalid environment settings" or "Invalid worker settings":** a value in `.env` is missing or wrong; the message names it. Both the API and the worker check every setting at startup.
- **"GEMINI_API_KEY is empty":** add your key to `.env`, or run the worker with `EMBEDDING_PROVIDER=fake`.
- **A document stays `queued`:** the worker isn't running, or can't reach RabbitMQ. Start it with `uv run docqa-worker` and watch its log.
- **A document is `failed`:** read its `errorMessage`. File problems (damaged, password-protected, scanned PDF, wrong type) fail at once. Temporary problems are retried 3 times first; the job is then kept in the `ingest.jobs.dead` queue (see the RabbitMQ page).
- **Uploads fail with a connection error:** SeaweedFS isn't running (`docker compose up -d seaweedfs`), or another program uses port 8333 or 8888.
- **Tests fail with `database "docqa_test" does not exist`:** the test database is created only when the Postgres volume is first made. Run `docker compose exec postgres createdb -U docqa docqa_test`, then `npm run migrate:test`.
- **"Migration ... was changed after it was applied":** never edit a migration that already ran. Put the change in a new file.

`.env` is in `.gitignore`, so your secrets stay out of Git. Run `git status` before every commit to check.
