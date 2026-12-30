"""What one request consumed, reported to the NestJS API, which owns `usage_events`.

The AI service never writes billing data itself (guidelines §3.4): it only says what it did.
Local models (embedder, reranker) are metered too, with locally counted tokens, so a cost
dashboard can show where compute goes even though those calls cost no money today.
"""

from dataclasses import dataclass, field
from typing import Literal

OperationKind = Literal["llm.generate", "llm.condense", "embedding.query", "rerank"]


@dataclass(frozen=True, slots=True)
class UsageOperation:
    kind: OperationKind
    model: str
    input_tokens: int
    output_tokens: int = 0
    units: int = 0  # kind-specific count: query/passage pairs scored, for "rerank"


@dataclass(slots=True)
class UsageLedger:
    """Collects the operations of ONE request. Never share a ledger between requests."""

    operations: list[UsageOperation] = field(default_factory=list)

    def add(
        self,
        kind: OperationKind,
        model: str,
        *,
        input_tokens: int | None = 0,
        output_tokens: int | None = 0,
        units: int = 0,
    ) -> None:
        # A provider that did not report usage counts as 0: better a visible gap than a guess.
        self.operations.append(
            UsageOperation(kind, model, input_tokens or 0, output_tokens or 0, units)
        )
