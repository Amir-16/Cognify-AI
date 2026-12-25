import { type CookieOptions, type Response } from 'express';
import { type AppConfig } from '../../config/env';

export const ACCESS_COOKIE = 'cog_at';
export const REFRESH_COOKIE = 'cog_rt';
export const CSRF_COOKIE = 'cog_csrf';
export const CSRF_HEADER = 'x-csrf-token';

/** The refresh cookie is only ever sent to the auth endpoints. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * Why cookies and not localStorage: httpOnly cookies can't be read by
 * JavaScript, so an XSS bug can't steal the session. The cost is CSRF, which
 * SameSite plus the double-submit token (CsrfGuard) handles.
 */
export class AuthCookies {
  constructor(private readonly config: AppConfig) {}

  private base(): CookieOptions {
    return { secure: this.config.auth.cookieSecure, path: '/' };
  }

  setSession(res: Response, accessToken: string, refreshToken: string): void {
    res.cookie(ACCESS_COOKIE, accessToken, {
      ...this.base(),
      httpOnly: true,
      sameSite: 'lax',
      maxAge: this.config.auth.accessTokenTtlSeconds * 1000,
    });
    res.cookie(REFRESH_COOKIE, refreshToken, {
      ...this.base(),
      httpOnly: true,
      // Strict: never sent on cross-site navigation, not even top-level links.
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      maxAge: this.config.auth.refreshTokenTtlDays * 86_400_000,
    });
  }

  /** Readable by the web app's JavaScript (by design), which echoes it in X-CSRF-Token. */
  setCsrf(res: Response, token: string): void {
    res.cookie(CSRF_COOKIE, token, {
      ...this.base(),
      httpOnly: false,
      sameSite: 'lax',
      maxAge: this.config.auth.refreshTokenTtlDays * 86_400_000,
    });
  }

  clearSession(res: Response): void {
    res.clearCookie(ACCESS_COOKIE, { ...this.base(), httpOnly: true, sameSite: 'lax' });
    res.clearCookie(REFRESH_COOKIE, {
      ...this.base(),
      httpOnly: true,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
    });
  }
}

/** Reads a cookie set by cookie-parser, as a string or undefined. */
export function readCookie(cookies: unknown, name: string): string | undefined {
  if (typeof cookies !== 'object' || cookies === null) return undefined;
  const value = (cookies as Record<string, unknown>)[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
