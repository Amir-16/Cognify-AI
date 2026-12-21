import { type ExecutionContext } from '@nestjs/common';
import { AppError } from '../../../common/http/app-error';
import { CsrfGuard } from './csrf.guard';

function contextFor(method: string, cookie?: string, header?: string): ExecutionContext {
  const req = {
    method,
    cookies: cookie === undefined ? {} : { cog_csrf: cookie },
    get: (name: string) => (name.toLowerCase() === 'x-csrf-token' ? header : undefined),
  };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

describe('CsrfGuard', () => {
  const guard = new CsrfGuard();

  it.each(['GET', 'HEAD', 'OPTIONS'])('lets safe method %s through', (method) => {
    expect(guard.canActivate(contextFor(method))).toBe(true);
  });

  it('accepts a matching cookie and header', () => {
    expect(guard.canActivate(contextFor('POST', 'abc123', 'abc123'))).toBe(true);
  });

  it.each([
    ['no cookie, no header', undefined, undefined],
    ['header only', undefined, 'abc123'],
    ['cookie only', 'abc123', undefined],
    ['mismatch', 'abc123', 'abc124'],
    ['different length', 'abc123', 'abc1234'],
  ])('rejects %s', (_label, cookie, header) => {
    expect(() => guard.canActivate(contextFor('DELETE', cookie, header))).toThrow(AppError);
  });
});
