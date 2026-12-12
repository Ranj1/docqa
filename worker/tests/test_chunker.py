import re

import pytest

from docqa_worker.chunker import chunk_pages, estimate_tokens, normalize
from docqa_worker.parsers import PageText


def sentences(count: int, start: int = 0) -> str:
    return " ".join(f"Sentence number {i} talks about topic {i}." for i in range(start, start + count))


def test_short_text_is_one_chunk():
    chunks = chunk_pages([PageText(1, "Hello world.")], size=500, overlap=50)
    assert len(chunks) == 1
    assert chunks[0].text == "Hello world."
    assert (chunks[0].page_start, chunks[0].page_end) == (1, 1)
    assert chunks[0].token_count == estimate_tokens("Hello world.")


def test_long_text_is_split_into_chunks_no_longer_than_the_size():
    chunks = chunk_pages([PageText(None, sentences(200))], size=500, overlap=50)
    assert len(chunks) > 5
    assert all(len(c.text) <= 500 for c in chunks)
    assert [c.index for c in chunks] == list(range(len(chunks)))


def test_chunks_end_at_sentence_breaks_and_never_start_mid_word():
    chunks = chunk_pages([PageText(None, sentences(200))], size=500, overlap=50)
    for chunk in chunks[:-1]:
        assert chunk.text.endswith(".")
    for chunk in chunks:
        first_word = chunk.text.split()[0]
        assert re.fullmatch(r"Sentence|number|talks|about|topic|\d+\.?", first_word), first_word


def test_neighbouring_chunks_overlap_so_no_sentence_is_lost():
    text = sentences(120)
    chunks = chunk_pages([PageText(None, text)], size=400, overlap=80)
    for i in range(120):
        sentence = f"Sentence number {i} talks about topic {i}."
        assert any(sentence in c.text for c in chunks), sentence
    for left, right in zip(chunks, chunks[1:]):
        tail = left.text[-30:]
        assert tail.split()[-1] in right.text  # the end of one chunk reappears in the next


def test_page_numbers_follow_the_text():
    pages = [PageText(1, sentences(10, 0)), PageText(2, sentences(10, 100)), PageText(3, sentences(10, 200))]
    chunks = chunk_pages(pages, size=600, overlap=60)

    first, last = chunks[0], chunks[-1]
    assert first.page_start == 1
    assert last.page_end == 3
    spanning = [c for c in chunks if c.page_start != c.page_end]
    assert spanning, "some chunk should cross a page boundary"
    for chunk in chunks:
        assert chunk.page_start <= chunk.page_end


def test_formats_without_pages_give_no_page_numbers():
    chunks = chunk_pages([PageText(None, sentences(50))], size=300, overlap=30)
    assert all(c.page_start is None and c.page_end is None for c in chunks)


def test_empty_pages_are_skipped():
    chunks = chunk_pages([PageText(1, "   "), PageText(2, "Real text.")], size=300, overlap=30)
    assert len(chunks) == 1 and chunks[0].page_start == 2


def test_a_huge_word_is_cut_rather_than_looping_forever():
    chunks = chunk_pages([PageText(None, "x" * 1500)], size=500, overlap=50)
    assert "".join(c.text for c in chunks).count("x") >= 1500


def test_normalize_tidies_whitespace():
    assert normalize("a  \t b\r\n\n\n\nc  \n d") == "a b\n\nc\nd"


def test_rejects_an_overlap_that_is_too_big():
    with pytest.raises(ValueError):
        chunk_pages([PageText(None, "text")], size=100, overlap=60)
