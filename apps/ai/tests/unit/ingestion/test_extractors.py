import pytest

from cognify_ai.adapters.extractors import extract
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.file_types import CSV, DOCX, PDF, TXT, verify_signature
from cognify_ai.domain.models import IngestionLimits
from tests.unit.ingestion.helpers import LIMITS, make_docx, make_pdf, make_zip_bomb


def code_of(fn: object, *args: object) -> str:
    with pytest.raises(PermanentIngestionError) as info:
        fn(*args)  # type: ignore[operator]
    return info.value.code


class TestPdf:
    def test_extracts_text_with_page_numbers(self) -> None:
        doc = extract(make_pdf(["Hello first page", "Second page text"]), PDF, LIMITS)
        assert doc.page_count == 2
        assert [(b.page_number, b.text) for b in doc.blocks] == [
            (1, "Hello first page"),
            (2, "Second page text"),
        ]

    def test_garbage_is_reported_as_corrupt(self) -> None:
        assert code_of(extract, b"%PDF-1.4 this is not really a pdf", PDF, LIMITS) == "CORRUPT_FILE"

    def test_a_pdf_without_text_layer_says_so(self) -> None:
        assert code_of(extract, make_pdf([""]), PDF, LIMITS) == "NO_EXTRACTABLE_TEXT"

    def test_page_limit(self) -> None:
        limits = IngestionLimits(max_pdf_pages=2, max_text_chars=10_000, max_csv_rows=10)
        assert code_of(extract, make_pdf(["a", "b", "c"]), PDF, limits) == "TOO_MANY_PAGES"

    def test_text_limit(self) -> None:
        limits = IngestionLimits(max_pdf_pages=10, max_text_chars=5, max_csv_rows=10)
        assert (
            code_of(extract, make_pdf(["far too long for the limit"]), PDF, limits)
            == "TEXT_TOO_LONG"
        )


class TestDocx:
    def test_keeps_headings_as_section_titles_and_reads_tables(self) -> None:
        content = make_docx(
            [("Heading 1", "Overview"), ("Normal", "Intro paragraph."), ("Heading 2", "Details")],
            table=[["Name", "Qty"], ["Widget", "5"]],
        )
        doc = extract(content, DOCX, LIMITS)
        by_text = {b.text: b.section_title for b in doc.blocks}
        assert by_text["Intro paragraph."] == "Overview"
        assert by_text["Name | Qty\nWidget | 5"] == "Details"

    def test_empty_document(self) -> None:
        assert code_of(extract, make_docx([]), DOCX, LIMITS) == "NO_EXTRACTABLE_TEXT"

    def test_zip_bomb_is_rejected_before_parsing(self) -> None:
        assert code_of(extract, make_zip_bomb(), DOCX, LIMITS) == "UNSAFE_FILE"

    def test_not_a_zip(self) -> None:
        assert code_of(extract, b"PK\x03\x04 broken", DOCX, LIMITS) == "CORRUPT_FILE"


class TestText:
    def test_utf8_with_bom(self) -> None:
        doc = extract(b"\xef\xbb\xbfHello world", TXT, LIMITS)
        assert doc.blocks[0].text == "Hello world"

    def test_legacy_encoding_is_detected(self) -> None:
        text = "Café société à Paris, près de la rivière. " * 5
        doc = extract(text.encode("cp1252"), TXT, LIMITS)
        assert "Café société" in doc.blocks[0].text

    def test_blank_file(self) -> None:
        assert code_of(extract, b"  \n\n ", TXT, LIMITS) == "NO_EXTRACTABLE_TEXT"


class TestCsv:
    def test_every_group_repeats_the_header(self) -> None:
        rows = "\n".join(f"{i},item number {i} " + "x" * 40 for i in range(60))
        doc = extract(f"id,description\n{rows}\n".encode(), CSV, LIMITS)
        assert len(doc.blocks) > 1
        assert all(b.text.startswith("id | description\n") for b in doc.blocks)
        all_text = "\n".join(b.text for b in doc.blocks)
        assert "item number 59" in all_text

    def test_semicolon_and_quoted_fields(self) -> None:
        doc = extract(b'a;b\n"hello; world";2\n', CSV, LIMITS)
        assert doc.blocks[0].text == "a | b\nhello; world | 2"

    def test_row_limit(self) -> None:
        data = "h\n" + "\n".join(str(i) for i in range(200))
        assert code_of(extract, data.encode(), CSV, LIMITS) == "TOO_MANY_ROWS"

    def test_empty(self) -> None:
        assert code_of(extract, b"\n\n", CSV, LIMITS) == "NO_EXTRACTABLE_TEXT"


class TestSignatures:
    def test_accepts_matching_content(self) -> None:
        verify_signature(make_pdf(["x"]), PDF)
        verify_signature(make_docx([("Normal", "x")]), DOCX)
        verify_signature(b"hello", TXT)
        verify_signature(b"a,b\n1,2", CSV)

    @pytest.mark.parametrize(
        ("content", "mime"),
        [
            (b"MZ\x90\x00 an executable", PDF),
            (b"%PDF-1.4", DOCX),
            (b"\x89PNG\r\n\x1a\n", TXT),
            (b"binary\x00data", CSV),
        ],
    )
    def test_rejects_content_that_contradicts_its_label(self, content: bytes, mime: str) -> None:
        assert code_of(verify_signature, content, mime) == "FILE_TYPE_MISMATCH"

    def test_a_plain_zip_is_not_a_docx(self) -> None:
        import io
        import zipfile

        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as z:
            z.writestr("hello.txt", "hi")
        assert code_of(verify_signature, buffer.getvalue(), DOCX) == "FILE_TYPE_MISMATCH"

    def test_unknown_types(self) -> None:
        assert code_of(verify_signature, b"x", "application/zip") == "UNSUPPORTED_TYPE"
