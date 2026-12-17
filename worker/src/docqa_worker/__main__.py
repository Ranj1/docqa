"""Start the worker:  uv run docqa-worker   (or: uv run python -m docqa_worker)"""

from __future__ import annotations

import asyncio
import logging
import signal
import sys

from pydantic import ValidationError

from .config import Settings
from .consumer import Worker
from .db import Repository
from .embeddings import build_embedder
from .metrics import start_metrics_server
from .pipeline import Pipeline
from .request_id import RequestIdFilter
from .storage import FileStorage


def load_settings() -> Settings:
    try:
        return Settings()  # type: ignore[call-arg]
    except ValidationError as err:
        problems = "\n".join(f"  - {'.'.join(map(str, e['loc'])) or 'settings'}: {e['msg']}" for e in err.errors())
        print(f"Invalid worker settings:\n{problems}\nCheck your .env file (see .env.example).", file=sys.stderr)
        sys.exit(1)


def setup_logging(level: str) -> None:
    # [request_id]: the ID of the API request behind the current job, "-" outside a job.
    logging.basicConfig(
        level=level.upper(),
        format="%(asctime)s %(levelname)-7s [%(request_id)s] %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    for handler in logging.getLogger().handlers:
        handler.addFilter(RequestIdFilter())
    for noisy in ("aiormq", "aio_pika", "botocore", "boto3", "urllib3", "httpx", "google_genai"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


async def run(settings: Settings) -> None:
    pipeline = Pipeline(
        settings=settings,
        repo=Repository(settings.database_url),
        storage=FileStorage(settings),
        embedder=build_embedder(settings),
    )
    worker = Worker(settings, pipeline)

    # Ctrl+C or "docker stop": finish the current job, then exit cleanly.
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, worker.request_stop)

    await worker.run()


def main() -> None:
    settings = load_settings()
    setup_logging(settings.log_level)
    start_metrics_server(settings.worker_metrics_port)
    asyncio.run(run(settings))


if __name__ == "__main__":
    main()
