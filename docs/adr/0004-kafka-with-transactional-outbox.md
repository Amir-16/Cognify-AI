# 0004. Use Kafka (KRaft) with the transactional outbox pattern

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0 (broker and topics), 2 (outbox and consumers)

## Context

Ingestion and evaluation are slow and must not run inside HTTP requests. If the
API writes to the database and then crashes before publishing an event, the
document would be stuck forever.

## Decision

- **Kafka** in single-node KRaft mode locally (no ZooKeeper).
- Topics from `PROJECT_GUIDELINES.md` §4.2 are created by
  `infra/kafka/create-topics.sh`; broker auto-creation is **disabled**, so a typo
  fails loudly.
- From Phase 2, NestJS writes each event to an `outbox_events` table **in the same
  transaction** as the business change. A publisher sends it to Kafka. Delivery is
  at least once, so every consumer is idempotent (`processed_events`).
- Node uses Confluent's `@confluentinc/kafka-javascript` (librdkafka); Python uses
  `aiokafka` (see ADR 0006).

## Alternatives considered

| Option                                 | Why not                                                          |
| -------------------------------------- | ---------------------------------------------------------------- |
| Publish to Kafka directly after commit | An event is lost on a crash between the two                      |
| Redis Streams or BullMQ                | Simpler, but weaker replay, retention and ordering guarantees    |
| RabbitMQ                               | Fine, but the project specifies Kafka and wants log-based replay |
| Postgres as a queue only               | Works at small scale; less learning value and no consumer groups |

## Consequences

- No lost events, plus replay and DLQ inspection.
- Kafka is heavy for MVP scale (~0.5 GB of RAM locally).
- More moving parts: the outbox table, the publisher and idempotency records.
