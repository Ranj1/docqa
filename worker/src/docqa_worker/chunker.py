"""Split text into overlapping chunks, remembering which pages each came from.

Why chunks? An embedding captures the meaning of a short piece of text well,
but the meaning of a whole 50-page report poorly. Search also needs small
pieces: we want to send the LLM the 8 most useful paragraphs, not 8 reports.

How it splits:
1. Join all pages into one string, remembering where each page starts and ends.
2. Take up to `size` characters. Cut at the nicest break before that point:
   a blank line, then a line break, then a sentence end, then a space.
3. Start the next chunk `overlap` characters before the cut, so a sentence
   near a boundary appears whole in at least one chunk.
4. A chunk's pages are the pages its characters came from.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

from .parsers import PageText

# Best break first. A blank line usually ends a paragraph.
SEPARATORS = ("\n\n", "\n", ". ", "? ", "! ", "; ", ", ", " ")

PAGE_JOINER = "\n\n"


@dataclass(frozen=True)
class Chunk:
    index: int
    text: str
    page_start: int | None
    page_end: int | None
    token_count: int


def estimate_tokens(text: str) -> int:
    """Rough count: about 4 characters per token in English text."""
    return math.ceil(len(text) / 4)


def normalize(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t]+", " ", text)  # runs of spaces -> one space
    text = re.sub(r" *\n *", "\n", text)  # spaces around line breaks
    text = re.sub(r"\n{3,}", "\n\n", text)  # at most one blank line
    return text.strip()


def chunk_pages(pages: list[PageText], size: int = 2000, overlap: int = 200) -> list[Chunk]:
    if overlap >= size // 2:
        raise ValueError("overlap must be less than half of size")

    full, spans = _join_pages(pages)
    chunks: list[Chunk] = []
    start, length = 0, len(full)

    while start < length:
        end = min(start + size, length)
        if end < length:
            end = _best_break(full, start, end)

        text = full[start:end].strip()
        if text:
            page_numbers = [page for (s, e, page) in spans if s < end and e > start and page is not None]
            chunks.append(
                Chunk(
                    index=len(chunks),
                    text=text,
                    page_start=min(page_numbers) if page_numbers else None,
                    page_end=max(page_numbers) if page_numbers else None,
                    token_count=estimate_tokens(text),
                )
            )

        if end >= length:
            break
        start = _next_start(full, start, end, overlap)

    return chunks


def _join_pages(pages: list[PageText]) -> tuple[str, list[tuple[int, int, int | None]]]:
    """One string for all pages, plus (start, end, page_number) for each page."""
    parts: list[str] = []
    spans: list[tuple[int, int, int | None]] = []
    position = 0
    for page in pages:
        text = normalize(page.text)
        if not text:
            continue
        if parts:
            parts.append(PAGE_JOINER)
            position += len(PAGE_JOINER)
        spans.append((position, position + len(text), page.page_number))
        parts.append(text)
        position += len(text)
    return "".join(parts), spans


def _best_break(text: str, start: int, end: int) -> int:
    # Don't make chunks tiny just to find a nice break: look only in the second half.
    earliest = start + (end - start) // 2
    for separator in SEPARATORS:
        found = text.rfind(separator, earliest, end)
        if found != -1:
            return found + len(separator)
    return end  # one very long word: cut it


def _next_start(text: str, start: int, end: int, overlap: int) -> int:
    if overlap == 0:
        return end
    candidate = max(end - overlap, start + 1)
    # Move forward to the start of a word, so the overlap doesn't begin mid-word.
    space = text.find(" ", candidate, end)
    newline = text.find("\n", candidate, end)
    breaks = [i for i in (space, newline) if i != -1]
    return min(breaks) + 1 if breaks else candidate
