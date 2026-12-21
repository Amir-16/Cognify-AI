"""Embedder adapter: BAAI/bge-small-en-v1.5 via sentence-transformers (384 dimensions, CPU).

sentence-transformers (and PyTorch) are imported lazily so tests and the API
process don't pay for them. Passages are embedded without an instruction
prefix; only search QUERIES use bge's "Represent this sentence..." prefix.
"""

from collections.abc import Sequence
from typing import Any


class SentenceTransformerEmbedder:
    dimension = 384

    def __init__(self, model_id: str, *, batch_size: int = 32) -> None:
        self.model_id = model_id
        self._batch_size = batch_size
        self._model: Any = None

    def load(self) -> None:
        """Load the model now (call at startup so the first document isn't slow)."""
        if self._model is not None:
            return
        from sentence_transformers import SentenceTransformer

        self._model = SentenceTransformer(self.model_id, device="cpu")
        self._model.max_seq_length = 512
        # Renamed in sentence-transformers 5+; fall back for older releases.
        dimension_of = getattr(
            self._model, "get_embedding_dimension", self._model.get_sentence_embedding_dimension
        )
        actual = int(dimension_of())
        if actual != self.dimension:
            raise RuntimeError(
                f"Embedding model {self.model_id} has {actual} dimensions; "
                f"the database column is vector({self.dimension})."
            )

    def count_tokens(self, text: str) -> int:
        self.load()
        return len(self._model.tokenizer(text, add_special_tokens=False)["input_ids"])

    # bge models are trained to see this instruction before SEARCH QUERIES (not passages).
    QUERY_PREFIX = "Represent this sentence for searching relevant passages: "

    def embed_query(self, text: str) -> list[float]:
        return self.embed([self.QUERY_PREFIX + text])[0]

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        self.load()
        vectors = self._model.encode(
            list(texts),
            batch_size=self._batch_size,
            normalize_embeddings=True,
            show_progress_bar=False,
            convert_to_numpy=True,
        )
        return [[float(x) for x in vec] for vec in vectors]
