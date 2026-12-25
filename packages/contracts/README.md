# Event contracts

Golden examples of every Kafka event, shared by both services.

- `fixtures/*.json` are valid event envelopes (payloads as sent on the wire).
- The NestJS tests (`apps/api/src/modules/outbox/events.contract.spec.ts`) and the
  Python tests (`apps/ai/tests/unit/ingestion/test_events_contract.py`) both parse
  every fixture with their own models. If either side changes a field, its test
  fails, so the two codebases cannot drift apart silently.

Changing an event: update both models and the fixture together, and bump the topic
version (`…v2`) for any breaking change. See ADR 0008.

## HTTP responses

`http/answer-response.json` is a golden response of `POST /internal/v1/answer` (Python,
`AnswerResponse`) as read by the NestJS `HttpAiService` (`aiAnswerSchema`). Both sides
parse it in their tests, the same way as the event fixtures.
