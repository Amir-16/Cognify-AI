import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { type Request } from 'express';
import { AppError } from '../../../common/http/app-error';
import { CSRF_COOKIE, CSRF_HEADER, readCookie } from '../auth.cookies';
import { safeEqual } from '../opaque-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Double-submit CSRF check for every state-changing request, including login
 * and signup (login CSRF would sign a victim into the attacker's account).
 *
 * A malicious site can make the browser *send* our cookies, but it can't
 * *read* them, so it can't copy the cookie value into the header.
 * GET /api/v1/auth/csrf issues the cookie.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method)) return true;

    const cookie = readCookie(req.cookies, CSRF_COOKIE);
    const header = req.get(CSRF_HEADER);
    if (cookie === undefined || header === undefined || !safeEqual(cookie, header)) {
      throw new AppError(HttpStatus.FORBIDDEN, 'CSRF_INVALID', 'Missing or invalid CSRF token.');
    }
    return true;
  }
}
