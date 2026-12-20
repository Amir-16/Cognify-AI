import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { APP_CONFIG } from './config/config.module';
import { type AppConfig } from './config/env';
import { loadLocalEnv } from './config/load-local-env';

export const API_PREFIX = 'api/v1';

async function bootstrap(): Promise<void> {
  loadLocalEnv();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.disable('x-powered-by');

  // Business routes live under /api/v1; health probes stay at a stable root path.
  app.setGlobalPrefix(API_PREFIX, { exclude: ['health/live', 'health/ready'] });

  // On SIGTERM, stop accepting requests and close pools before exiting.
  app.enableShutdownHooks();

  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.port, '0.0.0.0');
  app.get(Logger).log(`API listening on port ${config.port}`, 'Bootstrap');
}

bootstrap().catch((err: unknown) => {
  // The logger may not exist yet (e.g. invalid config), so write to stderr directly.
  process.stderr.write(
    `Failed to start API: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
