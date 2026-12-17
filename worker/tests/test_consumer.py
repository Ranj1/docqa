"""The worker reading real jobs from RabbitMQ: success, retries, dead-letter and shutdown.

Retry delays are 1 second in tests (see conftest), so a full retry run takes ~2 s.
"""

import asyncio
import json
import logging
import time

import aio_pika
import pytest
from conftest import document_row
from prometheus_client import REGISTRY

from docqa_worker.consumer import Worker, dead_queue_name, declare_queues, retry_queue_name
from docqa_worker.db import Repository
from docqa_worker.embeddings import HashingEmbedder
from docqa_worker.pipeline import Pipeline
from docqa_worker.request_id import RequestIdFilter
from docqa_worker.storage import FileStorage


class FlakyEmbedder(HashingEmbedder):
    """Fails the first `failures` calls, then works."""

    def __init__(self, failures: int) -> None:
        super().__init__()
        self.failures = failures

    def embed_documents(self, texts):
        if self.failures > 0:
            self.failures -= 1
            raise TimeoutError("embedding service timed out")
        return super().embed_documents(texts)


class SlowEmbedder(HashingEmbedder):
    def embed_documents(self, texts):
        time.sleep(1.5)
        return super().embed_documents(texts)


def build_pipeline(settings, embedder) -> Pipeline:
    return Pipeline(settings, Repository(settings.database_url), FileStorage(settings), embedder)


async def reset_queues(settings) -> None:
    connection = await aio_pika.connect(settings.rabbitmq_url)
    async with connection:
        channel = await connection.channel()
        main = await declare_queues(channel, settings)
        await main.purge()
        for name in [retry_queue_name(settings.ingest_queue, d) for d in settings.ingest_retry_delays] + [
            dead_queue_name(settings.ingest_queue)
        ]:
            await (await channel.get_queue(name)).purge()


async def publish(settings, body: bytes) -> None:
    connection = await aio_pika.connect(settings.rabbitmq_url)
    async with connection:
        channel = await connection.channel()
        await channel.default_exchange.publish(
            aio_pika.Message(body, headers={"attempt": 1}, delivery_mode=aio_pika.DeliveryMode.PERSISTENT),
            routing_key=settings.ingest_queue,
        )


async def dead_letters(settings) -> list[aio_pika.abc.AbstractIncomingMessage]:
    connection = await aio_pika.connect(settings.rabbitmq_url)
    async with connection:
        channel = await connection.channel()
        queue = await channel.get_queue(dead_queue_name(settings.ingest_queue))
        messages = []
        while (message := await queue.get(no_ack=True, fail=False)) is not None:
            messages.append(message)
        return messages


