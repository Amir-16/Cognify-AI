import cookieParser from 'cookie-parser';
import { type NestExpressApplication } from '@nestjs/platform-express';
import { type AppConfig } from './config/env';

export const API_PREFIX = 'api/v1';

/** HTTP settings shared by main.ts and the integration tests, so both run the same stack. */
export function configureHttp(app: NestExpressApplication, config: AppConfig): void {
  // Only trusted proxies (the web BFF) may set X-Forwarded-For, so req.ip,
  // which rate limiting and the audit log use, can't be spoofed by clients.
  app.set('trust proxy', config.trustProxy);
  app.use(cookieParser());
  // Business routes live under /api/v1; health probes stay at a stable root path.
  app.setGlobalPrefix(API_PREFIX, { exclude: ['health/live', 'health/ready'] });
}
