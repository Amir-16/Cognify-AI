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
import { KAFKA } from '../../infrastructure/kafka/kafka.tokens';
import { Topic } from '../outbox/events';
import { IngestionStatusService } from './ingestion-status.service';

const GROUP_ID = 'cognify-api-ingestion-status';
const MAX_BACKOFF_MS = 30_000;

/**
 * Kafka plumbing only: reads the worker's progress topics and hands each
 * message to IngestionStatusService. The offset is committed when the handler
 * returns, so a crash re-delivers the message (at-least-once) and the
 * service's idempotency makes that safe.
 */
@Injectable()
export class IngestionEventsConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(IngestionEventsConsumer.name);
  private consumer: KafkaJS.Consumer | null = null;
  private stopping = false;
  private loop: Promise<void> | null = null;

  constructor(
    @Inject(KAFKA) private readonly kafka: KafkaJS.Kafka,
    private readonly status: IngestionStatusService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.workers.enabled) return;
    this.loop = this.run();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await this.consumer?.disconnect().catch(() => undefined);
    await this.loop;
  }

  private isStopping(): boolean {
    return this.stopping;
  }

  private async run(): Promise<void> {
    let backoffMs = 1000;
    while (!this.stopping) {
      try {
        const consumer = this.kafka.consumer({
          kafkaJS: { groupId: GROUP_ID, fromBeginning: true, autoCommit: true },
        });
        this.consumer = consumer;
        await consumer.connect();
        await consumer.subscribe({
          topics: [Topic.IngestionStarted, Topic.IngestionCompleted, Topic.IngestionFailed],
        });
        await consumer.run({
          eachMessage: async ({ message }) => {
            await this.handleWithRetry(message.value);
          },
        });
        this.logger.log('Ingestion status consumer running');
        backoffMs = 1000;
        // run() returns once the consumer is started; wait here until shutdown or failure.
        while (!this.isStopping()) await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (err) {
        this.logger.warn(
          { err, retryInMs: backoffMs },
          'Ingestion status consumer failed; retrying',
        );
        await this.consumer?.disconnect().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  }

  /**
   * Transient failures (database down) are retried with backoff for as long as
   * we are running, so the offset is only committed after the status is applied.
   */
  private async handleWithRetry(value: Buffer | null): Promise<void> {
    let parsed: unknown = null;
    try {
      parsed = value === null ? null : JSON.parse(value.toString('utf8'));
    } catch {
      this.logger.warn('Dropping a message that is not valid JSON');
      return;
    }
    let backoffMs = 500;
    while (!this.stopping) {
      try {
        await this.status.handle(parsed);
        return;
      } catch (err) {
        this.logger.error(
          { err, retryInMs: backoffMs },
          'Applying ingestion event failed; retrying',
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  }
}
