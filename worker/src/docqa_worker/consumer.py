"""Reads jobs from RabbitMQ and decides what happens after each one.

Queues (for INGEST_QUEUE=ingest.jobs and delays 10,60,300):

  ingest.jobs             new jobs from the API
  ingest.jobs.retry.10s   waits 10 s, then RabbitMQ moves the job back to ingest.jobs
  ingest.jobs.retry.60s   same, after 60 s
  ingest.jobs.retry.300s  same, after 300 s
  ingest.jobs.dead        jobs that failed every attempt, kept for a person to inspect

Why one retry queue per delay? RabbitMQ only removes expired messages from
the FRONT of a queue. If 5-minute and 10-second retries shared one queue, a
10-second retry stuck behind a 5-minute one would wait 5 minutes too.
The delay is part of the queue name, because a queue's settings can't be
changed after it's created: new delays simply create new queues.
"""

from __future__ import annotations

import asyncio
import logging
import time

import aio_pika
from aio_pika.abc import AbstractChannel, AbstractIncomingMessage

from .config import Settings
from .errors import PermanentError
from .metrics import JOB_SECONDS, JOBS, JOBS_IN_PROGRESS
from .pipeline import Pipeline, TemporaryFailure, parse_job
from .request_id import current_request_id

log = logging.getLogger(__name__)


def retry_queue_name(base: str, delay_seconds: int) -> str:
    return f"{base}.retry.{delay_seconds}s"


def dead_queue_name(base: str) -> str:
    return f"{base}.dead"


async def declare_queues(channel: AbstractChannel, settings: Settings) -> aio_pika.abc.AbstractQueue:
    base = settings.ingest_queue
    # Same settings as the API's declaration (durable, no arguments): declaring twice is safe.
    main = await channel.declare_queue(base, durable=True)
    for delay in settings.ingest_retry_delays:
        await channel.declare_queue(
            retry_queue_name(base, delay),
            durable=True,
            arguments={
                "x-message-ttl": delay * 1000,  # how long a job waits here
                "x-dead-letter-exchange": "",  # then: the default exchange...
                "x-dead-letter-routing-key": base,  # ...sends it back to the main queue
            },
        )
    await channel.declare_queue(dead_queue_name(base), durable=True)
    return main


def attempt_of(message: AbstractIncomingMessage) -> int:
    try:
        return max(1, int(message.headers.get("attempt", 1)))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 1


def human_delay(seconds: int) -> str:
    return f"{seconds // 60} min" if seconds >= 60 and seconds % 60 == 0 else f"{seconds} s"


