# 0010. Stream answers over SSE through NestJS and persist conversations there

- **Status:** Accepted
- **Date:** 2026-12-26
- **Phase:** 4

## Context

Phase 3 answers one question at a time, in one response, after the LLM finishes (seconds). Users need
follow-up questions ("and for sale items?"), visible progress, a Stop button, and a history they can
come back to. Constraints: NestJS is the only public backend and owns business data (D1); ai-api is
stateless about conversations; the tenant comes only from the verified token; the LLM output is
untrusted.

## Decision

1. **Transport:** Server-Sent Events end to end: ai-api (`POST /internal/v1/answer/stream`) → NestJS
   (`POST /api/v1/conversations/:id/messages`) → Next.js route handler (pass-through) → browser
   (`fetch` + a small SSE parser, because `EventSource` cannot POST or send the CSRF header).
2. **State lives in NestJS.** Conversations, messages and citations are Prisma tables with forced RLS.
   NestJS sends ai-api the last 3 finished question/answer pairs on every call; ai-api keeps nothing.
3. **Follow-ups:** ai-api first condenses (history + question) into one standalone question (`condense_v1`,
   one short LLM call, only when there is history; on failure it searches with the raw question). The
   answer prompt never sees the history, only the condensed question and the retrieved sources.
4. **Provisional tokens, validated final text.** Citations can only be validated once the answer is
   complete. Tokens stream immediately; the closing `citations` event carries the cleaned text and the UI
   replaces what it streamed. If nothing valid is cited, a `no_answer` event replaces it.
5. **Lifecycle of an assistant message:** inserted as `STREAMING` in one transaction together with the
   user message, then updated to `COMPLETE`, `NOT_FOUND`, `FAILED` or `CANCELLED` in a second one. No
   database transaction is held open while streaming. Stop = the browser aborts the fetch; the abort
   propagates to the upstream call and the partial text is saved as `CANCELLED`. A `STREAMING` row older
   than 3 minutes (server crash) is treated as `FAILED` the next time the conversation is used.
6. **Privacy:** a conversation belongs to its creator. RLS isolates the organization; the service also
   filters on the user, so admins do not read colleagues' chats.
7. **Limits:** question 2000 chars; 200 messages per conversation; 3 pairs / 1500 chars per turn of history;
   one in-flight answer per conversation (409 otherwise); 20 messages per minute per client.

## Alternatives considered

| Option                                      | Why not                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| WebSocket                                   | Needs sticky connections and its own auth handshake; we only stream one direction.                                  |
| Browser talks to ai-api directly            | Breaks "NestJS is the only public backend" (auth, RBAC, quotas, persistence).                                       |
| ai-api stores conversations                 | Splits business data across two services; Prisma owns the schema.                                                   |
| Buffer the full answer, validate, then send | Safest for citations, but removes the point of streaming.                                                           |
| Put chat history into the answer prompt     | Larger prompts and a second prompt-injection path (old turns); the condensed question carries what retrieval needs. |
| Write every token to the database           | Write amplification; a crash loses at most the unsaved tail, which is acceptable.                                   |

## Consequences

- Positive: tokens appear as they are produced; Stop and retry work; failures keep the partial text; one
  place (NestJS) owns persistence, auth and, later, quotas and usage metering.
- Negative / trade-offs: the user briefly sees text that may lose an invalid `[n]` marker or be replaced by
  "not found"; one extra LLM call per follow-up; the SSE hop through NestJS and the Next.js proxy must not
  buffer (headers are set, but proxies in front of production need checking).
- Follow-ups: a source viewer that opens the original page (needs a presigned download endpoint); Phase 5
  token quotas and usage events; Playwright tests for the chat flow; delete conversations' retention policy.
