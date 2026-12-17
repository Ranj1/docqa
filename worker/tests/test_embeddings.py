"""The fake embedder must give EXACTLY the same vectors as the API's version,
or offline search breaks. These numbers are also pinned in the API's tests
(api/test/chat.test.ts): if one side changes, both tests fail."""

import math
import time

from docqa_worker.embeddings import HashingEmbedder, fnv1a, words_of


def test_hash_values_match_the_api():
    assert fnv1a("refunds") == 1408733508
    assert fnv1a("invoices") == 4098445017
    assert fnv1a("30") == 2280673654
    assert fnv1a("café") == 2821410889


def test_words_are_lower_case_letters_and_digits_without_stopwords():
    assert words_of("How long do REFUNDS take? 5-7 working_days, café!") == [
        "long", "do", "refunds", "take", "5", "7", "working", "days", "café",
    ]


def test_vectors_have_length_one_and_shared_words_mean_closer_vectors():
    embedder = HashingEmbedder()
    question = embedder.embed("How long do refunds take?")
    refunds = embedder.embed("Refunds take 5 to 7 working days.")
    invoices = embedder.embed("Invoices must be paid within 30 days.")

    assert math.isclose(sum(x * x for x in question), 1.0)
    similarity = lambda a, b: sum(x * y for x, y in zip(a, b))  # noqa: E731
    assert similarity(question, refunds) > similarity(question, invoices)


def test_text_without_words_still_gets_a_valid_vector():
    vector = HashingEmbedder().embed("?!")
    assert vector[0] == 1.0 and math.isclose(sum(x * x for x in vector), 1.0)


def test_the_fake_embedder_can_wait_like_a_real_api_call():
    started = time.monotonic()
    slow = HashingEmbedder(768, delay_ms=200).embed_documents(["hotel limit in Pune"])
    assert time.monotonic() - started >= 0.19
    assert slow == HashingEmbedder().embed_documents(["hotel limit in Pune"])  # same vectors, only slower
