import { Inject, Injectable } from '@nestjs/common';
import { type RedisClientType } from 'redis';
import { type HealthIndicator } from '../../modules/health/health-indicator';
import { REDIS_CLIENT } from './redis.tokens';

@Injectable()
export class RedisHealthIndicator implements HealthIndicator {
  readonly name = 'redis';

  constructor(@Inject(REDIS_CLIENT) private readonly client: RedisClientType) {}

  async check(): Promise<void> {
    if (!this.client.isReady) {
      throw new Error('Redis client is not connected');
    }
    await this.client.ping();
  }
}
