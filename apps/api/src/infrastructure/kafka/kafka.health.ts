import { Inject, Injectable } from '@nestjs/common';
import { type KafkaJS } from '@confluentinc/kafka-javascript';
import { type HealthIndicator } from '../../modules/health/health-indicator';
import { KAFKA } from './kafka.tokens';

@Injectable()
export class KafkaHealthIndicator implements HealthIndicator {
  readonly name = 'kafka';

  constructor(@Inject(KAFKA) private readonly kafka: KafkaJS.Kafka) {}

  /**
   * Opens a short-lived admin connection and fetches cluster metadata.
   * A long-lived admin client would keep reconnecting (and logging) in the
   * background while the broker is down; a fresh one per probe is cheap.
   */
  async check(): Promise<void> {
    const admin = this.kafka.admin();
    await admin.connect();
    try {
      await admin.listTopics();
    } finally {
      await admin.disconnect();
    }
  }
}
