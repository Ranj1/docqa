import io
import zipfile

import pytest
from conftest import DOCX_MIME, PDF_MIME, make_docx, make_encrypted_pdf, make_pdf

from docqa_worker.errors import PermanentError
from docqa_worker.filetypes import FileKind, check_file, detect_kind
from docqa_worker.parsers import parse


class TestDetectKind:
    def test_recognises_pdf_docx_and_text_from_their_bytes(self):
        assert detect_kind(make_pdf(["hello"])) is FileKind.PDF
        assert detect_kind(make_docx(["hello"])) is FileKind.DOCX
        assert detect_kind("Plain text, with ünïcode.".encode()) is FileKind.TEXT

    def test_refuses_binary_files(self):
        assert detect_kind(b"MZ\x90\x00\x03\x00\x00\x00") is None  # a Windows .exe header

    def test_a_zip_is_not_a_docx_unless_it_holds_a_word_document(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("photo.jpg", b"not a document")
        assert detect_kind(buffer.getvalue()) is None


class TestCheckFile:
    def test_accepts_a_file_whose_content_matches_its_type(self):
        assert check_file(make_pdf(["x"]), PDF_MIME) is FileKind.PDF

    def test_rejects_a_renamed_file(self):
        with pytest.raises(PermanentError, match="content is TEXT, but its name says PDF"):
            check_file(b"just some text", PDF_MIME)

    def test_rejects_empty_and_unknown_files(self):
        with pytest.raises(PermanentError, match="empty"):
            check_file(b"", "text/plain")
        with pytest.raises(PermanentError, match="couldn't be recognised"):
            check_file(b"\x00\x01\x02binary", "text/plain")

    def test_rejects_a_docx_that_would_unpack_to_a_huge_size(self, monkeypatch):
        monkeypatch.setattr("docqa_worker.filetypes.MAX_DOCX_UNPACKED_BYTES", 1000)
        with pytest.raises(PermanentError, match="unsafe size"):
            check_file(make_docx(["x" * 5000]), DOCX_MIME)


class TestParse:
    def test_pdf_keeps_page_numbers(self):
        pages = parse(FileKind.PDF, make_pdf(["Invoices are due in 30 days.", "Refunds take 5 days."]))
        assert [p.page_number for p in pages] == [1, 2]
        assert "30 days" in pages[0].text
        assert "Refunds" in pages[1].text

    def test_docx_keeps_paragraphs_and_tables_in_order(self):
        data = make_docx(["Leave policy", "Staff get 20 days."], table=[["Role", "Days"], ["Manager", "25"]])
        pages = parse(FileKind.DOCX, data)
        assert len(pages) == 1 and pages[0].page_number is None
        text = pages[0].text
        assert text.index("Leave policy") < text.index("20 days") < text.index("Manager | 25")

    def test_text_handles_a_byte_order_mark_and_old_windows_encoding(self):
        assert parse(FileKind.TEXT, "﻿Hello".encode("utf-8"))[0].text == "Hello"
        assert parse(FileKind.TEXT, "café".encode("cp1252"))[0].text == "café"

    def test_a_pdf_without_text_suggests_it_is_a_scan(self):
        with pytest.raises(PermanentError, match="scanned document"):
            parse(FileKind.PDF, make_pdf(["", ""]))

    def test_password_protected_pdf(self):
        with pytest.raises(PermanentError, match="password-protected"):
            parse(FileKind.PDF, make_encrypted_pdf())

    def test_damaged_pdf(self):
        with pytest.raises(PermanentError, match="damaged"):
            parse(FileKind.PDF, b"%PDF-1.7\nthis is not really a pdf")
