import { describe, expect, it } from 'vitest';
import { ApiError, readCookieValue, toApiError } from './api';

describe('readCookieValue', () => {
  it('finds a cookie among several', () => {
    expect(readCookieValue('a=1; cog_csrf=abc%3D; b=2', 'cog_csrf')).toBe('abc=');
  });
  it('returns undefined when absent', () => {
    expect(readCookieValue('a=1', 'cog_csrf')).toBeUndefined();
  });
});

describe('toApiError', () => {
  it('maps Problem Details to ApiError', async () => {
    const res = Response.json(
      { code: 'INVALID_CREDENTIALS', detail: 'Incorrect email or password.' },
      { status: 401 },
    );
    const err = await toApiError(res);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Incorrect email or password.',
    });
  });
  it('survives a non-JSON body', async () => {
    const err = await toApiError(new Response('boom', { status: 502 }));
    expect(err).toMatchObject({ status: 502, code: 'UNKNOWN' });
  });
});
