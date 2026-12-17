"""Turn text into vectors.

The rest of the worker only knows the EmbeddingProvider interface, so
switching from Gemini to another provider means writing one new class here.
"""

from __future__ import annotations

import logging
import math
import re
import time
from typing import Protocol

from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types

from .config import Settings
from .metrics import EMBEDDING_RETRIES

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
            # Documents and questions are embedded a little differently:
            # the API embeds questions with RETRIEVAL_QUERY.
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
                EMBEDDING_RETRIES.labels(str(err.code)).inc()
                time.sleep(wait)
        raise AssertionError("unreachable")


# Common words that carry no meaning for search. Same list as the API's.
STOPWORDS = frozenset(
    "a an and are as at be by for from has have how i in is it of on or that the this to was what when "
    "where which who why will with you your".split()
)


def words_of(text: str) -> list[str]:
    # [^\W_] = letters and digits in any language (\w minus the underscore).
    return [word for word in re.findall(r"[^\W_]+", text.lower()) if word not in STOPWORDS]


def fnv1a(word: str) -> int:
    """FNV-1a: a tiny, well-known hash. Written the same way in the API, byte for byte."""
    value = 0x811C9DC5
    for byte in word.encode("utf-8"):
        value ^= byte
        value = (value * 0x01000193) & 0xFFFFFFFF
    return value


class HashingEmbedder:
    """A fake embedding for tests and offline work: the "hashing trick".

    Each word is hashed to one of 768 positions and counted, so texts that
    share words get similar vectors. It understands no meaning ("refund" and
    "money back" don't match), but keyword search works with no network.
    The API uses exactly the same algorithm for questions, so the two agree.
    """

    def __init__(self, dimensions: int = 768, delay_ms: int = 0) -> None:
        self.model_name = "fake-hashing-v1"
        self.dimensions = dimensions
        # FAKE_EMBEDDING_DELAY_MS, for load tests: wait like a real API call.
        self.delay_ms = delay_ms

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        if self.delay_ms:
            time.sleep(self.delay_ms / 1000)
        return [self.embed(text) for text in texts]

    def embed(self, text: str) -> list[float]:
        vector = [0.0] * self.dimensions
        words = words_of(text)
        for word in words:
            vector[fnv1a(word) % self.dimensions] += 1
        if not words:
            vector[0] = 1.0  # a text with no words still needs a direction
        return normalize(vector)


def build_embedder(settings: Settings) -> EmbeddingProvider:
    if settings.embedding_provider == "fake":
        return HashingEmbedder(settings.embedding_dimensions, settings.fake_embedding_delay_ms)
    assert settings.gemini_api_key is not None  # checked in Settings
    return GeminiEmbedder(
        api_key=settings.gemini_api_key.get_secret_value(),
        model_name=settings.embedding_model,
        dimensions=settings.embedding_dimensions,
    )
