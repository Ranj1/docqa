# DocQA

Teams upload documents, ask questions, and get answers taken only from those documents, with sources.

Built in phases. Each phase works end to end before the next starts.

| Phase | What | Status |
| --- | --- | --- |
| 1. Foundations | Project setup, Postgres, migrations, sign-up and login, workspaces and roles | Done |
| 2. Upload pipeline | File storage, queue, Python worker, parsing, chunking, embeddings | Next |
| 3. Ask | Search, prompt, streaming answers, citations, React UI | |
| 4. Teams and safety | Row-Level Security, rate limits, file checks, cleanup jobs | |
| 5. Answer quality | Evals, hybrid search, reranking, more file types, OCR | |
| 6. Production | Caching, monitoring, load tests, CI/CD, AWS | |

## What you need

- **Docker Desktop**, running
- **Node.js 22 or newer** (`node -v`)
- About **2 GB of free disk** for the Docker images

## First-time setup

```bash
# 1. Create your .env file from the example
cp .env.example .env

# 2. Make a secret for signing tokens, and paste it after JWT_ACCESS_SECRET= in .env
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" 

# 3. Start Postgres (Phase 1 only needs Postgres)
docker compose up -d postgres

# 4. Install packages and set up both databases
cd api
npm install
npm run migrate        # dev database
npm run migrate:test   # test database

# 5. Run the tests (41 tests, about 10 seconds)
npm test

# 6. Start the API (restarts on every code change)
npm run dev
```

The API runs at http://localhost:4000. Check it with `curl localhost:4000/health/ready`.

To try requests by hand, open `api/requests.http` in VS Code with the REST Client extension.

## Everyday commands

Run these inside the `api` folder.

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API and restart it when code changes |
| `npm test` | Run all tests against the test database |
| `npm run typecheck` | Check TypeScript types without building |
| `npm run migrate` | Apply new migrations to the dev database |
| `npm run build` then `npm start` | Build and run the production version |

From the project root:

| Command | What it does |
| --- | --- |
| `docker compose up -d postgres` | Start Postgres in the background |
| `docker compose ps` | See what is running |
| `docker compose down` | Stop everything (data is kept) |
| `docker compose down -v` | Stop everything and **delete all data** |

## API (Phase 1)

All routes start with `/api/v1`. Routes marked with a role need `Authorization: Bearer <accessToken>`.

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

**Role rule:** you can only give, change or remove a role lower than your own. The owner can't leave.

**Errors** always look like this:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Some fields are not valid.", "details": [] } }
```

## Project layout

```
docqa/
├── docker-compose.yml        Postgres (pgvector), RabbitMQ, Redis
├── .env.example              All settings, with safe defaults
├── infra/postgres/init/      Creates the test database on first start
└── api/                      Node.js + TypeScript + Express
    ├── migrations/           Plain SQL, applied in name order
    ├── requests.http         Sample requests for VS Code REST Client
    ├── src/
    │   ├── app.ts            Builds the Express app (used by tests too)
    │   ├── server.ts         Starts it; graceful shutdown
    │   ├── config/env.ts     Reads and checks settings at startup
    │   ├── db/               Connection pool, transactions, migration runner
    │   ├── auth/             Passwords, tokens, signup/login/refresh/logout
    │   ├── workspaces/       Workspaces, members, roles
    │   ├── middleware/       requireAuth, requireWorkspaceRole, error handler
    │   └── lib/              Errors, roles, logger
    └── test/                 Integration tests against a real Postgres
```

## If something goes wrong

- **"port is already allocated" or the API can't log in to Postgres:** another Postgres (for example one installed with pgAdmin) is already using port 5432. In `.env`, set `POSTGRES_PORT=5433` and change `5432` to `5433` in both `DATABASE_URL` and `TEST_DATABASE_URL`. Then run `docker compose up -d postgres` again.
- **"Invalid environment settings: JWT_ACCESS_SECRET":** step 2 of the setup was skipped. The API checks every setting at startup and stops if one is wrong.
- **Tests fail with `database "docqa_test" does not exist`:** the test database is created only when the Postgres volume is first made. Run `docker compose exec postgres createdb -U docqa docqa_test`, then `npm run migrate:test`.
- **"Migration ... was changed after it was applied":** never edit a migration that already ran. Put the change in a new file, for example `004_add_column.sql`.

## Save it to Git

```bash
git init
git add .
git commit -m "Phase 1: foundations"
```

`.env` is in `.gitignore`, so your secrets stay out of Git.
