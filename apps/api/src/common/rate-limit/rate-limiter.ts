import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { type RedisClientType } from 'redis';
import { REDIS_CLIENT } from '../../infrastructure/redis/redis.tokens';

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the oldest request in the window expires (when blocked). */
  retryAfterSeconds: number;
}

export class RateLimiterUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Rate limiter backend unavailable', { cause });
    this.name = 'RateLimiterUnavailableError';
  }
}

/**
 * Sliding-window log in a Redis sorted set: one member per request, scored by
 * its timestamp. Unlike a fixed window, a client can't double its quota by
 * bursting at a window boundary. All four commands run in one MULTI, so
 * concurrent requests can't race between "count" and "add".
 *
 * Memory is O(limit) per key, fine for the small limits used here.
 */
@Injectable()
export class RateLimiter {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: RedisClientType) {}

  async hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    if (!this.redis.isReady) {
      throw new RateLimiterUnavailableError(new Error('Redis client is not ready'));
    }
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    try {
      const [, , count, oldest] = await this.redis
        .multi()
        .zRemRangeByScore(key, 0, now - windowMs)
        .zAdd(key, { score: now, value: `${String(now)}:${randomUUID()}` })
        .zCard(key)
        .zRangeWithScores(key, 0, 0)
        .pExpire(key, windowMs)
        .exec();
      const used = Number(count);
      if (used <= limit) return { allowed: true, retryAfterSeconds: 0 };

      const oldestScore = Array.isArray(oldest)
        ? Number((oldest[0] as { score?: unknown } | undefined)?.score ?? now)
        : now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldestScore + windowMs - now) / 1000)),
      };
    } catch (err) {
      throw new RateLimiterUnavailableError(err);
    }
  }
}
