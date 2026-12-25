import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'cognify:is-public';

/**
 * Opts a route out of AuthGuard. Everything is authenticated by default,
 * so forgetting a decorator fails safe (401), never open.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);
