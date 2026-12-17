# Running in Docker

One command runs the whole app in containers, the way it would run on a server: the web app, the API, the worker, and the services they need.

[Back to the README](../README.md)

## Run it

Copy the example settings, then add `JWT_ACCESS_SECRET` and `GEMINI_API_KEY` to `.env`:

```bash
cp .env.example .env
```

Start everything, then check the containers. Wait until `api` shows "healthy":

```bash
docker compose --profile app up -d --build
docker compose --profile app ps
```

Open http://localhost:8080, create an account and upload a file from `api/samples/`.

Or let the smoke test do that for you, in a few seconds:

```bash
node scripts/smoke-test.mjs
```

It signs up, uploads a sample file, waits for the worker, asks a question and checks that the answer cites a source, all through http://localhost:8080. Then it deletes the workspace it made. CI runs the same test on every push (see [CI](ci.md)).

The first build downloads the base images and every package, so it takes a few minutes. After that, Docker reuses what hasn't changed: a code change rebuilds in seconds.

To watch the app with Prometheus and Grafana, add `--profile monitoring` and open http://localhost:3000 (see [Monitoring](monitoring.md)):

```bash
docker compose --profile app --profile monitoring up -d --build
```

Without `--profile app`, `docker compose up -d` starts only the services, for [development](../README.md#quick-start).

## What runs where

| Service | Built from | What it does | Address |
| --- | --- | --- | --- |
| `web` | `web/Dockerfile` | nginx serves the React app and passes `/api` to the API | http://localhost:8080 |
| `api` | `api/Dockerfile` | The API, cleanup jobs and outbox relay | Inside Docker only (`api:4000`), reached through `web` |
| `migrate` | the API image | Applies new database migrations, then exits | – |
| `worker` | `worker/Dockerfile` | Turns uploaded files into chunks and vectors | – |
| `postgres`, `rabbitmq`, `seaweedfs`, `redis` | public images | The same services as in development | The same localhost ports |
| `prometheus` (`--profile monitoring`) | public image | Reads `/metrics` from the API, the worker and RabbitMQ every 15 s, and checks the alert rules | http://localhost:9090 |
| `grafana` (`--profile monitoring`) | public image | The DocQA dashboard | http://localhost:3000 |

They start in this order, each waiting for the step before it:

1. Postgres, RabbitMQ and Redis start and pass their health checks.
2. `migrate` applies new migrations and exits. If it fails, nothing else starts, so new code never runs on an old schema.
3. `api` and `worker` start. The API is healthy once `/health/ready` can reach the database.
4. `web` starts once the API is healthy.

## What is different inside Docker

- **Addresses.** Containers find each other by service name (`postgres`, `rabbitmq`), not `localhost`. `docker-compose.yml` sets those addresses for the app. The localhost ones in `.env` stay as they are for development.
- **Upload links.** The browser uploads files straight to the file store, so the link must use an address the browser can reach: `localhost:8333`, not `seaweedfs:8333`. The link's signature covers the address, so the API signs it for `S3_PUBLIC_ENDPOINT`.
- **The login cookie.** `NODE_ENV=production` makes the refresh-token cookie HTTPS-only. This stack runs on plain http://localhost, so it sets `COOKIE_SECURE=false`. On a real server behind HTTPS, leave that setting out.
- **One site.** nginx serves the React files and passes `/api` to the API, as Vite's proxy does in development. So there's no CORS setup, the cookie works, and streamed answers pass straight through.
- **nginx reuses its connections to the API** (`keepalive`). Opening a new one for every request ran out of local ports at about 470 requests a second (found by the [load test](load-testing.md#results)). nginx also restarts when the API container is replaced, because it looks up the API's address only when it starts.
- **The same data as development.** The app uses the same Postgres, SeaweedFS and Redis containers and data. The bucket allows uploads from both web addresses (`WEB_ORIGIN`), so you can switch between the two.

## How the images are built

| Image | Build stages | The final image holds | Runs as |
| --- | --- | --- | --- |
| API | `npm ci` and `tsc`, then `npm ci --omit=dev` separately | Node, production packages, `dist/`, `migrations/` | `node` |
| Worker | `uv sync` from `uv.lock` | Python and the `.venv` | `worker` |
| Web | type-check and `vite build` | nginx, the built files, `nginx.conf` | nginx's own user |

The choices behind them:

- **Multi-stage builds.** Compilers and dev tools stay in the build stage. The API's packages in the final image are 76 MB instead of 199 MB, with no TypeScript, Vitest or tsx.
- **Packages before code.** Each Dockerfile copies the lock file and installs packages before copying the code. A code change reuses the cached install layer.
- **Only the files the image needs.** Each `.dockerignore` lists what to send, not what to skip, so `.env`, `node_modules` and test data can never end up in an image by accident.
- **No secrets in images.** Settings come from `.env` when a container starts (`env_file`), never at build time. The same image works with any settings.
- **Not root.** Every image runs as a normal user, so a bug in the app can't change the container.
- **Readable files, whatever the computer.** `COPY` keeps each file's permissions from the computer that builds the image. A file that is private there (`rw-------`) would be unreadable for the app's normal user. So the Dockerfiles make the files they copy straight in readable: `chmod -R a+rX` in the API image and `COPY --chmod=644` for nginx's config (nginx's image already runs as a normal user, so it can't run `chmod`).
- **Clean shutdown.** The API starts with `node dist/server.js`, not `npm start`, because npm doesn't pass Docker's stop signal on. The API then finishes running requests (up to 15 s), and the worker finishes its current document (up to 60 s).

## Everyday commands

| Command | What it does |
| --- | --- |
| `docker compose --profile app up -d --build` | Build what changed and start everything |
| `docker compose --profile app ps` | What is running, and whether it's healthy |
| `node scripts/smoke-test.mjs` | Check the running app end to end (upload, processing, an answer with a source) |
| `docker compose --profile app logs -f api worker` | Follow the logs (the API's are JSON lines, ready for log tools) |
| `docker compose --profile app logs web api worker \| grep <request ID>` | Every log line of one request, from nginx to the worker (see [Monitoring](monitoring.md#follow-one-request)) |
| `node scripts/check-monitoring.mjs` | With `--profile monitoring`: check that Prometheus reads everything and Grafana shows the dashboard |
| `bash loadtest/run.sh` | Load test: pretend users browse, ask and upload at once, then the app goes back to normal (see [Load testing](load-testing.md)) |
| `docker compose --profile app up -d --build api` | Rebuild and restart only the API |
| `docker compose --profile app exec api node dist/jobs/cli.js --once` | Run the cleanup jobs once now |
| `docker compose --profile app stop api worker web` | Stop the app, keep the services running for development |
| `docker compose --profile app down` | Stop and remove every container (data is kept) |

## When something goes wrong

| Problem | What to check |
| --- | --- |
| `api` stays "unhealthy", so `web` doesn't start | `docker compose --profile app logs api`. A missing setting prints "Invalid environment settings" and its name |
| Nothing starts after `migrate` | `docker compose --profile app logs migrate` shows which migration failed. `EACCES: permission denied` means the app's user can't read a copied file: see "Readable files" above |
| Port 8080 is already in use | Set `WEB_PORT=8081` in `.env`, then open http://localhost:8081 |
| An upload stays "uploading" | The browser couldn't reach http://localhost:8333. Check that `seaweedfs` is running, and look for the failed PUT in the browser's console |
| Your code change doesn't show | Add `--build`; without it Docker reuses the old image |