class Worker:
    def __init__(self, settings: Settings, pipeline: Pipeline) -> None:
        self.settings = settings
        self.pipeline = pipeline
        self._stop = asyncio.Event()
        self._busy = asyncio.Lock()  # held while a job runs; shutdown waits for it
        self._channel: AbstractChannel | None = None

    def request_stop(self) -> None:
        log.info("Stop requested: finishing the current job, then exiting")
        self._stop.set()

    async def run(self) -> None:
        # connect_robust reconnects by itself if RabbitMQ restarts.
        connection = await aio_pika.connect_robust(self.settings.rabbitmq_url)
        async with connection:
            # Publisher confirms are on by default: publish() waits until RabbitMQ has the message.
            channel = await connection.channel()
            # Take one job at a time. To go faster, run more worker processes.
            await channel.set_qos(prefetch_count=1)
            self._channel = channel
            queue = await declare_queues(channel, self.settings)

            consumer_tag = await queue.consume(self._on_message)
            log.info(
                "Worker ready: queue=%s embedding_model=%s max_attempts=%s",
                self.settings.ingest_queue,
                self.pipeline.embedder.model_name,
                self.settings.max_attempts,
            )

            await self._stop.wait()
            await queue.cancel(consumer_tag)  # no new jobs from now on
            async with self._busy:  # wait for the running job to finish
                pass
        log.info("Worker stopped")

    async def _on_message(self, message: AbstractIncomingMessage) -> None:
        async with self._busy:
            try:
                await self._handle(message)
            except Exception:
                # We couldn't even record what happened (database or RabbitMQ down).
                # Put the job back and slow down, so we don't spin in a tight loop.
                log.exception("Could not finish handling a job; returning it to the queue")
                await asyncio.sleep(5)
                await message.nack(requeue=True)

    async def _handle(self, message: AbstractIncomingMessage) -> None:
        try:
            job = parse_job(message.body)
        except (ValueError, KeyError, TypeError) as err:
            # A "poison" message: it will never work, so don't retry it.
            log.error("Unreadable job sent to the dead-letter queue: %s", err)
            await self._publish(message.body, dead_queue_name(self.settings.ingest_queue), {"error": str(err)})
            await message.ack()
            JOBS.labels("unreadable").inc()
            return

        # Every log line from here on, in this task and the processing thread, shows the request ID.
        request_id_token = current_request_id.set(job.request_id or "-")
        started = time.monotonic()
        outcome: str | None = None  # set once the result is recorded
        JOBS_IN_PROGRESS.inc()
        try:
            attempt = attempt_of(message)
            log.info("document=%s attempt %s of %s", job.document_id, attempt, self.settings.max_attempts)

            try:
                result = (await asyncio.to_thread(self.pipeline.process, job, attempt)).value  # "ready" or "skipped"
            except PermanentError:
                result = "failed"  # already marked failed with a clear message; retrying can't help
            except TemporaryFailure as failure:
                result = await self._retry_or_give_up(message, attempt, failure)
            except Exception as err:  # e.g. the database was down before the job even started
                result = await self._retry_or_give_up(message, attempt, TemporaryFailure(job.document_id, None, err))

            # Ack only now, after the outcome is recorded. If the worker crashes
            # before this line, RabbitMQ gives the job to another worker.
            await message.ack()
            outcome = result
        finally:
            JOBS_IN_PROGRESS.dec()
            # None: recording the result failed and _on_message puts the job
            # back in the queue, so it is counted when it runs again.
            if outcome:
                JOBS.labels(outcome).inc()
                JOB_SECONDS.labels(outcome).observe(time.monotonic() - started)
            current_request_id.reset(request_id_token)

    async def _retry_or_give_up(self, message: AbstractIncomingMessage, attempt: int, failure: TemporaryFailure) -> str:
        """Sends the job to a retry queue, or to the dead-letter queue after the last attempt.
        Returns "retried" or "gave_up" (for /metrics)."""
        delays = self.settings.ingest_retry_delays
        base = self.settings.ingest_queue
        repo = self.pipeline.repo
        error = str(failure)[:500]

        if attempt < self.settings.max_attempts:
            delay = delays[attempt - 1]
            log.warning("document=%s attempt %s failed (%s); retry in %s", failure.document_id, attempt, error, human_delay(delay))
            await self._publish(message.body, retry_queue_name(base, delay), {"attempt": attempt + 1, "last_error": error})
            await asyncio.to_thread(
                repo.mark_retrying,
                failure.document_id,
                failure.job_id,
                f"Attempt {attempt} failed. Retrying in {human_delay(delay)}.",
            )
            return "retried"
        else:
            log.error("document=%s failed all %s attempts; sent to the dead-letter queue (%s)", failure.document_id, attempt, error)
            await self._publish(message.body, dead_queue_name(base), {"attempt": attempt, "last_error": error})
            await asyncio.to_thread(
                repo.mark_failed,
                failure.document_id,
                failure.job_id,
                f"Processing failed after {attempt} attempts because of a temporary problem. Please try again later.",
            )
            return "gave_up"

    async def _publish(self, body: bytes, queue: str, headers: dict[str, object]) -> None:
        assert self._channel is not None
        await self._channel.default_exchange.publish(
            aio_pika.Message(
                body,
                headers=headers,  # type: ignore[arg-type]
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            ),
            routing_key=queue,
        )
