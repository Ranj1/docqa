"""All the worker's SQL in one place.

Each function opens its own short connection and transaction. A job takes
seconds anyway, so a connection pool isn't needed yet.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import psycopg
from pgvector import Vector
from pgvector.psycopg import register_vector

from .chunker import Chunk


@dataclass(frozen=True)
class DocumentInfo:
    id: str
    workspace_id: str
    storage_key: str
    mime_type: str
    file_name: str


class Repository:
    def __init__(self, database_url: str) -> None:
        self._url = database_url

    def _connect(self) -> psycopg.Connection:
        conn = psycopg.connect(self._url)
        register_vector(conn)
        return conn

    def start_attempt(self, document_id: str, attempt: int) -> tuple[DocumentInfo | None, str | None]:
        """Claims the document for processing and records the attempt.

        Returns (None, None) if the document was deleted, is already ready or
        failed, or doesn't exist. The caller then just drops the job.
        'processing' is allowed too: that happens when a worker crashed
        mid-job and RabbitMQ handed the job to another one.
        """
        with self._connect() as conn:
            row = conn.execute(
                """
                UPDATE documents SET status = 'processing', error_message = NULL
                WHERE id = %s AND deleted_at IS NULL AND status IN ('queued', 'processing')
                RETURNING id::text, workspace_id::text, storage_key, mime_type, file_name
                """,
                (document_id,),
            ).fetchone()
            if row is None:
                return None, None
            job = conn.execute(
                "INSERT INTO ingestion_jobs (document_id, attempt, status) VALUES (%s, %s, 'running') RETURNING id::text",
                (document_id, attempt),
            ).fetchone()
            return DocumentInfo(*row), job[0] if job else None

    def save_chunks(
        self,
        document: DocumentInfo,
        job_id: str,
        chunks: Sequence[Chunk],
        vectors: Sequence[Sequence[float]],
        embedding_model: str,
        checksum: str,
        page_count: int | None,
    ) -> bool:
        """Replaces the document's chunks and marks it ready, all in one transaction.

        Deleting old chunks first makes this idempotent: running the same job
        twice gives the same rows, never duplicates.
        Returns False if the document was deleted while we were working.
        """
        with self._connect() as conn:
            # Lock the document row: a delete or another worker must wait for us.
            exists = conn.execute(
                "SELECT 1 FROM documents WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
                (document.id,),
            ).fetchone()
            if exists is None:
                return False

            conn.execute("DELETE FROM document_chunks WHERE document_id = %s", (document.id,))
            with conn.cursor() as cur:
                cur.executemany(
                    """
                    INSERT INTO document_chunks
                      (workspace_id, document_id, chunk_index, content, page_start, page_end,
                       token_count, embedding, embedding_model)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    [
                        (
                            document.workspace_id,
                            document.id,
                            chunk.index,
                            chunk.text,
                            chunk.page_start,
                            chunk.page_end,
                            chunk.token_count,
                            Vector(list(vector)),
                            embedding_model,
                        )
                        for chunk, vector in zip(chunks, vectors, strict=True)
                    ],
                )
            conn.execute(
                """
                UPDATE documents
                SET status = 'ready', error_message = NULL,
                    checksum_sha256 = %s, page_count = %s, chunk_count = %s
                WHERE id = %s
                """,
                (checksum, page_count, len(chunks), document.id),
            )
            conn.execute(
                "UPDATE ingestion_jobs SET status = 'succeeded', finished_at = now() WHERE id = %s",
                (job_id,),
            )
            return True

    def mark_failed(self, document_id: str, job_id: str | None, message: str) -> None:
        """Final failure: the user sees `message` on the document."""
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE documents SET status = 'failed', error_message = %s
                WHERE id = %s AND deleted_at IS NULL AND status IN ('queued', 'processing')
                """,
                (message, document_id),
            )
            self._finish_job(conn, job_id, message)

    def mark_retrying(self, document_id: str, job_id: str | None, message: str) -> None:
        """Temporary failure: back to 'queued' until the retry runs."""
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE documents SET status = 'queued', error_message = %s
                WHERE id = %s AND deleted_at IS NULL AND status = 'processing'
                """,
                (message, document_id),
            )
            self._finish_job(conn, job_id, message)

    @staticmethod
    def _finish_job(conn: psycopg.Connection, job_id: str | None, error: str) -> None:
        if job_id is not None:
            conn.execute(
                "UPDATE ingestion_jobs SET status = 'failed', error = %s, finished_at = now() WHERE id = %s",
                (error[:2000], job_id),
            )
