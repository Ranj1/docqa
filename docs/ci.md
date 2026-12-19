# CI

GitHub Actions checks every push to `main` and every pull request. The workflow is [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

[Back to the README](../README.md)

## What runs

Four jobs run side by side, each on a fresh Linux machine:

| Job | What it checks |
| --- | --- |
| **API tests** | Type-check, then the 182 API tests against real Postgres, RabbitMQ, Redis and SeaweedFS |
| **Worker tests** | The 46 worker tests, against the same services |
| **Web app build** | Type-check and build the React app |
| **Docker images, smoke test and monitoring** | Build the three images, start the whole app with Prometheus and Grafana the way `docker compose --profile app --profile monitoring up -d` does on a laptop, run the smoke test through nginx, check that the monitoring sees it all, then run a short load test |

A green tick on a commit means all four passed. If any job fails, the run is red, and GitHub emails you (that's the default setting).

It skips pushes that change only `README.md` or `docs/`. A newer push to the same branch cancels the run that is still going. To run it by hand, open the **Actions** tab, choose **CI**, then **Run workflow**.

## No secrets needed

- **Fake AI providers.** `EMBEDDING_PROVIDER=fake` and `CHAT_PROVIDER=fake`, so CI never calls Gemini and needs no API key.
- **A new login secret every run.** `.github/scripts/make-ci-env.sh` copies `.env.example` to `.env`, then sets a random `JWT_ACCESS_SECRET`.
- **Services in Docker.** Postgres, RabbitMQ, Redis and SeaweedFS start from this repo's `docker-compose.yml`, so nothing outside the machine is used.
- **Read-only.** The workflow can only read the code (`permissions: contents: read`). It can't push, comment or publish.

Because CI starts from `.env.example`, it also checks that file: a setting the app needs but `.env.example` lacks makes CI fail.

## The smoke test

[`scripts/smoke-test.mjs`](../scripts/smoke-test.mjs) uses the running app the way a person does, through the web address only:

1. The web page loads, nginx passes `/api` to the API with a request ID, and `/metrics` is not public
2. Sign up as a new person and make a workspace
3. Upload `api/samples/expense-policy-sample.pdf` straight to the file store with a signed link
4. Wait until the worker has processed it
5. Ask "What is the hotel limit per night in Pune?" and check that the streamed answer cites a source
6. Delete the workspace it made

The unit tests check each part on its own. The smoke test checks that the parts work together once they're packed into images: nginx's proxy rules, the container addresses in `docker-compose.yml`, the settings the images get, and whether each image can read its own files. Unit tests can't catch any of these.

Run it on your laptop after `docker compose --profile app up -d`:

```bash
node scripts/smoke-test.mjs
```

It needs Node 22 or newer and no packages. With the Gemini providers in your `.env`, it makes a few real Gemini calls; the sample file is made up, so that's fine on the free tier.

## The monitoring check

After the smoke test, [`scripts/check-monitoring.mjs`](../scripts/check-monitoring.mjs) checks that the monitoring saw it:

1. Prometheus reads the API, the worker, RabbitMQ and itself, and every target is "up"
2. The alert rules load and run without errors
3. The API's, worker's and RabbitMQ's own numbers are in Prometheus
4. Every query on the Grafana dashboard runs in Prometheus, so no panel shows an error
5. Grafana is up, shows the DocQA dashboard without a login, and gets data from Prometheus

See [Monitoring](monitoring.md) for what the numbers and alerts mean.

## Choices behind it

- **The same `docker-compose.yml` as on a laptop.** CI and development start the services the same way, so they can't drift apart.
- **Real services, not mocks.** The tests talk to real Postgres, RabbitMQ, Redis and S3, as they do locally.
- **Lock files are the rule.** `npm ci` and `uv sync --locked` install exactly what the lock files say, and fail if a lock file is out of date. They never change it.
- **The same versions as the images.** Node 22, Python 3.13 and uv 0.13.10.
- **Caches.** npm's and uv's downloads are kept between runs, keyed on the lock files. A new lock file starts a new cache.
- **Wait for real readiness.** Right after it starts, SeaweedFS can answer but still refuse files for a few seconds. So CI waits until a test upload works (`.github/scripts/wait-for-s3.sh`), not just until the port opens.
- **Logs only on failure.** When a step fails, the last step of the job prints the service or app logs, so the cause is on the same page.

## When a run fails

Open the **Actions** tab, click the red run, then the red job. The failed step is open, and the last step shows the logs.

| Failed step | What to do |
| --- | --- |
| **Install packages** (`npm ci`) | `package-lock.json` doesn't match `package.json`. Run `npm install` in that folder and commit the lock file |
| **Install the worker's packages** (`uv sync --locked`) | `uv.lock` doesn't match `pyproject.toml`. Run `uv lock` in `worker/` and commit it |
| **Make .env for CI** | A setting it changes was renamed or removed in `.env.example` |
| **Wait for the file store** | SeaweedFS didn't start. The logs at the end show why |
| **Type-check** or **Run the tests** | Run the same command on your laptop: `npm run typecheck`, `npm test` or `uv run pytest` |
| **Build the images** | Run `docker compose --profile app build` on your laptop |
| **Smoke test** | The output names the step that failed. "Show the app's logs" shows the API's and the worker's side |
| **Check monitoring** | The output says which part failed: a target that is down (with Prometheus' own error), an alert rule or dashboard query with an error, or Grafana. "Show the app's logs" includes Prometheus and Grafana |
| **Short load test** | k6's summary shows which check or threshold failed. It runs only 2 question users for 20 seconds, to prove the [load test](load-testing.md) still works, not to measure speed |

## Run the same checks on your laptop

```bash
cd api && npm run typecheck && npm test && cd ..
cd worker && uv run pytest && cd ..
cd web && npm run build && cd ..
docker compose --profile app --profile monitoring up -d --build
node scripts/smoke-test.mjs && node scripts/check-monitoring.mjs
```

## Next

When the app is deployed to AWS, a **deploy** job will run after all four jobs pass: it will push the images to a registry and roll them out. Until then, CI only checks.
