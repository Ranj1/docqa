"""Shared test setup.

Unit tests (filetypes, parsers, chunker) need nothing running.
Integration tests (pipeline, consumer) need the test database, S3 and
RabbitMQ: `docker compose up -d postgres rabbitmq seaweedfs` and
`npm run migrate:test` in the api folder.
"""

from __future__ import annotations

import io
import os
import uuid
from pathlib import Path

import boto3
import psycopg
import pytest
from botocore.config import Config
from botocore.exceptions import ClientError
from docx import Document
from dotenv import load_dotenv
from fpdf import FPDF
from pypdf import PdfReader, PdfWriter

ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")

# Test-only resources: never the dev database, bucket or queue.
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL") or "postgres://docqa:docqa@localhost:5432/docqa_test"
os.environ["S3_BUCKET"] = "docqa-test"
os.environ["INGEST_QUEUE"] = "test.worker.jobs"
os.environ["INGEST_RETRY_DELAYS"] = "1,1"  # 3 attempts, 1 second apart
os.environ["EMBEDDING_PROVIDER"] = "fake"
os.environ["MAX_UPLOAD_MB"] = "1"
os.environ["LOG_LEVEL"] = "WARNING"

from docqa_worker.config import Settings  # noqa: E402  (must come after the env setup above)

PDF_MIME = "application/pdf"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


@pytest.fixture(scope="session")
def settings() -> Settings:
    return Settings()  # type: ignore[call-arg]


# ---------- sample files, built in memory ----------


def make_pdf(pages: list[str]) -> bytes:
    pdf = FPDF()
    pdf.set_font("Helvetica", size=11)
    for text in pages:
        pdf.add_page()
        if text:
            pdf.multi_cell(0, 6, text)
    return bytes(pdf.output())


def make_encrypted_pdf() -> bytes:
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(make_pdf(["Secret text"]))))
    writer.encrypt(user_password="open-sesame", owner_password="owner")
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def make_docx(paragraphs: list[str], table: list[list[str]] | None = None) -> bytes:
    doc = Document()
    for text in paragraphs:
        doc.add_paragraph(text)
    if table:
        t = doc.add_table(rows=len(table), cols=len(table[0]))
        for r, row in enumerate(table):
            for c, value in enumerate(row):
                t.cell(r, c).text = value
    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


# ---------- database and storage (integration tests) ----------


@pytest.fixture
def db(settings: Settings):
    with psycopg.connect(settings.database_url, autocommit=True) as conn:
        name = conn.execute("SELECT current_database()").fetchone()[0]
        if not name.endswith("_test"):
            pytest.exit(f"Refusing to clear '{name}': tests need a database whose name ends in _test.")
        conn.execute(
            "TRUNCATE users, workspaces, workspace_members, refresh_tokens, documents, document_chunks, ingestion_jobs CASCADE"
        )
        yield conn


@pytest.fixture(scope="session")
def s3(settings: Settings):
    client = boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        region_name=settings.s3_region,
        aws_access_key_id=settings.s3_access_key,
        aws_secret_access_key=settings.s3_secret_key.get_secret_value(),
        config=Config(
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    )
    try:
        client.head_bucket(Bucket=settings.s3_bucket)
    except ClientError:
        client.create_bucket(Bucket=settings.s3_bucket)
    return client


@pytest.fixture
def make_document(db, s3, settings: Settings):
    """Creates a user, a workspace and a queued document whose file is in S3."""

    def create(data: bytes, mime_type: str, file_name: str = "file") -> dict[str, str]:
        user_id, workspace_id, document_id = (str(uuid.uuid4()) for _ in range(3))
        key = f"workspaces/{workspace_id}/documents/{document_id}/original"
        db.execute(
            "INSERT INTO users (id, email, name, password_hash) VALUES (%s, %s, 'Test', 'x')",
            (user_id, f"{user_id}@example.com"),
        )
        db.execute("INSERT INTO workspaces (id, name, created_by) VALUES (%s, 'Team', %s)", (workspace_id, user_id))
        db.execute(
            """INSERT INTO documents (id, workspace_id, uploaded_by, file_name, mime_type, size_bytes, storage_key, status)
               VALUES (%s, %s, %s, %s, %s, %s, %s, 'queued')""",
            (document_id, workspace_id, user_id, file_name, mime_type, max(len(data), 1), key),
        )
        s3.put_object(Bucket=settings.s3_bucket, Key=key, Body=data)
        return {"document_id": document_id, "workspace_id": workspace_id, "storage_key": key}

    return create


def document_row(db, document_id: str) -> dict:
    with db.cursor(row_factory=psycopg.rows.dict_row) as cur:
        return cur.execute("SELECT * FROM documents WHERE id = %s", (document_id,)).fetchone()
