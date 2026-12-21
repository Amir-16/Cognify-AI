import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { KafkaModule } from '../../infrastructure/kafka/kafka.module';
import { OutboxPublisher } from './outbox-publisher';
import { OutboxService } from './outbox.service';

@Module({
  imports: [DatabaseModule, KafkaModule],
  providers: [OutboxService, OutboxPublisher],
  exports: [OutboxService],
})
export class OutboxModule {}
