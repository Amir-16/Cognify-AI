import { Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { REDIS_CLIENT } from './redis.tokens';
import { RedisHealthIndicator } from './redis.health';

const logger = new Logger('Redis');

@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): RedisClientType => {
        const client: RedisClientType = createClient({
          url: config.redis.url,
          // Fail commands immediately while disconnected instead of queueing them.
          disableOfflineQueue: true,
          socket: {
            connectTimeout: 5_000,
            reconnectStrategy: (retries: number) => Math.min(retries * 200, 5_000),
          },
        });
        // Without an 'error' listener, a lost connection would crash the process.
        client.on('error', (err: unknown) => {
          logger.warn({ err }, 'Redis connection error');
        });
        // Connect in the background: the API still starts if Redis is down,
        // and /health/ready reports it until the client reconnects.
        client.connect().catch((err: unknown) => {
          logger.warn({ err }, 'Initial Redis connection failed; retrying');
        });
        return client;
      },
    },
    RedisHealthIndicator,
  ],
  exports: [REDIS_CLIENT, RedisHealthIndicator],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly client: RedisClientType) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.client.isOpen) {
      await this.client.close();
    }
  }
}
