import { type INestApplication } from '@nestjs/common';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createClient } from 'redis';
import request from 'supertest';
import { type App } from 'supertest/types';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG } from '../../src/config/config.module';
import { type AppConfig } from '../../src/config/env';
import { configureHttp } from '../../src/http';
import { readIntEnv } from './int-env';

export interface TestApp {
  app: INestApplication<App>;
  server: App;
  /** Empties Redis (rate limits, lockouts) so suites don't affect each other. */
  resetRedis(): Promise<void>;
  close(): Promise<void>;
}

/** The real AppModule, real guards, real Postgres and Redis. */
export async function createTestApp(overrides: Record<string, string> = {}): Promise<TestApp> {
  const env = readIntEnv();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL: env.appUrl,
    DATABASE_SYSTEM_URL: env.systemUrl,
    REDIS_URL: env.redisUrl,
    KAFKA_BROKERS: '127.0.0.1:1', // not used in these tests
    S3_BUCKET: 'cognify-test',
    JWT_ACCESS_SECRET: 'integration-test-secret-at-least-32-characters',
    APP_URL: 'http://localhost:3000',
    COOKIE_SECURE: 'false',
    ...overrides,
  });

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  configureHttp(app, app.get<AppConfig>(APP_CONFIG));
  await app.init();

  const redis = createClient({ url: env.redisUrl });
  await redis.connect();
  // The app's Redis client connects in the background; wait until it's ready.
  await waitFor(async () => {
    const res = await request(app.getHttpServer()).get('/health/ready');
    return (
      (res.body as { checks?: { redis?: { status?: string } } }).checks?.redis?.status === 'up'
    );
  });

  return {
    app: app as unknown as INestApplication<App>,
    server: app.getHttpServer() as App,
    resetRedis: async () => {
      await redis.flushDb();
    },
    close: async () => {
      await redis.close();
      await app.close();
    },
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the test app to become ready');
}
