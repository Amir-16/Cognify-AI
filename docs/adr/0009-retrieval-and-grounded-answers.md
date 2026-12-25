# 0009 — Retrieval and grounded answers

- Status: Accepted
- Date: 2026-12-21

## Context

Phase 3 answers a question from a tenant's documents. The answer must cite its sources, say "not found" when the documents don't cover the question, and never let one tenant see another's text. Quality must be measured, not guessed.

## Decisions

1. **Pipeline:** embed the query (bge, with its query prefix) → vector search (top 30) and keyword search (top 30) in parallel → Reciprocal Rank Fusion (k = 60) → cross-encoder rerank of the top 20 → **relevance gate** → prompt → LLM → citation validation. Each stage is a pure function or sits behind a port (`ChunkSearch`, `Reranker`, `LLMProvider`, `QueryEmbedder`).
2. **Keyword search ORs the words.** `websearch_to_tsquery` joins words with AND, so a natural question ("How long do I have to send a product back?") matches nothing unless one chunk contains every word. We rewrite `&` to `|` and let `ts_rank_cd` rank by how many words match. This refines guidelines §8.2; the fixed-code case ("ERR-4091") is covered by an integration test.
3. **Only READY, current, non-deleted documents are searchable** (`status = 'READY' AND chunk.document_version = document.version AND deleted_at IS NULL`). A document being re-indexed, failed or deleted never leaks half-processed text.
4. **Tenant isolation, twice:** every query runs in a transaction with `app.tenant_id` set (forced RLS) AND filters on `organization_id`. The tenant comes from the internal JWT only; the request body is `extra="forbid"`, so a `tenantId` in it is a 422, not ignored. A `documentIds` filter naming another tenant's document simply matches nothing (tested).
5. **Internal JWT:** HS256, 60 s, issuer `cognify-api`, audience `cognify-ai`, algorithm pinned, `exp`/`iat`/`sub`/`tid` required, lifetime capped at 120 s on the verifying side. No configured secret means every request is refused.
6. **The relevance gate runs before the LLM.** If no chunk reaches the threshold, we return `not_found` and make no LLM call (a CLAUDE.md rule). Threshold: cross-encoder logit ≥ **−7.0**, chosen from the evaluation sweep (see below). It is a setting (`RELEVANCE_THRESHOLD`) because it depends on the reranker model and the corpus.
7. **Citations are validated, not trusted.** The prompt numbers the sources; markers pointing at a number we didn't send are removed. An answer with **no** valid citation, or the model's `INSUFFICIENT_CONTEXT`, becomes `not_found` instead of an ungrounded answer.
8. **Documents are data, not instructions.** Sources sit in `<source>` blocks, the system prompt says to ignore instructions inside them, and any `<source>`/`<question>` tag inside a document is neutralised so it can't close the block. The web page renders answers as React text nodes, never HTML.
9. **Provider abstraction.** `GeminiProvider` (official `google-genai`) maps every failure to `LlmUnavailableError` (→ 503). `FakeLLM` exists for local work and tests; production refuses to start with it. Prompt version `answer_v1` is returned with every answer.
10. **Contracts.** `packages/contracts/http/answer-response.json` is parsed by both the zod schema (API) and the pydantic model (AI), like the event fixtures (ADR 0008).
11. **Evaluation lives in the repo.** `apps/ai/tests/eval` has a synthetic corpus, 25 golden questions (19 answerable, 6 out of scope), a runner (`make eval`) and a `baseline.json`; an integration test fails if quality drops by more than one question.

## What the first measurements said (25 questions, ~60 chunks)

| Configuration          | Hit@1 | Hit@3 | MRR   |
| ---------------------- | ----- | ----- | ----- |
| vector only            | 1.00  | 1.00  | 1.000 |
| + keyword, RRF         | 1.00  | 1.00  | 1.000 |
| + cross-encoder rerank | 0.95  | 1.00  | 0.974 |

On this small, easy corpus hybrid search and reranking **do not improve** ranking, and the reranker moved one correct chunk down. The corpus is too small to prove they help at scale; they stay because the guidelines call for them and the gate needs the reranker's absolute scores, which RRF scores can't provide. The sweep shows out-of-scope questions score at most −8.35 and answerable ones at least −8.57 (one borderline), so −7.0 gives 100% refusal and 94.7% answerable pass here. Re-tune when the corpus or model changes: run `make eval`, read the sweep, update the setting, write a new baseline.

## Consequences

- Good: refusal costs no LLM quota; isolation is tested at the SQL level and over HTTP; quality changes are visible in CI.
- Cost: two models in the AI image (about 100 MB more), a reranker pass per question (CPU, tens of ms for 20 chunks).
- Limits: see `PROJECT_GUIDELINES.md` §17 (Phase 3 gaps).
