import { createParamDecorator, type ExecutionContext, HttpStatus } from '@nestjs/common';
import { type Request } from 'express';
import { type AuthContext, type TenantAuthContext } from '../../../common/http/auth-context';
import { AppError } from '../../../common/http/app-error';

function authOf(ctx: ExecutionContext): AuthContext {
  const auth = ctx.switchToHttp().getRequest<Request>().auth;
  // Only reachable if a route is @Public() but still asks for the caller: a bug.
  if (!auth) throw new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Sign in first.');
  return auth;
}

/** The authenticated caller (organization optional). */
export const CurrentAuth = createParamDecorator((_: unknown, ctx: ExecutionContext) => authOf(ctx));

/** The authenticated caller with an active organization; 403 if there is none. */
export const TenantAuth = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): TenantAuthContext => {
    const auth = authOf(ctx);
    if (auth.tenantId === null || auth.role === null) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'NO_ACTIVE_ORGANIZATION',
        'Select or create an organization first.',
      );
    }
    return { ...auth, tenantId: auth.tenantId, role: auth.role };
  },
);
