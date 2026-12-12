"""Find out what a file really is by looking at its bytes, not its name.

Anyone can rename virus.exe to report.pdf. The first bytes of a file
(its "magic number") are much harder to fake by accident, so we check them
and refuse a file whose content doesn't match its declared type.
"""

from __future__ import annotations

import io
import zipfile
from enum import Enum

from .errors import PermanentError


class FileKind(str, Enum):
    PDF = "pdf"
    DOCX = "docx"
    TEXT = "text"


# What the API's MIME type promises -> what the bytes must be.
EXPECTED_KIND = {
    "application/pdf": FileKind.PDF,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": FileKind.DOCX,
    "text/plain": FileKind.TEXT,
    "text/markdown": FileKind.TEXT,
}

# A DOCX is a ZIP file. A small ZIP can unpack to gigabytes (a "zip bomb"),
# so we refuse any DOCX whose contents would unpack to more than this.
MAX_DOCX_UNPACKED_BYTES = 200 * 1024 * 1024


def detect_kind(data: bytes) -> FileKind | None:
    # The PDF spec allows the "%PDF-" header anywhere in the first 1024 bytes.
    if b"%PDF-" in data[:1024]:
        return FileKind.PDF

    if data.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if "word/document.xml" in archive.namelist():
                    return FileKind.DOCX
        except zipfile.BadZipFile:
            return None
        return None

    sample = data[:8192]
    # Text files don't contain NUL bytes; almost every binary format does.
    if b"\x00" not in sample and _decodes_as_text(sample):
        return FileKind.TEXT
    return None


def check_file(data: bytes, mime_type: str) -> FileKind:
    """Returns the file's kind, or raises PermanentError with a user-facing reason."""
    if not data:
        raise PermanentError("The file is empty.")

    expected = EXPECTED_KIND.get(mime_type)
    if expected is None:
        raise PermanentError(f"Files of type {mime_type} are not supported.")

    actual = detect_kind(data)
    if actual is None:
        raise PermanentError("This file type couldn't be recognised. Supported types: PDF, DOCX, TXT, MD.")
    if actual is not expected:
        raise PermanentError(
            f"The file's content is {actual.value.upper()}, but its name says {expected.value.upper()}."
        )

    if actual is FileKind.DOCX:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            unpacked = sum(info.file_size for info in archive.infolist())
        if unpacked > MAX_DOCX_UNPACKED_BYTES:
            raise PermanentError("This DOCX file unpacks to an unsafe size and was rejected.")
    return actual


def _decodes_as_text(sample: bytes) -> bool:
    # A cut at the end of the sample can split a multi-byte character,
    # so allow a broken character only in the last 3 bytes.
    for cut in range(4):
        try:
            sample[: len(sample) - cut].decode("utf-8")
            return True
        except UnicodeDecodeError:
            continue
    try:
        text = sample.decode("cp1252")
    except UnicodeDecodeError:
        return False
    printable = sum(ch.isprintable() or ch in "\r\n\t" for ch in text)
    return printable / max(len(text), 1) > 0.95
