# Load testing

A load test answers two questions: how many people can use DocQA at the same time before it gets slow or starts failing, and which part gives up first. DocQA uses [k6](https://grafana.com/docs/k6/latest/): a script of "pretend users" who browse, ask questions and upload files, all at once.

[Back to the README](../README.md)

## Run it

```bash
docker compose --profile app --profile monitoring up -d --build   # if the app isn't running yet
bash loadtest/run.sh
```

It takes about 3.5 minutes. Open the Grafana dashboard (http://localhost:3000) while it runs, to see how the app copes. At the end, k6 prints a summary.

`loadtest/run.sh` does three things:

1. Restarts the API and the worker in **load test mode** (below)
2. Runs k6 in Docker, so there is nothing to install
3. Puts the app back to normal, even if the test fails or you press Ctrl+C

## Load test mode

The settings live in [`loadtest/compose.yml`](../loadtest/compose.yml), a second Compose file that changes a few things in the normal one:

| Change | Why |
| --- | --- |
| Fake AI instead of Gemini | Gemini's free tier would run out within a minute, and the test would measure Google, not DocQA |
| ...but the fake AI waits like a real model: 0.8 s before the first word of an answer, 0.15 s per embedding | So each question holds a connection open for as long as it would in real use. An instant fake answer would make the app look faster than it is |
| Rate limits raised to 100,000 | All the pretend users come from one address (k6), so the normal limits would stop the test within seconds |
| Upload links point to `seaweedfs:8333` | k6 runs inside Docker, where the file store has that name. Uploads from the browser don't work in this mode |

Each run leaves one account behind (`loadtest-...@example.com`). Its workspace and documents are deleted at the end.

## The pretend users

[`loadtest/docqa.js`](../loadtest/docqa.js) has three kinds of users. They all go through nginx, as real users do:

| User | Each round | How many at the peak (`LOAD=10`) |
| --- | --- | --- |
| **browse** | Opens 4 pages (who am I, workspaces, documents, conversations), then waits 1–2 s | 2 × LOAD = 20 |
| **ask** | Starts a conversation, asks one of 6 questions about the sample documents, reads the whole streamed answer, then waits 3 s | LOAD = 10 |
| **upload** | Uploads a small text file, waits until it is ready, then waits 10 s | LOAD ÷ 5 = 2 |

Before they start, k6 creates one account and one workspace, and uploads three sample documents to ask about. Each kind of user takes 30 s to reach the peak, stays there for `HOLD` (2 minutes), and takes 15 s to stop.

## Pass or fail

k6 checks these "thresholds" at the end. If one is broken, it says so and the run fails:

| Threshold | Meaning |
| --- | --- |
| `http_req_failed` rate < 1% | Almost every request works |
| `checks` rate > 99% | Almost every answer is complete and every document gets ready |
| browse `http_req_duration` p95 < 500 ms | 95% of page loads take under half a second |
| `ask_duration` p95 < 8 s | 95% of whole answers arrive within 8 seconds |
| `upload_to_ready` p95 < 30 s | 95% of documents are ready within 30 seconds of the upload |

## Settings

```bash
LOAD=30 bash loadtest/run.sh             # 30 question users, 60 browsing, 6 uploading
HOLD=5m bash loadtest/run.sh             # stay at the peak for 5 minutes
SCENARIOS=ask bash loadtest/run.sh       # only question users (also: browse, upload)
WORKERS=3 bash loadtest/run.sh           # 3 workers instead of 1
```

Keep a run under 15 minutes: the pretend users share one login, and its access token expires after 15 minutes.

## Reading the results

In the k6 summary, look at:

- **The thresholds**, near the top: each with ✓ or ✗ and the measured value
- **`http_req_duration`**: time per request. `med` is the middle value, `p(95)` what the slowest 1 in 20 saw
- **`ask_duration`** and **`upload_to_ready`**: the two measures that matter most to users
- **`http_req_failed`**: the share of requests that failed
- **`iterations`**: how many rounds the users finished. More is better at the same load

On the dashboard, the same minutes show what happened inside the app: requests per second, response time per route, how long users waited for the first words, documents waiting in the queue, database connections, CPU and the API's event loop delay.

## Finding the limit

Run it a few times with more users each time, for example `LOAD=10`, then `30`, `60`, `100`, until a threshold breaks. Then look at the dashboard for the first thing that went wrong:

| What you see | What it means | What helps |
| --- | --- | --- |
| API CPU near 1 core, and event loop delay going up | One Node.js process uses one CPU core, and it is full | Less work per request (caching), or more API processes |
| Database connections "waiting" above 0 | Requests wait for a free connection from the pool | A bigger pool (`DB_POOL_MAX`), or faster queries |
| "Documents waiting" keeps growing | Uploads arrive faster than the worker processes them | More workers: `WORKERS=3` |
| 5xx errors | Something failed | The API's logs (search by request ID) |

The first thing to go wrong is the bottleneck: fix that one, then measure again.

## Choices behind it

- **k6.** A standard load testing tool. The script is JavaScript, it runs in Docker, and its thresholds make a run pass or fail like a test.
- **Through nginx, like real users.** Measuring the API directly would skip a part that real traffic goes through.
- **Fake AI with a realistic delay.** The test measures DocQA's own limits (Node.js, Postgres, the queue, the worker), without spending money or free-tier quota.
- **Mixed users at the same time.** Real use is a mix: some people browse while others ask and upload. Each kind can also run alone with `SCENARIOS`.
- **CI runs a short one too** (2 question users for 20 seconds), only to prove the script still works as the app changes. A shared CI machine is no place to measure speed.

## Results

The first measurements come next, and they decide which caching is worth adding.
