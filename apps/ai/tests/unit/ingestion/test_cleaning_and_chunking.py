import pytest

from cognify_ai.domain.chunking import chunk_blocks
from cognify_ai.domain.cleaning import clean_text, strip_repeated_page_furniture
from cognify_ai.domain.models import TextBlock
from tests.unit.ingestion.helpers import WORD_COUNTER


class TestCleanText:
    def test_normalises_unicode_and_whitespace(self) -> None:
        assert clean_text("ﬁnal   report\u00a0 text") == "final report text"

    def test_joins_words_hyphenated_across_line_breaks(self) -> None:
        assert clean_text("an exam-\nple of it") == "an example of it"

    def test_keeps_real_hyphens_and_numbers(self) -> None:
        assert clean_text("well-known 2024-\n05") == "well-known 2024-\n05"

    def test_strips_control_and_bidi_characters(self) -> None:
        assert clean_text("a\x00b\u202ec\u200bd") == "abcd"

    def test_collapses_blank_lines_but_keeps_paragraphs(self) -> None:
        assert clean_text("a\n\n\n\n\nb") == "a\n\nb"

    def test_is_idempotent(self) -> None:
        once = clean_text("  messy\r\n\r\n\r\ntext-\nual  ")
        assert clean_text(once) == once


class TestPageFurniture:
    def _pages(self, n: int) -> list[str]:
        topics = ["apples", "rivers", "engines", "poetry", "glaciers", "markets", "violins"]
        return [
            f"ACME Confidential\nbody of page {i} about {topics[i % len(topics)]}\nPage {i} of {n}"
            for i in range(1, n + 1)
        ]

    def test_removes_repeating_headers_and_page_numbers(self) -> None:
        cleaned = strip_repeated_page_furniture(self._pages(6))
        assert all("ACME" not in p and "Page " not in p for p in cleaned)
        assert "body of page 3 about" in cleaned[2]

    def test_leaves_short_documents_alone(self) -> None:
        pages = self._pages(2)
        assert strip_repeated_page_furniture(pages) == pages

    def test_keeps_body_text_that_repeats_only_in_the_middle(self) -> None:
        pages = [f"head {i}\nline a\nIMPORTANT REPEAT\nline b\nfoot {i}" for i in range(6)]
        cleaned = strip_repeated_page_furniture(pages)
        assert all("IMPORTANT REPEAT" in p for p in cleaned)


def _blocks(*texts: str, page: int | None = None, section: str | None = None) -> list[TextBlock]:
    return [TextBlock(t, page_number=page, section_title=section) for t in texts]


class TestChunking:
    def test_short_text_is_one_chunk(self) -> None:
        chunks = chunk_blocks(_blocks("one two three"), WORD_COUNTER, target_tokens=50)
        assert [c.content for c in chunks] == ["one two three"]
        assert chunks[0].token_count == 3

    def test_chunks_respect_the_token_budget(self) -> None:
        paragraphs = [" ".join(f"p{i}w{j}" for j in range(20)) for i in range(10)]
        chunks = chunk_blocks(_blocks("\n\n".join(paragraphs)), WORD_COUNTER, target_tokens=50)
        assert len(chunks) > 1
        # +2 tolerance: paragraph separators are counted when the chunk is re-measured.
        assert all(c.token_count <= 50 for c in chunks)

    def test_indexes_are_sequential_and_nothing_is_lost(self) -> None:
        text = "\n\n".join(" ".join(f"w{i}x{j}" for j in range(15)) for i in range(12))
        chunks = chunk_blocks(_blocks(text), WORD_COUNTER, target_tokens=40, overlap_ratio=0)
        assert [c.index for c in chunks] == list(range(len(chunks)))
        joined = " ".join(c.content for c in chunks)
        assert all(f"w{i}x14" in joined for i in range(12))

    def test_overlap_repeats_trailing_content(self) -> None:
        paras = ["alpha " * 10, "beta " * 10, "gamma " * 10, "delta " * 10]
        chunks = chunk_blocks(
            _blocks("\n\n".join(p.strip() for p in paras)),
            WORD_COUNTER,
            target_tokens=25,
            overlap_ratio=0.5,
        )
        assert len(chunks) >= 2
        # The last paragraph of chunk N starts chunk N+1.
        first_tail = chunks[0].content.split("\n\n")[-1]
        assert chunks[1].content.startswith(first_tail)

    def test_no_overlap_across_section_boundaries(self) -> None:
        blocks = [
            TextBlock("intro text here", section_title="Intro"),
            TextBlock("methods text here", section_title="Methods"),
        ]
        chunks = chunk_blocks(blocks, WORD_COUNTER, target_tokens=100, overlap_ratio=0.5)
        assert [c.section_title for c in chunks] == ["Intro", "Methods"]
        assert "intro" not in chunks[1].content

    def test_chunks_keep_page_and_section_of_their_first_block(self) -> None:
        blocks = [
            TextBlock("page one text", page_number=1, section_title="S"),
            TextBlock("page two text", page_number=2, section_title="S"),
        ]
        (chunk,) = chunk_blocks(blocks, WORD_COUNTER, target_tokens=100)
        assert chunk.page_number == 1
        assert chunk.metadata == {"page_end": 2}

    def test_oversized_paragraph_is_split_at_sentences(self) -> None:
        sentence = "This is a sentence with several words in it."
        text = " ".join([sentence] * 12)
        chunks = chunk_blocks(_blocks(text), WORD_COUNTER, target_tokens=30, overlap_ratio=0)
        assert len(chunks) > 1
        assert all(c.content.endswith(".") for c in chunks)
        assert all(c.token_count <= 30 for c in chunks)

    def test_text_without_punctuation_is_split_by_words(self) -> None:
        chunks = chunk_blocks(_blocks(" ".join(["word"] * 200)), WORD_COUNTER, target_tokens=40)
        assert len(chunks) >= 5
        assert all(c.token_count <= 40 for c in chunks)

    def test_a_single_giant_token_is_hard_cut(self) -> None:
        def chars_over_ten(text: str) -> int:
            return -(-len(text) // 10)

        chunks = chunk_blocks(_blocks("x" * 500), chars_over_ten, target_tokens=20, overlap_ratio=0)
        assert all(c.token_count <= 20 for c in chunks)
        assert "".join(c.content for c in chunks) == "x" * 500

    def test_empty_input_gives_no_chunks(self) -> None:
        assert chunk_blocks(_blocks("", "  \n\n "), WORD_COUNTER) == []

    def test_is_deterministic(self) -> None:
        text = "\n\n".join(f"paragraph {i} " + "filler " * 20 for i in range(8))
        a = chunk_blocks(_blocks(text), WORD_COUNTER, target_tokens=40)
        b = chunk_blocks(_blocks(text), WORD_COUNTER, target_tokens=40)
        assert a == b

    def test_rejects_a_non_positive_budget(self) -> None:
        with pytest.raises(ValueError, match="positive"):
            chunk_blocks(_blocks("x"), WORD_COUNTER, target_tokens=0)
