"""The full pipeline against the test database and S3, with fake embeddings."""

import pytest
from conftest import DOCX_MIME, PDF_MIME, document_row, make_docx, make_pdf

from docqa_worker.db import Repository
from docqa_worker.embeddings import HashingEmbedder
from docqa_worker.errors import PermanentError
from docqa_worker.pipeline import IngestJob, Outcome, Pipeline, TemporaryFailure
from docqa_worker.storage import FileStorage


class BrokenEmbedder(HashingEmbedder):
    def embed_documents(self, texts):
        raise ConnectionError("embedding service unreachable")


@pytest.fixture
def pipeline(settings):
    return Pipeline(settings, Repository(settings.database_url), FileStorage(settings), HashingEmbedder())


def job_for(doc: dict) -> IngestJob:
    return IngestJob(doc["document_id"], doc["workspace_id"], doc["storage_key"])


def chunk_rows(db, document_id):
    return db.execute(
        "SELECT chunk_index, content, page_start, page_end, workspace_id::text, embedding_model, vector_dims(embedding) "
        "FROM document_chunks WHERE document_id = %s ORDER BY chunk_index",
        (document_id,),
    ).fetchall()


def test_a_pdf_becomes_ready_with_page_numbered_chunks(pipeline, db, make_document):
    pages = [f"Page {n}. " + "Our refund policy allows returns within 30 days. " * 40 for n in (1, 2, 3)]
    doc = make_document(make_pdf(pages), PDF_MIME, "policy.pdf")

    assert pipeline.process(job_for(doc), attempt=1) is Outcome.READY

    row = document_row(db, doc["document_id"])
    assert row["status"] == "ready"
    assert row["error_message"] is None
    assert row["page_count"] == 3
    assert len(row["checksum_sha256"]) == 64

    chunks = chunk_rows(db, doc["document_id"])
    assert len(chunks) == row["chunk_count"] > 3
    assert chunks[0][2] == 1 and chunks[-1][3] == 3  # first chunk starts on page 1, last ends on page 3
    assert {c[4] for c in chunks} == {doc["workspace_id"]}
    assert {c[5] for c in chunks} == {"fake-hashing-v1"}
    assert {c[6] for c in chunks} == {768}

    jobs = db.execute("SELECT attempt, status FROM ingestion_jobs WHERE document_id = %s", (doc["document_id"],)).fetchall()
    assert jobs == [(1, "succeeded")]


def test_a_docx_becomes_ready_without_page_numbers(pipeline, db, make_document):
    doc = make_document(make_docx(["Leave policy", "Staff get 20 days a year."]), DOCX_MIME)
    assert pipeline.process(job_for(doc), attempt=1) is Outcome.READY
    row = document_row(db, doc["document_id"])
    assert row["status"] == "ready" and row["page_count"] is None
    assert chunk_rows(db, doc["document_id"])[0][2] is None


def test_running_the_same_job_twice_gives_the_same_chunks_not_duplicates(pipeline, db, make_document):
    doc = make_document(("Some text about invoices. " * 300).encode(), "text/plain")
    pipeline.process(job_for(doc), attempt=1)
    first = chunk_rows(db, doc["document_id"])

    # A duplicate job arrives while the document is still being processed.
    db.execute("UPDATE documents SET status = 'processing' WHERE id = %s", (doc["document_id"],))
    pipeline.process(job_for(doc), attempt=1)

    assert chunk_rows(db, doc["document_id"]) == first


def test_a_job_for_a_ready_document_is_skipped(pipeline, db, make_document):
    doc = make_document(b"hello", "text/plain")
    pipeline.process(job_for(doc), attempt=1)
    assert pipeline.process(job_for(doc), attempt=1) is Outcome.SKIPPED


def test_a_bad_file_fails_at_once_with_a_readable_reason(pipeline, db, make_document):
    doc = make_document(b"this is not a pdf", PDF_MIME, "fake.pdf")

    with pytest.raises(PermanentError):
        pipeline.process(job_for(doc), attempt=1)

    row = document_row(db, doc["document_id"])
    assert row["status"] == "failed"
    assert "but its name says PDF" in row["error_message"]
    assert chunk_rows(db, doc["document_id"]) == []


def test_a_deleted_document_is_skipped(pipeline, db, make_document):
    doc = make_document(b"hello", "text/plain")
    db.execute("UPDATE documents SET deleted_at = now(), status = 'deleting' WHERE id = %s", (doc["document_id"],))
    assert pipeline.process(job_for(doc), attempt=1) is Outcome.SKIPPED


def test_the_database_decides_the_workspace_not_the_message(pipeline, db, make_document):
    doc = make_document(b"Team secrets.", "text/plain")
    forged = IngestJob(doc["document_id"], "00000000-0000-4000-8000-000000000000", doc["storage_key"])

    pipeline.process(forged, attempt=1)

    assert {c[4] for c in chunk_rows(db, doc["document_id"])} == {doc["workspace_id"]}


def test_a_temporary_problem_is_reported_for_retry(settings, db, make_document):
    doc = make_document(b"hello", "text/plain")
    broken = Pipeline(settings, Repository(settings.database_url), FileStorage(settings), BrokenEmbedder())

    with pytest.raises(TemporaryFailure) as caught:
        broken.process(job_for(doc), attempt=1)

    assert caught.value.document_id == doc["document_id"]
    assert caught.value.job_id is not None
    assert isinstance(caught.value.cause, ConnectionError)
