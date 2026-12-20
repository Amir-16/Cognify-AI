import { type INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { type App } from 'supertest/types';
import { ProblemDetailsFilter } from '../src/common/errors/problem-details.filter';
import { APP_CONFIG } from '../src/config/config.module';
import { HEALTH_INDICATORS, type HealthIndicator } from '../src/modules/health/health-indicator';
import { HealthController } from '../src/modules/health/health.controller';
import { HealthService } from '../src/modules/health/health.service';

/** Boots the real HTTP stack with fake dependencies, so no Docker is needed. */
async function createApp(indicators: HealthIndicator[]): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      HealthService,
      { provide: HEALTH_INDICATORS, useValue: indicators },
      { provide: APP_CONFIG, useValue: { health: { timeoutMs: 100 } } },
      { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    ],
  }).compile();

  const app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
  await app.init();
  return app;
}

describe('Health endpoints (e2e)', () => {
  let app: INestApplication<App>;

  afterEach(async () => {
    await app.close();
  });

  it('GET /health/live returns 200', async () => {
    app = await createApp([]);

    await request(app.getHttpServer()).get('/health/live').expect(200, { status: 'ok' });
  });

  it('GET /health/ready returns 200 when all dependencies are up', async () => {
    app = await createApp([{ name: 'postgres', check: () => Promise.resolve() }]);

    const res = await request(app.getHttpServer()).get('/health/ready').expect(200);

    expect(res.body).toMatchObject({ status: 'ok', checks: { postgres: { status: 'up' } } });
  });

  it('GET /health/ready returns 503 without leaking error details', async () => {
    app = await createApp([
      { name: 'redis', check: () => Promise.reject(new Error('ECONNREFUSED 10.0.0.5:6379')) },
    ]);

    const res = await request(app.getHttpServer()).get('/health/ready').expect(503);

    expect(res.body).toMatchObject({ status: 'error', checks: { redis: { status: 'down' } } });
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
  });

  it('unknown routes return RFC 9457 Problem Details', async () => {
    app = await createApp([]);

    const res = await request(app.getHttpServer())
      .get('/does-not-exist')
      .expect(404)
      .expect('Content-Type', /application\/problem\+json/);

    expect(res.body).toMatchObject({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: 'NOT_FOUND',
      instance: '/does-not-exist',
    });
  });
});
