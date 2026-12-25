import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Request } from 'express';
import { AppError } from '../../../common/http/app-error';
import { AccessTokenService } from '../access-token.service';
import { ACCESS_COOKIE, readCookie } from '../auth.cookies';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

/**
 * Verifies the access-token cookie and attaches the identity to req.auth.
 * This is the ONLY place the tenant id enters the request: from a token we
 * signed, never from a body, path or header the client controls.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: AccessTokenService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<Request>();
    const token = readCookie(req.cookies, ACCESS_COOKIE);
    const auth = token === undefined ? null : await this.tokens.verify(token);
    if (auth === null) {
      // The web client reacts to this code by calling /auth/refresh once.
      throw new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Sign in to continue.');
    }
    req.auth = auth;
    return true;
  }
}
