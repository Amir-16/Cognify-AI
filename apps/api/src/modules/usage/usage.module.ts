import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../common/rate-limit/rate-limit.module';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { QuotaService } from './quota.service';
import { UsageController } from './usage.controller';
import { UsageReconciler } from './usage-reconciler';
import { UsageService } from './usage.service';

@Module({
  imports: [DatabaseModule, RedisModule, RateLimitModule],
  controllers: [UsageController],
  providers: [UsageService, QuotaService, UsageReconciler],
  exports: [UsageService, QuotaService],
})
export class UsageModule {}
