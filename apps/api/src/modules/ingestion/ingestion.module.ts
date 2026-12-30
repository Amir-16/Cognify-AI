import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { KafkaModule } from '../../infrastructure/kafka/kafka.module';
import { AuditModule } from '../audit/audit.module';
import { UsageModule } from '../usage/usage.module';
import { IngestionEventsConsumer } from './ingestion-events.consumer';
import { IngestionStatusService } from './ingestion-status.service';

@Module({
  imports: [DatabaseModule, KafkaModule, AuditModule, UsageModule],
  providers: [IngestionStatusService, IngestionEventsConsumer],
  exports: [IngestionStatusService],
})
export class IngestionModule {}
