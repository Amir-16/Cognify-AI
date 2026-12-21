"""Retrieval evaluation (guidelines §8.7, §12): measure retrieval quality, don't guess.

Ingests a small synthetic company corpus through the REAL pipeline (real chunker, real
embedding model, real Postgres), then asks every question in cases.json under several
retrieval configurations and reports:

  Hit@k   did a chunk from an expected document appear in the top k?
  MRR     mean of 1 / (rank of the first expected chunk)
  gate    at the reranker threshold: how many answerable questions get context, and how many
          out-of-scope questions are correctly refused (no context -> no LLM call)

Run:  eval "$(node scripts/prepare-test-db.mjs)"; uv run python -m tests.eval.runner
      uv run python -m tests.eval.runner --write-baseline     # after an intended change
"""

import asyncio
import dataclasses
import json
import os
import sys
import uuid
from pathlib import Path
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from cognify_ai.adapters.cross_encoder_reranker import CrossEncoderReranker
from cognify_ai.adapters.extractors import extract
from cognify_ai.adapters.fake_providers import FakeLLM
from cognify_ai.adapters.pg_chunk_search import PgChunkSearch
from cognify_ai.adapters.pg_ingestion_repository import PgIngestionRepository
from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from cognify_ai.application.answer_question import AnswerQuestion, RetrievalParams
from cognify_ai.application.ingest_document import IngestDocument
from cognify_ai.domain.file_types import TXT
from tests.unit.ingestion.helpers import SETTINGS, FakeStore, request_for

HERE = Path(__file__).parent
BASELINE = HERE / "baseline.json"
EMBEDDING_MODEL = "BAAI/bge-small-en-v1.5"
RERANK_MODEL = "cross-encoder/ms-marco-MiniLM-L-6-v2"
NO_GATE = float("-inf")

CONFIGS: dict[str, RetrievalParams] = {
    "vector_only": RetrievalParams(
        use_keyword=False, use_rerank=False, final_top_k=20, relevance_threshold=NO_GATE
    ),
    "hybrid_rrf": RetrievalParams(use_rerank=False, final_top_k=20, relevance_threshold=NO_GATE),
    "hybrid_rrf_rerank": RetrievalParams(final_top_k=20, relevance_threshold=NO_GATE),
}


def _async(url: str) -> str:
    return url.replace("postgresql://", "postgresql+psycopg://", 1)


async def build_corpus(
    app: AsyncEngine, system: AsyncEngine, embedder: SentenceTransformerEmbedder
) -> uuid.UUID:
    """One tenant with every fixture document ingested and marked READY. Returns the tenant."""
    org = uuid.uuid4()
    async with system.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO organizations (id, name, slug, updated_at)"
                " VALUES (:id, 'Eval', :slug, now())"
            ),
            {"id": org, "slug": f"eval-{org.hex[:10]}"},
        )
    store = FakeStore()
    use_case = IngestDocument(
        repository=PgIngestionRepository(app),
        store=store,
        extractor=extract,
        embedder=embedder,
        settings=dataclasses.replace(SETTINGS, chunk_target_tokens=50),
    )
    for path in sorted((HERE / "fixtures").glob("*.txt")):
        doc, content = uuid.uuid4(), path.read_bytes()
        async with system.begin() as conn:
            await conn.execute(
                text(
                    """INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes,
                         checksum_sha256, storage_key, status, updated_at)
                       VALUES (:id, :org, :name, 'text/plain', :size, :sum, :key,
                               'QUEUED', now())"""
                ),
                {
                    "id": doc,
                    "org": org,
                    "name": path.name,
                    "size": len(content),
                    "sum": uuid.uuid4().hex * 2,
                    "key": f"tenants/{org}/documents/{doc}/original",
                },
            )
        _, request = request_for(content, TXT, document_id=doc, tenant=org)
        store.objects[request.storage_key] = content
        outcome = await use_case.run(org, request, attempt=1)
        assert outcome.status == "completed", path.name
    async with system.begin() as conn:
        await conn.execute(
            text("UPDATE documents SET status = 'READY' WHERE organization_id = :org"), {"org": org}
        )
    return org


def _rank(filenames: list[str], expected: list[str]) -> int | None:
    for i, name in enumerate(filenames, start=1):
        if name in expected:
            return i
    return None


