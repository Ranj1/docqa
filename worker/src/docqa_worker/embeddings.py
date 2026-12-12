"""Turn text into vectors.

The rest of the worker only knows the EmbeddingProvider interface, so
switching from Gemini to another provider means writing one new class here.
"""

from __future__ import annotations

import hashlib
import logging
import math
import random
import time
from typing import Protocol

from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types

from .config import Settings

log = logging.getLogger(__name__)


class EmbeddingProvider(Protocol):
    model_name: str
    dimensions: int

    def embed_documents(self, texts: list[str]) -> list[list[float]]: ...


def normalize(vector: list[float]) -> list[float]:
    """Scale to length 1. Gemini only does this itself at 3072 dimensions;
    at 768 we do it, so every stored vector is comparable the same way."""
    length = math.sqrt(sum(x * x for x in vector))
    return [x / length for x in vector] if length else vector


class GeminiEmbedder:
    # Texts per request. Fewer requests = fewer chances to hit the rate limit.
    BATCH_SIZE = 100
    # Retries for one request when Google says "too many requests" or has a server error.
    MAX_TRIES = 4

    def __init__(self, api_key: str, model_name: str, dimensions: int) -> None:
        self._client = genai.Client(api_key=api_key)
        self.model_name = model_name
        self.dimensions = dimensions

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for i in range(0, len(texts), self.BATCH_SIZE):
            vectors.extend(self._embed_batch(texts[i : i + self.BATCH_SIZE]))
        return vectors

    def _embed_batch(self, batch: list[str]) -> list[list[float]]:
        config = genai_types.EmbedContentConfig(
            # Documents and questions are embedded a little differently.
            # Questions will use RETRIEVAL_QUERY (Phase 3).
            task_type="RETRIEVAL_DOCUMENT",
            output_dimensionality=self.dimensions,
        )
        for attempt in range(1, self.MAX_TRIES + 1):
            try:
                response = self._client.models.embed_content(model=self.model_name, contents=batch, config=config)
                embeddings = response.embeddings or []
                if len(embeddings) != len(batch):
                    raise RuntimeError(f"Asked for {len(batch)} embeddings, got {len(embeddings)}")
                return [normalize(list(e.values or [])) for e in embeddings]
            except genai_errors.APIError as err:
                retryable = err.code == 429 or err.code >= 500
                if not retryable or attempt == self.MAX_TRIES:
                    raise
                wait = 2**attempt  # 2, 4, 8 seconds
                log.warning("Gemini returned %s, retrying in %ss", err.code, wait)
                time.sleep(wait)
        raise AssertionError("unreachable")


class FakeEmbedder:
    """Same text -> same vector, with no network. For tests and offline work.
    The vectors carry no meaning, so search results will be random."""

    def __init__(self, dimensions: int = 768, model_name: str = "fake-embedding") -> None:
        self.model_name = model_name
        self.dimensions = dimensions

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self._vector(text) for text in texts]

    def _vector(self, text: str) -> list[float]:
        seed = int.from_bytes(hashlib.sha256(text.encode()).digest()[:8], "big")
        rng = random.Random(seed)
        return normalize([rng.gauss(0, 1) for _ in range(self.dimensions)])


def build_embedder(settings: Settings) -> EmbeddingProvider:
    if settings.embedding_provider == "fake":
        return FakeEmbedder(settings.embedding_dimensions)
    assert settings.gemini_api_key is not None  # checked in Settings
    return GeminiEmbedder(
        api_key=settings.gemini_api_key.get_secret_value(),
        model_name=settings.embedding_model,
        dimensions=settings.embedding_dimensions,
    )
