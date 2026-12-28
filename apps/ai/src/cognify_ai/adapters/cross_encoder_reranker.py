"""Reranker: a cross-encoder reads the question and a chunk TOGETHER (guidelines §8.2).

The embedding search compares two separately computed vectors, which is fast but coarse.
A cross-encoder is slower (one model call per candidate) but much more precise, so it is
used only on the ~20 candidates that survived fusion. Scores are raw logits: positive means
"relevant", very negative means "unrelated". They are comparable across candidates of the
same query, and the relevance threshold is tuned with the evaluation set.
"""

import threading
from collections.abc import Sequence
from typing import Any

from cognify_ai.domain.retrieval import RetrievedChunk


class CrossEncoderReranker:
    def __init__(self, model_id: str) -> None:
        self.model_id = model_id
        self._model: Any = None
        self._lock = threading.Lock()  # preload and a first request can both call load()

    def load(self) -> None:
        with self._lock:
            if self._model is not None:
                return
            from sentence_transformers import CrossEncoder

            self._model = CrossEncoder(self.model_id, device="cpu", max_length=512)

    def score(self, query: str, chunks: Sequence[RetrievedChunk]) -> list[float]:
        if not chunks:
            return []
        self.load()
        pairs = [(query, c.content) for c in chunks]
        scores = self._model.predict(pairs, show_progress_bar=False, convert_to_numpy=True)
        return [float(s) for s in scores]