async def evaluate(
    app: AsyncEngine,
    system: AsyncEngine,
    embedder: SentenceTransformerEmbedder,
    reranker: CrossEncoderReranker,
) -> dict[str, Any]:
    cases = json.loads((HERE / "cases.json").read_text())
    tenant = await build_corpus(app, system, embedder)
    answerer = AnswerQuestion(
        search=PgChunkSearch(app),
        embedder=embedder,
        reranker=reranker,
        llm=FakeLLM(),
        params=RetrievalParams(),
    )
    answerable = [c for c in cases if c["expected"]]
    report: dict[str, Any] = {"configs": {}, "cases": len(cases), "answerable": len(answerable)}

    top_scores: dict[str, float] = {}
    top_docs: dict[str, str] = {}
    for name, params in CONFIGS.items():
        ranks: list[int | None] = []
        for case in answerable:
            result = await answerer.retrieve(tenant, case["question"], params=params)
            ranks.append(_rank([sc.chunk.filename for sc in result.chunks], case["expected"]))
        n = len(ranks)
        report["configs"][name] = {
            "hit@1": sum(1 for r in ranks if r == 1) / n,
            "hit@3": sum(1 for r in ranks if r is not None and r <= 3) / n,
            "hit@5": sum(1 for r in ranks if r is not None and r <= 5) / n,
            "mrr": round(sum(1 / r for r in ranks if r) / n, 4),
        }
    for case in cases:
        result = await answerer.retrieve(
            tenant, case["question"], params=CONFIGS["hybrid_rrf_rerank"]
        )
        top_scores[case["question"]] = result.chunks[0].score if result.chunks else NO_GATE
        top_docs[case["question"]] = result.chunks[0].chunk.filename if result.chunks else "-"

    # Sweep thresholds to see the trade-off between answering and refusing.
    sweep = []
    for t in [x / 2 for x in range(-24, 13)]:
        ok = sum(1 for c in answerable if top_scores[c["question"]] >= t) / len(answerable)
        out = [c for c in cases if not c["expected"]]
        refused = sum(1 for c in out if top_scores[c["question"]] < t) / len(out)
        sweep.append(
            {"threshold": t, "answerable_pass": round(ok, 3), "refusal": round(refused, 3)}
        )
    report["threshold_sweep"] = sweep
    report["per_question"] = [
        {
            "question": c["question"],
            "expected": c["expected"],
            "top_score": round(top_scores[c["question"]], 2),
            "top_doc": top_docs[c["question"]],
        }
        for c in cases
    ]
    report["top_scores"] = {
        "answerable_min": round(min(top_scores[c["question"]] for c in answerable), 2),
        "out_of_scope_max": round(
            max(top_scores[c["question"]] for c in cases if not c["expected"]), 2
        ),
    }
    at = next(
        (s for s in sweep if s["threshold"] == RetrievalParams().relevance_threshold), sweep[0]
    )
    report["gate"] = {
        "threshold": at["threshold"],
        **{k: at[k] for k in ("answerable_pass", "refusal")},
    }
    return report


async def run() -> dict[str, Any]:
    app_url, system_url = (
        os.environ["COGNIFY_TEST_DB_APP_URL"],
        os.environ["COGNIFY_TEST_DB_SYSTEM_URL"],
    )
    app, system = create_async_engine(_async(app_url)), create_async_engine(_async(system_url))
    try:
        embedder = SentenceTransformerEmbedder(EMBEDDING_MODEL)
        embedder.load()
        reranker = CrossEncoderReranker(RERANK_MODEL)
        reranker.load()
        return await evaluate(app, system, embedder, reranker)
    finally:
        await app.dispose()
        await system.dispose()


def main() -> None:
    report = asyncio.run(run())
    summary = {k: v for k, v in report.items() if k not in ("threshold_sweep", "per_question")}
    sys.stdout.write(json.dumps(summary, indent=2) + "\n")
    sys.stdout.write("threshold  answerable_pass  refusal\n")
    for s in report["threshold_sweep"]:
        sys.stdout.write(f"{s['threshold']:>9}  {s['answerable_pass']:>15}  {s['refusal']:>7}\n")
    if "--verbose" in sys.argv:
        for q in report["per_question"]:
            ok = "OK " if (q["top_doc"] in q["expected"]) == bool(q["expected"]) else "BAD"
            sys.stdout.write(f"{ok} {q['top_score']:>7}  {q['top_doc']:<22} {q['question']}\n")
    if "--write-baseline" in sys.argv:
        BASELINE.write_text(json.dumps(summary, indent=2) + "\n")
        sys.stdout.write(f"wrote {BASELINE}\n")


if __name__ == "__main__":
    main()
