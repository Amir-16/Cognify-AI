import { describe, expect, it } from 'vitest';
import { getSystemStatus } from './system-status';

const respond =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(Response.json(body, { status }));

describe('getSystemStatus', () => {
  it('reports a healthy API', async () => {
    const status = await getSystemStatus(
      'http://api:4000',
      respond({ status: 'ok', checks: { postgres: { status: 'up', latencyMs: 3 } } }),
    );

    expect(status).toEqual({
      reachable: true,
      healthy: true,
      checks: [{ name: 'postgres', up: true }],
    });
  });

  it('parses a 503 readiness body instead of treating it as unreachable', async () => {
    const status = await getSystemStatus(
      'http://api:4000',
      respond({ status: 'error', checks: { kafka: { status: 'down' } } }, 503),
    );

    expect(status).toMatchObject({ reachable: true, healthy: false });
  });

  it('treats network errors as unreachable', async () => {
    const status = await getSystemStatus('http://api:4000', () =>
      Promise.reject(new TypeError('fetch failed')),
    );

    expect(status).toEqual({ reachable: false });
  });

  it('treats an unexpected body as unreachable', async () => {
    const status = await getSystemStatus('http://api:4000', respond({ hello: 'world' }));

    expect(status).toEqual({ reachable: false });
  });
});
