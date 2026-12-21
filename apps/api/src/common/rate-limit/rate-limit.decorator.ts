import { SetMetadata } from '@nestjs/common';

export interface RateLimitOptions {
  /** Bucket name, part of the Redis key. */
  name: string;
  /** Max requests per window, per client IP. */
  limit: number;
  windowSeconds: number;
  /**
   * When Redis is unavailable: true lets the request through (availability
   * first), false rejects it with 503 (security first). Auth routes fail closed,
   * because an unlimited login endpoint invites credential stuffing.
   */
  failOpen?: boolean;
}

export const RATE_LIMIT_KEY = 'cognify:rate-limit';
export const SKIP_RATE_LIMIT_KEY = 'cognify:skip-rate-limit';

/** Per-route limit. Routes without one get DEFAULT_RATE_LIMIT. */
export const RateLimit = (options: RateLimitOptions): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_KEY, options);

/** For infrastructure endpoints (health probes) that orchestrators call constantly. */
export const SkipRateLimit = (): MethodDecorator & ClassDecorator =>
  SetMetadata(SKIP_RATE_LIMIT_KEY, true);

export const DEFAULT_RATE_LIMIT: RateLimitOptions = {
  name: 'global',
  limit: 600,
  windowSeconds: 60,
  failOpen: true,
};