async def wait_until(check, timeout: float = 10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        await asyncio.sleep(0.1)
    raise AssertionError("timed out waiting for the expected state")


def job_body(doc: dict, **extra) -> bytes:
    return json.dumps(
        {"version": 1, "documentId": doc["document_id"], "workspaceId": doc["workspace_id"], "storageKey": doc["storage_key"]}
        | extra
    ).encode()


def jobs_counted(outcome: str) -> float:
    """docqa_worker_jobs_total{outcome=...} as /metrics would show it."""
    return REGISTRY.get_sample_value("docqa_worker_jobs_total", {"outcome": outcome}) or 0.0


async def run_scenario(settings, embedder, scenario):
    await reset_queues(settings)
    worker = Worker(settings, build_pipeline(settings, embedder))
    task = asyncio.create_task(worker.run())
    try:
        await scenario()
    finally:
        worker.request_stop()
        await asyncio.wait_for(task, timeout=15)


def attempts(db, document_id):
    return db.execute(
        "SELECT attempt, status FROM ingestion_jobs WHERE document_id = %s ORDER BY attempt", (document_id,)
    ).fetchall()


def test_a_job_from_the_queue_makes_the_document_ready(settings, db, make_document):
    doc = make_document(b"Payment terms are 30 days.", "text/plain")
    ready_before = jobs_counted("ready")
    embeds_before = REGISTRY.get_sample_value("docqa_worker_stage_duration_seconds_count", {"stage": "embed"}) or 0.0

    async def scenario():
        await publish(settings, job_body(doc))
        await wait_until(lambda: document_row(db, doc["document_id"])["status"] == "ready")
        await wait_until(lambda: jobs_counted("ready") == ready_before + 1)  # counted just after the ack

    asyncio.run(run_scenario(settings, HashingEmbedder(), scenario))
    assert attempts(db, doc["document_id"]) == [(1, "succeeded")]
    assert REGISTRY.get_sample_value("docqa_worker_stage_duration_seconds_count", {"stage": "embed"}) == embeds_before + 1
    assert REGISTRY.get_sample_value("docqa_worker_jobs_in_progress") == 0


def test_every_log_line_of_a_job_shows_the_request_id(settings, db, make_document):
    doc = make_document(b"Payment terms are 30 days.", "text/plain")
    lines: list[str] = []

    class Collect(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            lines.append(f"[{record.request_id}] {record.getMessage()}")  # type: ignore[attr-defined]

    handler = Collect()
    handler.addFilter(RequestIdFilter())
    worker_logs = logging.getLogger("docqa_worker")
    old_level = worker_logs.level
    worker_logs.addHandler(handler)
    worker_logs.setLevel(logging.INFO)

    async def scenario():
        await publish(settings, job_body(doc, requestId="f3a9c1d2e4b5a697"))
        await wait_until(lambda: document_row(db, doc["document_id"])["status"] == "ready")

    try:
        asyncio.run(run_scenario(settings, HashingEmbedder(), scenario))
    finally:
        worker_logs.removeHandler(handler)
        worker_logs.setLevel(old_level)

    job_lines = [line for line in lines if doc["document_id"] in line]
    assert any("attempt 1 of 3" in line for line in job_lines)
    assert any(" ready: " in line for line in job_lines)  # written by the processing thread
    assert all(line.startswith("[f3a9c1d2e4b5a697] ") for line in job_lines)
    # Outside a job there is no request ID.
    assert any(line.startswith("[-] Worker ready") for line in lines)


def test_a_temporary_failure_is_retried_and_then_succeeds(settings, db, make_document):
    doc = make_document(b"Payment terms are 30 days.", "text/plain")

    async def scenario():
        await publish(settings, job_body(doc))
        # While it waits for the retry, the user sees what is going on.
        waiting = await wait_until(
            lambda: (row := document_row(db, doc["document_id"]))["status"] == "queued" and row["error_message"] and row
        )
        assert waiting["error_message"] == "Attempt 1 failed. Retrying in 1 s."
        await wait_until(lambda: document_row(db, doc["document_id"])["status"] == "ready")

    retried_before = jobs_counted("retried")
    asyncio.run(run_scenario(settings, FlakyEmbedder(failures=1), scenario))
    assert attempts(db, doc["document_id"]) == [(1, "failed"), (2, "succeeded")]
    assert document_row(db, doc["document_id"])["error_message"] is None
    assert jobs_counted("retried") == retried_before + 1


def test_after_the_last_attempt_the_job_goes_to_the_dead_letter_queue(settings, db, make_document):
    doc = make_document(b"Payment terms are 30 days.", "text/plain")

    async def scenario():
        await publish(settings, job_body(doc))
        await wait_until(lambda: document_row(db, doc["document_id"])["status"] == "failed")
        # The worker sends to the dead-letter queue before it marks the document failed.
        dead = await dead_letters(settings)
        assert len(dead) == 1
        assert dead[0].headers["attempt"] == 3
        assert "timed out" in dead[0].headers["last_error"]

    gave_up_before = jobs_counted("gave_up")
    asyncio.run(run_scenario(settings, FlakyEmbedder(failures=99), scenario))
    assert attempts(db, doc["document_id"]) == [(1, "failed"), (2, "failed"), (3, "failed")]
    assert jobs_counted("gave_up") == gave_up_before + 1
    assert "failed after 3 attempts" in document_row(db, doc["document_id"])["error_message"]


def test_an_unreadable_message_goes_straight_to_the_dead_letter_queue(settings, db):
    async def scenario():
        await publish(settings, b'{"version": 99}')
        for _ in range(50):
            dead = await dead_letters(settings)
            if dead:
                assert dead[0].body == b'{"version": 99}'
                return
            await asyncio.sleep(0.1)
        raise AssertionError("nothing reached the dead-letter queue")

    unreadable_before = jobs_counted("unreadable")
    asyncio.run(run_scenario(settings, HashingEmbedder(), scenario))
    assert jobs_counted("unreadable") == unreadable_before + 1


def test_stopping_the_worker_lets_the_running_job_finish(settings, db, make_document):
    doc = make_document(b"Payment terms are 30 days.", "text/plain")

    async def scenario():
        await publish(settings, job_body(doc))
        await wait_until(lambda: document_row(db, doc["document_id"])["status"] == "processing")
        # Stop is requested by run_scenario as soon as this returns, mid-job.

    asyncio.run(run_scenario(settings, SlowEmbedder(), scenario))
    assert document_row(db, doc["document_id"])["status"] == "ready"
