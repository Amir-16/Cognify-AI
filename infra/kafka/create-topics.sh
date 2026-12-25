#!/usr/bin/env bash
# Creates the Kafka topics from PROJECT_GUIDELINES.md §4.2. Safe to re-run.
# Auto-creation is disabled on the broker, so a typo in a topic name fails
# loudly instead of silently creating a new topic.
set -euo pipefail

BOOTSTRAP="${KAFKA_BOOTSTRAP:-kafka:19092}"
TOPICS_BIN=/opt/kafka/bin/kafka-topics.sh
THIRTY_DAYS_MS=2592000000

create_topic() {
  local name="$1" partitions="$2"
  shift 2
  "$TOPICS_BIN" --bootstrap-server "$BOOTSTRAP" --create --if-not-exists \
    --topic "$name" --partitions "$partitions" --replication-factor 1 "$@"
}

# Keyed by documentId, so all events for one document stay ordered in a partition.
create_topic document.ingestion.requested.v1 3
create_topic document.ingestion.retry.v1     3
create_topic document.ingestion.started.v1   3
create_topic document.ingestion.completed.v1 3
create_topic document.ingestion.failed.v1    3
create_topic document.deleted.v1             3
# Dead letters are kept longer so they can be inspected and replayed.
create_topic document.ingestion.dlq.v1       3 --config "retention.ms=${THIRTY_DAYS_MS}"
# Keyed by runId; evaluation volume is low.
create_topic evaluation.run.requested.v1     1
create_topic evaluation.run.completed.v1     1

echo "Kafka topics:"
"$TOPICS_BIN" --bootstrap-server "$BOOTSTRAP" --list
