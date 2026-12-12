"""The steps for one document: download, check, parse, chunk, embed, save.

This code is plain synchronous Python. The consumer runs it in a background
thread, so the RabbitMQ connection keeps answering heartbeats while a long
document is being processed.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
import uuid
from dataclasses import dataclass
from enum import Enum

from .chunker import chunk_pages
from .config import Settings
from .db import Repository
from .embeddings import EmbeddingProvider
from .errors import PermanentError
from .filetypes import check_file
from .parsers import parse
from .storage import FileStorage

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class IngestJob:
    document_id: str
    workspace_id: str
    storage_key: str


def parse_job(body: bytes) -> IngestJob:
    """Reads the API's message. Raises ValueError for anything unexpected."""
    data = json.loads(body)
    if not isinstance(data, dict) or data.get("version") != 1:
        raise ValueError("unknown job version")
    document_id = str(uuid.UUID(str(data["documentId"])))
    workspace_id = str(uuid.UUID(str(data["workspaceId"])))
    storage_key = data["storageKey"]
    if not isinstance(storage_key, str) or not storage_key:
        raise ValueError("storageKey must be a non-empty string")
    return IngestJob(document_id, workspace_id, storage_key)


class Outcome(str, Enum):
    READY = "ready"
    SKIPPED = "skipped"  # deleted, already done, or not ours to process


class TemporaryFailure(Exception):
    """Something failed that may work next time. Carries what the consumer needs."""

    def __init__(self, document_id: str, job_id: str | None, cause: BaseException) -> None:
        super().__init__(f"{type(cause).__name__}: {cause}")
        self.document_id = document_id
        self.job_id = job_id
        self.cause = cause


@dataclass
class Pipeline:
    settings: Settings
    repo: Repository
    storage: FileStorage
    embedder: EmbeddingProvider

    def process(self, job: IngestJob, attempt: int) -> Outcome:
        document, job_id = self.repo.start_attempt(job.document_id, attempt)
        if document is None:
            log.info("document=%s skipped: deleted, already processed, or not queued", job.document_id)
            return Outcome.SKIPPED

        # The database row is the source of truth for the workspace, never the message.
        if document.workspace_id != job.workspace_id or document.storage_key != job.storage_key:
            log.warning("document=%s job message doesn't match the database; using the database values", job.document_id)

        started = time.monotonic()
        try:
            data = self.storage.download(document.storage_key)
            kind = check_file(data, document.mime_type)
            pages = parse(kind, data)
            chunks = chunk_pages(pages, self.settings.chunk_size_chars, self.settings.chunk_overlap_chars)
            if not chunks:
                raise PermanentError("No text was found in this file.")

            vectors = self.embedder.embed_documents([chunk.text for chunk in chunks])

            page_count = len(pages) if pages and pages[0].page_number is not None else None
            saved = self.repo.save_chunks(
                document,
                job_id or "",
                chunks,
                vectors,
                self.embedder.model_name,
                hashlib.sha256(data).hexdigest(),
                page_count,
            )
        except PermanentError as err:
            log.info("document=%s failed permanently: %s", document.id, err)
            self.repo.mark_failed(document.id, job_id, str(err))
            raise
        except Exception as err:
            raise TemporaryFailure(document.id, job_id, err) from err

        if not saved:
            log.info("document=%s was deleted while processing; results dropped", document.id)
            return Outcome.SKIPPED

        log.info(
            "document=%s ready: %s chunks, %s pages, %.1fs",
            document.id,
            len(chunks),
            page_count if page_count is not None else "-",
            time.monotonic() - started,
        )
        return Outcome.READY
