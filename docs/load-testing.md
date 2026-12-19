# Load testing

A load test answers two questions: how many people can use DocQA at the same time before it gets slow or starts failing, and which part gives up first. DocQA uses [k6](https://grafana.com/docs/k6/latest/): a script of "pretend users" who browse, ask questions and upload files, all at once.

[Back to the README](../README.md)

## Run it

If the app isn't running yet, start it with monitoring:

```bash
docker compose --profile app --profile monitoring up -d --build
```

Then run the test:

```bash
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

Put a setting in front of the command. You can use more than one, for example `LOAD=100 WORKERS=3 bash loadtest/run.sh`.

| Command | What it changes |
| --- | --- |
| `LOAD=30 bash loadtest/run.sh` | 30 question users, 60 browsing, 6 uploading |
| `HOLD=5m bash loadtest/run.sh` | Stay at the peak for 5 minutes |
| `SCENARIOS=ask bash loadtest/run.sh` | Only question users (also: `browse`, `upload`) |
| `WORKERS=3 bash loadtest/run.sh` | 3 workers instead of 1 |
| `EMBEDDING_CACHE_TTL_SECONDS=0 bash loadtest/run.sh` | Without the question embedding cache, to compare (see [Caching](#caching)) |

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

Measured on a MacBook Air (Apple silicon) with Docker Desktop, 1 worker, `HOLD=2m`.

### The first runs

| `LOAD` (all pretend users) | Requests/s | Whole answer p95 | Page load p95 | Upload to ready p95 | Failed requests |
| --- | --- | --- | --- | --- | --- |
| 10 (32) | 48 | 1.49 s | 4.6 ms | 1.0 s | 0% |
| 30 (96) | 145 | 1.48 s | 3.1 ms | 1.0 s | 0% |
| 60 (192) | 287 | 1.47 s | 3.0 ms | 1.0 s | 0% |
| 100 (320) | 478 | 1.47 s | 3.7 ms | 4.0 s | **21%** |

Nothing got slower as the load grew: an answer took 1.2 s on average at every level, and about 1 s of that is the pretend model. DocQA's own work per request is a few milliseconds. Then, at 100, one request in five failed.

### What broke, and why

All 18,052 failures were `502 Bad Gateway` from nginx, with one message in nginx's log: `connect() to 172.20.0.6:4000 failed (99: Address not available)`. The API never saw these requests. It had no errors at all, its event loop delay stayed under 23 ms, and no request waited for a database connection.

nginx opened a **new connection to the API for every request**, and closed it after the answer. A closed connection keeps its local port busy for 60 seconds (TCP's TIME_WAIT state, which stops a late packet from the old connection being mixed into a new one). Linux has about 28,000 such ports (32768 to 60999), so nginx could open at most about 28,000 ÷ 60 ≈ **470 new connections a second**. The test sent 478 requests a second. Requests that found no free port got a 502 straight away, which is why the failures were instant.

### The fix

nginx now **keeps its connections to the API open and reuses them** (`keepalive` in [web/nginx.conf](../web/nginx.conf)). It closes an idle one after 4 seconds, just before Node.js would (5 seconds), so nginx never sends a request on a connection that the API is closing.

Checked locally with 50 users sending requests as fast as they could for 10 seconds: before the change, 13,314 ports were left in TIME_WAIT; after it, 50 were, with 14 connections reused for everything. nginx also handled twice as many requests a second.

While looking into it, a second problem turned up: nginx looks up the API's address only when it starts, and a replaced API container can get a new address. Compose now restarts nginx whenever the API container is replaced (`restart: true`).

### After the fix

| `LOAD` (all pretend users) | Workers | Requests/s | Whole answer p95 | Page load p95 | Upload to ready p95 | Failed requests |
| --- | --- | --- | --- | --- | --- | --- |
| 100 (320) | 1 | 478 | 1.47 s | 3.3 ms | 1.0 s | 0% of 84,179 |
| 150 (480) | 3 | 719 | 1.47 s | 5.1 ms | 1.0 s | 0% of 126,293 |

The same load that failed one request in five now has no failures at all, and 50% more load still has none. The slower uploads of the first run at 100 (4.0 s) went away too, with the same single worker. The run at 150 used 3 workers, so it doesn't show whether one worker would have kept up there.

What this shows:

- **DocQA's own work is not the limit at this size.** At 720 requests a second, page loads still take about 5 ms, and a whole answer takes the same 1.47 s as at 10 users. That time is almost all the pretend model.
- **The limit was in the setup, not the code.** The only failure came from how nginx connected to the API. Without a load test, it would have shown up first in production, as random 502s on a busy day.
- **These numbers come from one laptop**, where k6, the app and all the services share the same CPU. A small cloud server, like the free one used for the AWS deploy, has much less CPU and memory than this laptop, so its numbers would be lower. And with the real Gemini model, the limit would be Gemini's own rate limits long before DocQA's.

### Caching

The results above show where the time goes: pages take 3 to 5 ms, and almost all of an answer's time is the AI model. So DocQA caches only one thing: the question's **embedding** (the numbers that search compares), in Redis, per workspace. The same question asked again in the workspace skips the embedding call. Database reads aren't cached (they are already fast, and a cache could show old data), and neither are answers (they depend on the documents and the conversation, so a saved one could be wrong). [Operations](operations.md#question-embedding-cache) has the details.

Measured on one machine, with one user asking the 6 questions three times in a row, and the load test's fake model (0.15 s per embedding, 0.8 s before the first word of an answer):

| | First time (6 questions) | Asked again (12 questions) | Embedding calls (18 questions) |
| --- | --- | --- | --- |
| Cache off | 1.25 s | 1.25 s | 18 |
| Cache on | 1.25 s | 1.10 s | 6 |

Each repeated question was 0.15 s faster: exactly the embedding call it skipped. With Gemini, it saves the time of one real embedding call (on the dashboard: "Where the time goes", AI: question), and one call less against the free tier's limits. Questions asked for the first time don't get faster.

The full load test at `LOAD=30` (96 pretend users, 2 minutes at the peak), once with the cache off and once with it on:

| | Requests/s | Whole answer: average | Median | p95 | Page load p95 | Upload to ready p95 | Failed requests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Cache off | 145 | 1.24 s | 1.21 s | 1.48 s | 3.5 ms | 1.0 s | 0% of 25,133 |
| Cache on | 146 | 1.09 s | 1.06 s | 1.33 s | 4.2 ms | 1.0 s | 0% of 25,281 |

Answers were 0.15 s faster on average, at the median and at p95: the same saving as above. Pages and uploads stayed the same, because the cache only changes questions.

This is the best case. The question users pick from the same 6 questions, so after the first few seconds almost every question is found in the cache. Real users repeat questions less often, so the real gain is smaller. To run the comparison again:

```bash
EMBEDDING_CACHE_TTL_SECONDS=0 LOAD=30 bash loadtest/run.sh
```

```bash
LOAD=30 bash loadtest/run.sh
```

### Redis down

Checking the cache with Redis stopped turned up another problem: every rate-limited request **waited 1 second for Redis** before going through, so an answer took 2.25 s instead of 1.25 s. The rate limits "failed open" as planned, but slowly. The API now waits for Redis only at start-up. With Redis stopped, answers take 1.25 s again, and the cache and the rate limits both come back by themselves when Redis does.
