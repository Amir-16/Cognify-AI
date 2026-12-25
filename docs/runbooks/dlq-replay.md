# Runbook: ingestion dead-letter queue (DLQ)

## What lands in the DLQ

A document whose processing kept failing for a **temporary** reason (storage or database
unavailable, timeouts) on all 5 attempts. Corrupt or unsupported files never reach the DLQ:
they fail immediately with a clear reason and are not retried.

When a message is dead-lettered, the worker also reports a failure to the API, so the user sees
the document as **Failed – "We couldn't process this file right now"** and can press **Retry**.
Nobody is left looking at a document stuck in "Processing".

## Alert signal

Log line `ingestion_dead_lettered` (JSON, level error) from `ai-worker`. Phase 8 turns this into a
metric and an alert. Until then:

```bash
docker compose logs ai-worker | grep ingestion_dead_lettered
```

## 1. Fix the cause first

Replaying while storage or Postgres is still down just fills the DLQ again. Check
`/health/ready` of the API and `docker compose ps`.

## 2. Look at what is waiting

```bash
docker compose exec ai-worker python -m cognify_ai.cli.dlq inspect
```

One JSON line per message: document id, tenant id, number of attempts and the error code.
It never prints file names or contents.

## 3. Replay

```bash
# everything
docker compose exec ai-worker python -m cognify_ai.cli.dlq replay
# one document, or a limited batch
docker compose exec ai-worker python -m cognify_ai.cli.dlq replay --document-id <uuid>
docker compose exec ai-worker python -m cognify_ai.cli.dlq replay --limit 10
```

Replay republishes the original request to `document.ingestion.requested.v1`. The consumer group
`cognify-ai-dlq-replay` remembers its position, so running it again only handles new DLQ messages.

## Why replay is safe

- Ingestion is idempotent per (document, version): the job row and deterministic chunk ids mean
  a repeated run replaces the same chunks instead of duplicating them.
- Every event the worker sends has a deterministic id, and the API ignores ids it has already
  applied.
- If the user already pressed **Retry** (which creates a new version), the replayed older request
  is skipped as stale.
- A document that was **deleted** in the meantime is skipped.

A successful replay moves a _Failed_ document to _Ready_. Only a result for the current version
can do that.

## If a replay fails again

It lands in the DLQ again with `attempts` reset. Repeated failures for one document with a stable
error code usually mean the file itself is the problem: ask the user to re-upload it.
