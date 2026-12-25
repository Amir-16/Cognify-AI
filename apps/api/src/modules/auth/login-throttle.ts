import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { type RedisClientType } from 'redis';
import { AppError } from '../../common/http/app-error';
import { REDIS_CLIENT } from '../../infrastructure/redis/redis.tokens';
import { hashToken } from './opaque-token';

/** Failures allowed before the account starts locking. */
export const FREE_ATTEMPTS = 5;
const BASE_LOCK_SECONDS = 30;
const MAX_LOCK_SECONDS = 3600;
/** Failure counter resets after an hour without failures. */
const FAILURE_MEMORY_SECONDS = 3600;

/** 30s, 60s, 120s, ... capped at 1h, starting at the 5th consecutive failure. */
export function lockSecondsFor(failures: number): number {
  if (failures < FREE_ATTEMPTS) return 0;
  return Math.min(BASE_LOCK_SECONDS * 2 ** (failures - FREE_ATTEMPTS), MAX_LOCK_SECONDS);
}

/**
 * Per-account brute-force protection, on top of the per-IP rate limit (which
 * a botnet spreads across thousands of IPs). Keys use a hash of the email,
 * so Redis never holds addresses.
 *
 * Trade-off: an attacker can lock a known account for up to an hour. The
 * cap keeps that bounded; the alternative (no lockout) allows unlimited
 * distributed password guessing.
 */
@Injectable()
export class LoginThrottle {
  private readonly logger = new Logger(LoginThrottle.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: RedisClientType) {}

  /** Throws 429 while the account is locked, 503 if Redis is down (fail closed). */
  async assertNotLocked(email: string): Promise<void> {
    const ttlMs = await this.guard(() => this.redis.pTTL(this.lockKey(email)));
    if (ttlMs > 0) {
      throw new AppError(
        HttpStatus.TOO_MANY_REQUESTS,
        'ACCOUNT_LOCKED',
        'Too many failed sign-in attempts. Try again later.',
        { 'Retry-After': String(Math.ceil(ttlMs / 1000)) },
      );
    }
  }

  async recordFailure(email: string): Promise<void> {
    const failKey = this.failKey(email);
    const [failures] = await this.guard(() =>
      this.redis.multi().incr(failKey).expire(failKey, FAILURE_MEMORY_SECONDS).exec(),
    );
    const lockSeconds = lockSecondsFor(Number(failures));
    if (lockSeconds > 0) {
      await this.guard(() =>
        this.redis.set(this.lockKey(email), '1', {
          expiration: { type: 'EX', value: lockSeconds },
        }),
      );
    }
  }

  async recordSuccess(email: string): Promise<void> {
    await this.guard(() => this.redis.del([this.failKey(email), this.lockKey(email)]));
  }

  private failKey(email: string): string {
    return `auth:fail:${hashToken(email)}`;
  }

  private lockKey(email: string): string {
    return `auth:lock:${hashToken(email)}`;
  }

  private async guard<T>(op: () => Promise<T>): Promise<T> {
    if (!this.redis.isReady) return this.unavailable(new Error('Redis client is not ready'));
    try {
      return await op();
    } catch (err) {
      return this.unavailable(err);
    }
  }

  private unavailable(err: unknown): never {
    this.logger.error({ err }, 'Login throttle unavailable; failing closed');
    throw new AppError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'AUTH_UNAVAILABLE',
      'Sign-in is temporarily unavailable. Try again shortly.',
    );
  }
}
