import type { NextRequest } from 'next/server';
import { getServerEnv } from '../../../../lib/server-env';

/**
 * Backend-for-frontend proxy. The browser only ever talks to this origin, so
 * the auth cookies are first-party (SameSite works, no CORS) and the API
 * itself stays off the public internet. API_INTERNAL_URL is read at request
 * time, so one built image works in any environment.
 */
export const dynamic = 'force-dynamic';

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'cookie',
  'idempotency-key',
  'user-agent',
  'x-csrf-token',
];
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'retry-after',
  'x-request-id',
  'cache-control',
  'x-accel-buffering',
];

async function proxy(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const target = new URL(
    `/api/v1/${path.map(encodeURIComponent).join('/')}`,
    getServerEnv().API_INTERNAL_URL,
  );
  target.search = req.nextUrl.search;

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Only the entry closest to us was added by infrastructure we control; anything
  // to its left is client-supplied and must not reach the rate limiter or audit log.
  const forwardedFor = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
  if (forwardedFor) headers.set('x-forwarded-for', forwardedFor);

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : null,
      redirect: 'manual',
      cache: 'no-store',
      // The browser pressed Stop or left: abort the upstream request so the API cancels the answer.
      signal: req.signal,
    });
  } catch {
    return Response.json(
      { type: 'about:blank', title: 'Bad Gateway', status: 502, code: 'API_UNREACHABLE' },
      { status: 502, headers: { 'content-type': 'application/problem+json' } },
    );
  }

  const out = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(upstream.status === 204 ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as PUT, proxy as DELETE };
