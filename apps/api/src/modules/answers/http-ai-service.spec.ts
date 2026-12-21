import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { jwtVerify } from 'jose';
import { type AppConfig } from '../../config/env';
import { HttpAiService } from './http-ai-service';
import { INTERNAL_AUDIENCE, INTERNAL_ISSUER, InternalTokenService } from './internal-token.service';
import { type AiCaller } from './ports/ai-service.port';

const SECRET = 'z'.repeat(40);
const caller: AiCaller = {
  userId: '0192a000-0000-7000-8000-0000000000a1',
  tenantId: '0192a000-0000-7000-8000-0000000000b1',
  role: 'MEMBER',
  requestId: 'req-123',
};
const validBody = {
  status: 'answered',
  answer: 'Yes [1].',
  citations: [
    {
      number: 1,
      chunkId: '0192a000-0000-7000-8000-0000000000c1',
      documentId: '0192a000-0000-7000-8000-0000000000d1',
      filename: 'a.pdf',
      pageNumber: 1,
      sectionTitle: null,
      snippet: 's',
      score: 1,
    },
  ],
  promptVersion: 'answer_v1',
  usage: null,
};

interface Seen {
  headers: IncomingMessage['headers'];
  body: string;
  url: string | undefined;
}

describe('HttpAiService', () => {
  let server: Server;
  let seen: Seen | undefined;
  let respond: (status: number, body: unknown, delayMs?: number) => void;
  let next: { status: number; body: unknown; delayMs: number };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen = { headers: req.headers, body: Buffer.concat(chunks).toString(), url: req.url };
        setTimeout(() => {
          res.writeHead(next.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(next.body));
        }, next.delayMs);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    respond = (status, body, delayMs = 0) => {
      next = { status, body, delayMs };
    };
  });
  afterAll(() => {
    server.close();
  });
  beforeEach(() => {
    seen = undefined;
    respond(200, validBody);
  });

  function service(timeoutMs = 5000): HttpAiService {
    const config = {
      ai: {
        baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
        internalJwtSecret: SECRET,
        requestTimeoutMs: timeoutMs,
      },
    } as AppConfig;
    return new HttpAiService(config, new InternalTokenService(config));
  }

  it('sends a short-lived signed token; the tenant is in the token, not in the body', async () => {
    const answer = await service().answer(caller, { question: 'refund?' });

    expect(answer.status).toBe('answered');
    expect(seen?.url).toBe('/internal/v1/answer');
    expect(seen?.headers['x-request-id']).toBe('req-123');
    expect(JSON.parse(seen?.body ?? '{}')).toEqual({ question: 'refund?' });
    expect(seen?.body).not.toContain(caller.tenantId);

    const bearer = (seen?.headers.authorization ?? '').replace('Bearer ', '');
    const { payload } = await jwtVerify(bearer, new TextEncoder().encode(SECRET), {
      issuer: INTERNAL_ISSUER,
      audience: INTERNAL_AUDIENCE,
      algorithms: ['HS256'],
    });
    expect(payload).toMatchObject({ sub: caller.userId, tid: caller.tenantId, rid: 'req-123' });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeLessThanOrEqual(60);
  });

  it('forwards the document filter', async () => {
    await service().answer(caller, { question: 'q', documentIds: [caller.userId] });
    expect(JSON.parse(seen?.body ?? '{}')).toEqual({ question: 'q', documentIds: [caller.userId] });
  });

  it.each([503, 500, 429])('maps upstream %i to 503 AI_SERVICE_UNAVAILABLE', async (status) => {
    respond(status, { detail: 'secret internal detail' });
    await expect(service().answer(caller, { question: 'q' })).rejects.toMatchObject({
      status: 503,
      response: { code: 'AI_SERVICE_UNAVAILABLE' },
    });
  });

  it('maps a rejected request (422) to 502 without leaking the upstream detail', async () => {
    respond(422, { detail: 'secret internal detail' });
    const err = (await service()
      .answer(caller, { question: 'q' })
      .catch((e: unknown) => e)) as { status: number; response: unknown };
    expect(err.status).toBe(502);
    expect(JSON.stringify(err.response)).not.toContain('secret');
  });

  it('maps an unexpected response shape to 502', async () => {
    respond(200, { status: 'weird' });
    await expect(service().answer(caller, { question: 'q' })).rejects.toMatchObject({
      status: 502,
      response: { code: 'AI_SERVICE_ERROR' },
    });
  });

  it('times out with 504', async () => {
    respond(200, validBody, 300);
    await expect(service(50).answer(caller, { question: 'q' })).rejects.toMatchObject({
      status: 504,
      response: { code: 'AI_SERVICE_TIMEOUT' },
    });
  });

  it('maps an unreachable service to 503', async () => {
    const config = {
      ai: { baseUrl: 'http://127.0.0.1:1', internalJwtSecret: SECRET, requestTimeoutMs: 2000 },
    } as AppConfig;
    const svc = new HttpAiService(config, new InternalTokenService(config));
    await expect(svc.answer(caller, { question: 'q' })).rejects.toMatchObject({ status: 503 });
  });
});
