import { type INestApplication } from '@nestjs/common';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { createClient } from 'redis';
import request from 'supertest';
import { type App } from 'supertest/types';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG } from '../../src/config/config.module';
import { type AppConfig } from '../../src/config/env';
import { configureHttp } from '../../src/http';
import { OBJECT_STORAGE } from '../../src/modules/documents/ports/object-storage.tokens';
import { type ObjectStorage } from '../../src/modules/documents/ports/object-storage.port';
import { AI_SERVICE } from '../../src/modules/answers/ports/ai-service.tokens';
import {
  type AiAnswer,
  type AiCaller,
  type AiHistoryTurn,
  type AiService,
  type AiStreamEvent,
} from '../../src/modules/answers/ports/ai-service.port';
import { readIntEnv } from './int-env';

/** In-memory object storage: tests "upload" by registering an object's size. */
export class FakeObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, number>();

  presignUpload(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
    expiresInSeconds: number;
  }) {
    return Promise.resolve({
      url: `http://storage.test/${input.key}?signed=1`,
      method: 'PUT' as const,
      headers: { 'Content-Type': input.contentType },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    });
  }

  head(key: string) {
    const sizeBytes = this.objects.get(key);
    return Promise.resolve(sizeBytes === undefined ? null : { sizeBytes });
  }
}

/** Records what the API would send to the AI service, and replies with a canned answer. */
export class FakeAiService implements AiService {
  readonly calls: { caller: AiCaller; input: { question: string; documentIds?: string[] } }[] = [];
  next: AiAnswer | Error = {
    status: 'answered',
    answer: 'Refunds take thirty days [1].',
    citations: [],
    promptVersion: 'answer_v1',
    usage: null,
    operations: [],
  };

  answer(caller: AiCaller, input: { question: string; documentIds?: string[] }) {
    this.calls.push({ caller, input });
    return this.next instanceof Error ? Promise.reject(this.next) : Promise.resolve(this.next);
  }

  readonly streamCalls: {
    caller: AiCaller;
    input: { question: string; documentIds?: string[]; history: AiHistoryTurn[] };
  }[] = [];
  /** Events the next stream yields. `hang: true` waits (until aborted) after them. */
  streamScript: { events: AiStreamEvent[]; hang?: boolean } = { events: [] };

  async *answerStream(
    caller: AiCaller,
    input: { question: string; documentIds?: string[]; history: AiHistoryTurn[] },
    signal: AbortSignal,
  ): AsyncGenerator<AiStreamEvent> {
    this.streamCalls.push({ caller, input });
    for (const event of this.streamScript.events) yield event;
    if (this.streamScript.hang) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener('abort', () => {
          resolve();
        });
      });
    }
  }
}

export interface TestApp {
  app: INestApplication<App>;
  server: App;
  moduleRef: TestingModule;
  storage: FakeObjectStorage;
  ai: FakeAiService;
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
    INTERNAL_JWT_SECRET: 'integration-internal-secret-at-least-32-chars',
    APP_URL: 'http://localhost:3000',
    COOKIE_SECURE: 'false',
    // No Kafka in these tests: the outbox publisher and consumers stay off.
    BACKGROUND_WORKERS_ENABLED: 'false',
    ...overrides,
  });

  const storage = new FakeObjectStorage();
  const ai = new FakeAiService();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(OBJECT_STORAGE)
    .useValue(storage)
    .overrideProvider(AI_SERVICE)
    .useValue(ai)
    .compile();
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
    storage,
    ai,
    moduleRef,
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
