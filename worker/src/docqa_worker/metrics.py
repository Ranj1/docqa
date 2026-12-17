"""Numbers about the worker, for Prometheus.

Prometheus visits http://<worker>:9465/metrics every 15 seconds and saves
what it reads (the port is WORKER_METRICS_PORT). The API has the same kind
of endpoint: api/src/lib/metrics.ts explains counters, gauges and histograms.

The Python client also adds standard process numbers by itself: CPU,
memory and garbage collection.
"""

from __future__ import annotations

import logging

from prometheus_client import Counter, Gauge, Histogram, disable_created_metrics, start_http_server

log = logging.getLogger(__name__)

# By default every counter also gets a "_created" series (when it started).
# We don't use it, and it doubles the number of series Prometheus stores.
disable_created_metrics()

JOBS = Counter(
    "docqa_worker_jobs_total",
    "Jobs handled, by outcome: ready, skipped (deleted or already done), failed (the file can't be used), "
    "retried (will be tried again), gave_up (sent to the dead-letter queue), unreadable (a broken message).",
    ["outcome"],
)

JOB_SECONDS = Histogram(
    "docqa_worker_job_duration_seconds",
    "How long one job takes, from taking it off the queue to recording the result, by outcome.",
    ["outcome"],
    buckets=(0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600),
)

JOBS_IN_PROGRESS = Gauge(
    "docqa_worker_jobs_in_progress",
    "Jobs being processed right now. Each worker takes one at a time, so this is 0 or 1 per worker.",
)

STAGE_SECONDS = Histogram(
    "docqa_worker_stage_duration_seconds",
    "Time spent in each step of a document: download, parse (check, read and split into chunks), embed, save.",
    ["stage"],
    buckets=(0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120),
)

CHUNKS = Counter("docqa_worker_chunks_total", "Chunks saved, over all documents.")

EMBEDDING_RETRIES = Counter(
    "docqa_worker_embedding_retries_total",
    "Embedding calls tried again because the provider said 'too many requests' (429) or had a server error (5xx).",
    ["code"],
)


def start_metrics_server(port: int) -> None:
    """Serves /metrics from a background thread. Port 0 = off."""
    if not port:
        return
    try:
        start_http_server(port)
    except OSError as err:
        # Like the API: the numbers are useful, but not worth stopping the worker over.
        log.error("Metrics are off: could not use port %s (%s)", port, err)
        return
    log.info("Metrics on http://localhost:%s/metrics", port)
