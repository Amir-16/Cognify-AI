import {
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Request } from 'express';
import { AppError } from '../http/app-error';
import {
  DEFAULT_RATE_LIMIT,
  RATE_LIMIT_KEY,
  type RateLimitOptions,
  SKIP_RATE_LIMIT_KEY,
} from './rate-limit.decorator';
import { RateLimiter } from './rate-limiter';

/**
 * First global guard: rejects floods before any auth work (Argon2 is
 * deliberately expensive, so it must not be reachable without a limit).
 * Keyed by client IP; req.ip honours TRUST_PROXY.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(SKIP_RATE_LIMIT_KEY, targets)) return true;

    const options =
      this.reflector.getAllAndOverride<RateLimitOptions | undefined>(RATE_LIMIT_KEY, targets) ??
      DEFAULT_RATE_LIMIT;
    const req = context.switchToHttp().getRequest<Request>();
    const key = `rl:${options.name}:${req.ip ?? 'unknown'}`;

    let result;
    try {
      result = await this.limiter.hit(key, options.limit, options.windowSeconds);
    } catch (err) {
      if (options.failOpen === true) {
        this.logger.warn({ err, bucket: options.name }, 'Rate limiter unavailable; failing open');
        return true;
      }
      this.logger.error({ err, bucket: options.name }, 'Rate limiter unavailable; failing closed');
      throw new AppError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'RATE_LIMITER_UNAVAILABLE',
        'Temporarily unavailable. Try again shortly.',
      );
    }

    if (!result.allowed) {
      throw new AppError(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        'Too many requests. Try again later.',
        { 'Retry-After': String(result.retryAfterSeconds) },
      );
    }
    return true;
  }
}
