import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { PostgresHealthIndicator } from '../../infrastructure/database/postgres.health';
import { KafkaModule } from '../../infrastructure/kafka/kafka.module';
import { KafkaHealthIndicator } from '../../infrastructure/kafka/kafka.health';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { RedisHealthIndicator } from '../../infrastructure/redis/redis.health';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { StorageHealthIndicator } from '../../infrastructure/storage/storage.health';
import { HEALTH_INDICATORS, type HealthIndicator } from './health-indicator';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

@Module({
  imports: [DatabaseModule, RedisModule, KafkaModule, StorageModule],
  controllers: [HealthController],
  providers: [
    HealthService,
    {
      provide: HEALTH_INDICATORS,
      inject: [
        PostgresHealthIndicator,
        RedisHealthIndicator,
        KafkaHealthIndicator,
        StorageHealthIndicator,
      ],
      useFactory: (...indicators: HealthIndicator[]) => indicators,
    },
  ],
})
export class HealthModule {}
