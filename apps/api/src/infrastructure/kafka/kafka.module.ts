import { Module } from '@nestjs/common';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { KAFKA } from './kafka.tokens';
import { KafkaHealthIndicator } from './kafka.health';

/**
 * Kafka client factory (Confluent's librdkafka-based client, KafkaJS-style API).
 * Phase 2 adds the outbox publisher and the status-event consumers.
 */
@Module({
  providers: [
    {
      provide: KAFKA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new KafkaJS.Kafka({
          kafkaJS: {
            clientId: config.kafka.clientId,
            brokers: config.kafka.brokers,
            connectionTimeout: config.health.timeoutMs,
            logLevel: KafkaJS.logLevel.ERROR,
          },
        }),
    },
    KafkaHealthIndicator,
  ],
  exports: [KAFKA, KafkaHealthIndicator],
})
export class KafkaModule {}
