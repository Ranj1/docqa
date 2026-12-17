"""Worker settings, read from environment variables and the project's .env file.

Like the API's config, this checks every setting at startup and stops with a
clear message if something is missing or wrong ("fail fast").
"""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict
from typing_extensions import Annotated

# worker/src/docqa_worker/config.py -> project root is three folders up.
PROJECT_ROOT = Path(__file__).resolve().parents[3]

# The database column is vector(768). A different size needs a new migration.
DB_VECTOR_DIMENSIONS = 768


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",  # the shared .env also holds API-only settings
    )

    database_url: str
    rabbitmq_url: str = "amqp://docqa:docqa@localhost:5672"
    ingest_queue: str = "ingest.jobs"

    s3_endpoint: str = "http://localhost:8333"
    s3_region: str = "us-east-1"
    s3_bucket: str = "docqa-documents"
    s3_access_key: str = "docqa-local-key"
    s3_secret_key: SecretStr = SecretStr("docqa-local-secret")
    max_upload_mb: int = Field(default=50, gt=0)

    embedding_provider: Literal["gemini", "fake"] = "gemini"
    embedding_model: str = "gemini-embedding-001"
    embedding_dimensions: int = DB_VECTOR_DIMENSIONS
    # Load tests only: make the fake embedder take about as long as a real
    # API call, once per document. 0 = instant. The API reads the same setting.
    fake_embedding_delay_ms: int = Field(default=0, ge=0, le=60_000)
    gemini_api_key: SecretStr | None = None

    # About 4 characters per token in English, so 2000 characters is about
    # 500 tokens: well under the embedding model's 2048-token input limit.
    chunk_size_chars: int = Field(default=2000, ge=200)
    chunk_overlap_chars: int = Field(default=200, ge=0)

    # A failed job waits 10 s, then 1 min, then 5 min before each retry.
    # After the last one it goes to the dead-letter queue.
    ingest_retry_delays: Annotated[list[int], NoDecode] = [10, 60, 300]

    log_level: str = "INFO"

    # Prometheus reads the worker's numbers from /metrics on this port. Its
    # own name (not PORT): the API and the worker share one .env file. 0 = off.
    worker_metrics_port: int = Field(default=9465, ge=0, le=65535)

    @field_validator("ingest_retry_delays", mode="before")
    @classmethod
    def _split_delays(cls, value: object) -> object:
        # From .env it arrives as text: "10,60,300".
        if isinstance(value, str):
            return [int(part) for part in value.split(",") if part.strip()]
        return value

    @model_validator(mode="after")
    def _check(self) -> "Settings":
        if self.embedding_dimensions != DB_VECTOR_DIMENSIONS:
            raise ValueError(
                f"EMBEDDING_DIMENSIONS is {self.embedding_dimensions}, but the database column is "
                f"vector({DB_VECTOR_DIMENSIONS}). Changing it needs a migration and re-embedding."
            )
        if self.embedding_provider == "gemini" and not self.gemini_api_key:
            raise ValueError("GEMINI_API_KEY is empty. Add it to .env, or set EMBEDDING_PROVIDER=fake.")
        if self.chunk_overlap_chars >= self.chunk_size_chars // 2:
            raise ValueError("CHUNK_OVERLAP_CHARS must be less than half of CHUNK_SIZE_CHARS.")
        if not self.ingest_retry_delays:
            raise ValueError("INGEST_RETRY_DELAYS needs at least one delay, for example 10,60,300.")
        return self

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    @property
    def max_attempts(self) -> int:
        """First try plus one retry per delay."""
        return 1 + len(self.ingest_retry_delays)
