import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type KafkaJS } from '@confluentinc/kafka-javascript';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { SystemDatabase } from '../../infrastructure/database/system-database';
import { KAFKA } from '../../infrastructure/kafka/kafka.tokens';

interface OutboxRow {
  id: string;
  topic: string;
  aggregate_id: string;
  payload: unknown;
}

/** Published rows are kept this long for debugging, then pruned. */
const RETENTION_DAYS = 7;
const MAX_BACKOFF_MS = 30_000;

/**
 * The read half of the outbox: polls unpublished rows of EVERY tenant and
 * sends them to Kafka. It runs as cog_system (BYPASSRLS) because it is not
 * acting for any one tenant; the purpose is named and logged (ADR 0007).
 *
 * Delivery is at-least-once: if we crash after sending but before marking a
 * row published, it is sent again. Consumers deduplicate on eventId.
 *
 * Scaling note: FOR UPDATE SKIP LOCKED lets several publishers share the
 * queue, but then per-document ordering is no longer guaranteed. Run ONE
 * publisher until that matters (see guidelines §17, Phase 2 scalability).
 */
@Injectable()
export class OutboxPublisher implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxPublisher.name);
  private producer: KafkaJS.Producer | null = null;
  private stopping = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private lastPrune = 0;

  constructor(
    @Inject(KAFKA) private readonly kafka: KafkaJS.Kafka,
    private readonly systemDb: SystemDatabase,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.workers.enabled) return;
    // Never block or fail application startup because Kafka is slow to come up.
    this.loop = this.run();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loop;
    await this.producer?.disconnect().catch(() => undefined);
  }

  /**
   * Publishes one batch and returns how many rows were sent. Throws after
   * committing partial progress if Kafka rejected a row, so the caller backs off.
   * Exposed for tests.
   */
  async publishBatch(producer: Pick<KafkaJS.Producer, 'send'>): Promise<number> {
    const { sent, error } = await this.systemDb.run('outbox.publish', async (tx) => {
      const rows = await tx.$queryRaw<OutboxRow[]>`
        SELECT id, topic, aggregate_id, payload
        FROM outbox_events
        WHERE published_at IS NULL
        ORDER BY created_at, id
        LIMIT ${this.config.workers.outboxBatchSize}
        FOR UPDATE SKIP LOCKED`;

      let sentCount = 0;
      // One message per send, in order: keeps per-key ordering simple and lets a
      // poison row be identified. Batch throughput is not a Phase 2 concern.
      for (const row of rows) {
        try {
          await producer.send({
            topic: row.topic,
            messages: [{ key: row.aggregate_id, value: JSON.stringify(row.payload) }],
          });
        } catch (err) {
          // Record why, keep what was already sent (this transaction still commits),
          // and leave the rest for the next poll so ordering is preserved.
          const message = err instanceof Error ? err.message.slice(0, 500) : 'send failed';
          await tx.$executeRaw`UPDATE outbox_events
            SET attempts = attempts + 1, last_error = ${message}
            WHERE id = ${row.id}::uuid`;
          return { sent: sentCount, error: err };
        }
        await tx.$executeRaw`UPDATE outbox_events
          SET published_at = now(), attempts = attempts + 1, last_error = NULL
          WHERE id = ${row.id}::uuid`;
        sentCount += 1;
      }
      return { sent: sentCount, error: null };
    });
    if (error !== null) throw error instanceof Error ? error : new Error('Kafka send failed');
    return sent;
  }

  private async run(): Promise<void> {
    let backoffMs = 0;
    while (!this.stopping) {
      try {
        this.producer ??= await this.connect();
        const sent = await this.publishBatch(this.producer);
        backoffMs = 0;
        await this.pruneOccasionally();
        // Drain quickly while there is work; otherwise wait for the poll interval.
        if (sent > 0) continue;
      } catch (err) {
        backoffMs = Math.min(backoffMs === 0 ? 1000 : backoffMs * 2, MAX_BACKOFF_MS);
        this.logger.warn({ err, retryInMs: backoffMs }, 'Outbox publish failed; will retry');
        await this.producer?.disconnect().catch(() => undefined);
        this.producer = null;
      }
      await this.sleep(Math.max(backoffMs, this.config.workers.outboxPollIntervalMs));
    }
  }

  private async connect(): Promise<KafkaJS.Producer> {
    const producer = this.kafka.producer({
      // Idempotent producer: broker-side dedup of retried sends within a session.
      kafkaJS: { idempotent: true, acks: -1 },
    });
    await producer.connect();
    this.logger.log('Outbox publisher connected to Kafka');
    return producer;
  }

  private async pruneOccasionally(): Promise<void> {
    if (Date.now() - this.lastPrune < 60_000) return;
    this.lastPrune = Date.now();
    await this.systemDb.run('outbox.publish', async (tx) => {
      await tx.$executeRaw`DELETE FROM outbox_events
        WHERE published_at IS NOT NULL
          AND published_at < now() - make_interval(days => ${RETENTION_DAYS})`;
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
