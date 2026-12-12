"""Turn a file into plain text, keeping page numbers where the format has them.

Every parser returns the same shape: a list of PageText. The chunker doesn't
need to know which format the text came from, and adding a new file type
means adding one parser, nothing else.
"""

from __future__ import annotations

import io
import logging
from dataclasses import dataclass

from docx import Document as load_docx
from docx.table import Table
from docx.text.paragraph import Paragraph
from pypdf import PasswordType, PdfReader
from pypdf.errors import PyPdfError

from .errors import PermanentError
from .filetypes import FileKind

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PageText:
    # 1, 2, 3... for PDFs. None for formats without pages (DOCX, TXT).
    page_number: int | None
    text: str


def parse(kind: FileKind, data: bytes) -> list[PageText]:
    if kind is FileKind.PDF:
        pages = _parse_pdf(data)
    elif kind is FileKind.DOCX:
        pages = _parse_docx(data)
    else:
        pages = [PageText(None, _decode_text(data))]

    if not any(page.text.strip() for page in pages):
        if kind is FileKind.PDF:
            raise PermanentError(
                "No text was found in this PDF. It may be a scanned document; "
                "reading scans (OCR) is planned for a later phase."
            )
        raise PermanentError("No text was found in this file.")
    return pages


def _parse_pdf(data: bytes) -> list[PageText]:
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            # Some PDFs are "encrypted" with an empty password just to block
            # editing; those open fine. Others need a password we don't have.
            if reader.decrypt("") == PasswordType.NOT_DECRYPTED:
                raise PermanentError("This PDF is password-protected. Remove the password and upload it again.")
        pages = []
        for number, page in enumerate(reader.pages, start=1):
            pages.append(PageText(number, page.extract_text() or ""))
        return pages
    except PermanentError:
        raise
    except (PyPdfError, ValueError, KeyError, TypeError) as err:
        log.info("PDF could not be read: %s", err)
        raise PermanentError("This PDF looks damaged and couldn't be read.") from err


def _parse_docx(data: bytes) -> list[PageText]:
    try:
        document = load_docx(io.BytesIO(data))
    except Exception as err:
        raise PermanentError("This DOCX file looks damaged and couldn't be read.") from err

    blocks: list[str] = []
    # iter_inner_content keeps paragraphs and tables in their real order.
    for item in document.iter_inner_content():
        if isinstance(item, Paragraph):
            if item.text.strip():
                blocks.append(item.text)
        elif isinstance(item, Table):
            for row in item.rows:
                cells = [cell.text.strip() for cell in row.cells]
                if any(cells):
                    blocks.append(" | ".join(cells))
    # DOCX files have no fixed pages: page breaks depend on the screen or printer.
    return [PageText(None, "\n\n".join(blocks))]


def _decode_text(data: bytes) -> str:
    # utf-8-sig also removes the invisible "byte order mark" some editors add.
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")
