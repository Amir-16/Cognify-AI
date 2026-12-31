import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { type RedisClientType } from 'redis';
import {
  type AiOperation,
  type AiStreamEvent,
} from '../../src/modules/answers/ports/ai-service.port';
import { REDIS_CLIENT } from '../../src/infrastructure/redis/redis.tokens';
import { PLANS } from '../../src/modules/usage/plans';
import { QuotaService } from '../../src/modules/usage/quota.service';
import { periodOf } from '../../src/modules/usage/usage-period';
import { ApiClient, newUser, type SessionBody, signedUpClient } from './api-client';
import { readIntEnv } from './int-env';
import { createTestApp, type TestApp } from './test-app';

const DOC = '0192a000-0000-7000-8000-0000000000d1';
const CHUNK = '0192a000-0000-7000-8000-0000000000c1';
const citation = {
  number: 1,
  chunkId: CHUNK,
  documentId: DOC,
  filename: 'policy.pdf',
  pageNumber: 3,
  sectionTitle: null,
  snippet: 'Refunds within 30 days.',
  score: 4.2,
};
const FLASH = 'gemini-2.5-flash';
const operations: AiOperation[] = [
  { kind: 'llm.condense', model: FLASH, inputTokens: 100, outputTokens: 20, units: 0 },
  { kind: 'embedding.query', model: 'bge', inputTokens: 12, outputTokens: 0, units: 0 },
  { kind: 'rerank', model: 'ce', inputTokens: 0, outputTokens: 0, units: 20 },
  { kind: 'llm.generate', model: FLASH, inputTokens: 2000, outputTokens: 300, units: 0 },
];
// Shadow prices: condense = 80 micro-USD, generate = 1350 micro-USD (see pricing.ts).
const EXPECTED_COST = 1430;

const answered: AiStreamEvent[] = [
  { type: 'meta', searchQuery: 'refund window', condensed: false },
  { type: 'token', text: 'Thirty days' },
  { type: 'citations', answer: 'Thirty days [1]', citations: [citation] },
  { type: 'usage', promptVersion: 'answer_v1', model: FLASH, inputTokens: 2000, outputTokens: 300 },
  { type: 'operations', operations },
  { type: 'done' },
];

interface Problem {
  status: number;
  code: string;
  detail?: string;
  resource?: string;
  limit?: number;
  used?: number;
  resetsAt?: string;
}

describe('Usage metering, quotas and the usage dashboard (integration)', () => {
  let t: TestApp;
  let redis: RedisClientType;
  const system = new Client({ connectionString: readIntEnv().systemUrl });
  const period = periodOf(new Date());

  beforeAll(async () => {
    t = await createTestApp();
    redis = t.moduleRef.get<RedisClientType>(REDIS_CLIENT);
    await system.connect();
  });
  afterAll(async () => {
    await system.end();
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
    t.ai.streamCalls.length = 0;
    t.ai.calls.length = 0;
    t.ai.streamScript = { events: answered };
  });

  const orgOf = (s: SessionBody): string => s.activeOrganization?.id ?? '';
  const counterKey = (org: string, what: 'questions' | 'tokens'): string =>
    `t:${org}:quota:${period.key}:${what}`;

  async function newConversation(client: ApiClient): Promise<string> {
    const res = await client.post('/conversations');
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }
  async function ask(client: ApiClient, conversationId: string, content = 'refund window?') {
    return client.post(`/conversations/${conversationId}/messages`, { content });
  }
  async function askOnce(client: ApiClient, content = 'refund window?') {
    return ask(client, await newConversation(client), content);
  }

  /** Writes events straight into the table, as if earlier traffic had happened. */
  async function seedEvents(
    org: string,
    type: string,
    count: number,
    inputTokens = 0,
  ): Promise<void> {
    await system.query(
      `INSERT INTO usage_events
         (id, organization_id, event_type, provider, model, input_tokens, price_version)
       SELECT gen_random_uuid(), $1::uuid, $2, 'google', $3, $4, 'seed'
         FROM generate_series(1, $5)`,
      [org, type, FLASH, inputTokens, count],
    );
  }
  async function events(org: string) {
    const { rows } = await system.query<{
      event_type: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      units: number;
      cost_micros_usd: string;
      user_id: string | null;
      message_id: string | null;
      price_version: string;
    }>(
      `SELECT event_type, model, input_tokens, output_tokens, units, cost_micros_usd, user_id,
              message_id, price_version
         FROM usage_events WHERE organization_id = $1 ORDER BY event_type, model`,
      [org],
    );
    return rows;
  }
  async function join(owner: { client: ApiClient; session: SessionBody }, role: string) {
    const invitee = newUser('usagemate');
    const invited = await owner.client.post('/invitations', { email: invitee.email, role });
    const token = (invited.body as { acceptUrl: string }).acceptUrl.split('#token=')[1] ?? '';
    const client = await new ApiClient(t.server).init();
    await client.post('/auth/signup', { ...invitee, organizationName: 'Own org' });
    await client.post('/invitations/accept', { token });
    await client.post('/auth/switch-organization', { organizationId: orgOf(owner.session) });
    return client;
  }

  describe('recording usage', () => {
    it('a finished answer records the question and every operation, priced and attributed', async () => {
      const { client, session } = await signedUpClient(t.server, 'rec');
      const res = await askOnce(client);
      expect(res.status).toBe(200);

      const rows = await events(orgOf(session));
      expect(rows.map((r) => r.event_type)).toEqual([
        'chat.question',
        'embedding.query',
        'llm.condense',
        'llm.generate',
        'rerank',
      ]);
      const byType = Object.fromEntries(rows.map((r) => [r.event_type, r]));
      expect(byType['llm.generate']).toMatchObject({
        model: FLASH,
        input_tokens: 2000,
        output_tokens: 300,
        cost_micros_usd: '1350',
      });
      expect(byType['llm.condense']?.cost_micros_usd).toBe('80');
      expect(byType.rerank).toMatchObject({ units: 20, cost_micros_usd: '0' });
      expect(byType['embedding.query']?.cost_micros_usd).toBe('0');
      for (const row of rows) {
        expect(row.user_id).toBe(session.user.id);
        expect(row.message_id).not.toBeNull();
        expect(row.price_version).toBe('2026-12');
      }
    });

    it('records the work of a "not found" answer, and still counts it as a question', async () => {
      const { client, session } = await signedUpClient(t.server, 'nf');
      t.ai.streamScript = {
        events: [
          { type: 'meta', searchQuery: 'q', condensed: false },
          { type: 'no_answer', answer: 'Not found.', usage: null },
          { type: 'operations', operations: operations.slice(1, 3) },
          { type: 'done' },
        ],
      };
      expect((await askOnce(client)).status).toBe(200);
      expect((await events(orgOf(session))).map((r) => r.event_type)).toEqual([
        'chat.question',
        'embedding.query',
        'rerank',
      ]);
    });

    it('a failed answer records the work done but does NOT spend a question', async () => {
      const { client, session } = await signedUpClient(t.server, 'fail');
      t.ai.streamScript = {
        events: [
          { type: 'meta', searchQuery: 'q', condensed: false },
          { type: 'operations', operations: operations.slice(1, 3) },
          { type: 'error', code: 'llm_rate_limited', message: 'busy' },
        ],
      };
      await askOnce(client);
      const org = orgOf(session);
      expect((await events(org)).map((r) => r.event_type)).toEqual(['embedding.query', 'rerank']);
      expect(Number((await redis.get(counterKey(org, 'questions'))) ?? 0)).toBe(0); // given back
    });

    it('records non-streaming answers too, and never shows metering details to the client', async () => {
      const { client, session } = await signedUpClient(t.server, 'plain');
      t.ai.next = {
        status: 'answered',
        answer: 'Thirty days [1].',
        citations: [],
        promptVersion: 'answer_v1',
        usage: { model: FLASH, inputTokens: 2000, outputTokens: 300 },
        operations,
      };
      const res = await client.post('/answers', { question: 'refund window?' });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('operations');
      expect((await events(orgOf(session))).map((r) => r.event_type)).toContain('chat.question');
    });

    it('a failing non-streaming answer is not charged either', async () => {
      const { client, session } = await signedUpClient(t.server, 'plainfail');
      t.ai.next = new Error('boom');
      expect((await client.post('/answers', { question: 'hi' })).status).toBe(500);
      expect(await events(orgOf(session))).toHaveLength(0);
      expect(Number((await redis.get(counterKey(orgOf(session), 'questions'))) ?? 0)).toBe(0);
    });
  });

  describe('monthly quotas', () => {
    it('blocks the question that would exceed the plan, before the AI is called or anything is saved', async () => {
      const { client, session } = await signedUpClient(t.server, 'qfull');
      const org = orgOf(session);
      await seedEvents(org, 'chat.question', PLANS.free.questionsPerMonth);
      const id = await newConversation(client);

      const res = await ask(client, id);
      expect(res.status).toBe(429);
      expect(res.headers['content-type']).toContain('application/problem+json');
      const problem = res.body as Problem;
      expect(problem).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        resource: 'questions',
        limit: PLANS.free.questionsPerMonth,
        used: PLANS.free.questionsPerMonth,
        resetsAt: period.end.toISOString(),
      });
      expect(problem.detail).toContain('300');
      const retryAfter = Number(res.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(31 * 24 * 3600);

      expect(t.ai.streamCalls).toHaveLength(0);
      const conv = await client.get(`/conversations/${id}`);
      expect((conv.body as { messages: unknown[] }).messages).toHaveLength(0);
    });

    it('blocks when the token budget is used up', async () => {
      const { client, session } = await signedUpClient(t.server, 'tfull');
      await seedEvents(orgOf(session), 'llm.generate', 1, PLANS.free.tokensPerMonth);
      const res = await askOnce(client);
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ code: 'QUOTA_EXCEEDED', resource: 'tokens' });
    });

    it('lets the last question through, then blocks the next one', async () => {
      const { client, session } = await signedUpClient(t.server, 'edge');
      await seedEvents(orgOf(session), 'chat.question', PLANS.free.questionsPerMonth - 1);
      expect((await askOnce(client)).status).toBe(200);
      expect((await askOnce(client)).status).toBe(429);
    });

    it('cannot be beaten by concurrent requests: exactly the remaining questions get through', async () => {
      const { client, session } = await signedUpClient(t.server, 'race');
      await seedEvents(orgOf(session), 'chat.question', PLANS.free.questionsPerMonth - 2);
      const ids = await Promise.all([1, 2, 3, 4, 5].map(() => newConversation(client)));
      const results = await Promise.all(ids.map((id) => ask(client, id)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 429, 429, 429]);
      expect(t.ai.streamCalls).toHaveLength(2);
    });

    it('does not leak a reserved question when the turn cannot start (404, busy, ...)', async () => {
      const { client, session } = await signedUpClient(t.server, 'leak');
      await seedEvents(orgOf(session), 'chat.question', PLANS.free.questionsPerMonth - 1);
      for (let i = 0; i < 3; i += 1) {
        expect((await ask(client, randomUUID())).status).toBe(404);
      }
      expect((await askOnce(client)).status).toBe(200); // the one remaining question is still there
    });

    it('limits an organization to its per-minute burst, shared by all its members', async () => {
      const owner = await signedUpClient(t.server, 'burst');
      const colleague = await join(owner, 'MEMBER');
      const turns: { client: ApiClient; id: string }[] = [];
      for (let i = 0; i < 6; i += 1) {
        for (const client of [owner.client, colleague]) {
          turns.push({ client, id: await newConversation(client) });
        }
      }
      // Each member sends 6 questions, alternating: 12 in a minute against a limit of 10.
      const results: { status: number; body: unknown }[] = [];
      for (const { client, id } of turns) {
        const res = await ask(client, id);
        results.push({ status: res.status, body: res.body });
      }
      const limit = PLANS.free.questionsPerMinute;
      expect(results.slice(0, limit).every((r) => r.status === 200)).toBe(true);
      expect(results.slice(limit).map((r) => r.status)).toEqual([429, 429]);
      expect(results[limit]?.body).toMatchObject({ code: 'ORG_RATE_LIMITED' });
    });

    it('a paid plan raises the limits', async () => {
      const { client, session } = await signedUpClient(t.server, 'pro');
      const org = orgOf(session);
      await system.query(`UPDATE organizations SET plan = 'pro' WHERE id = $1`, [org]);
      await seedEvents(org, 'chat.question', PLANS.free.questionsPerMonth + 50);
      expect((await askOnce(client)).status).toBe(200);
      const quota = await client.get('/usage/quota');
      expect(quota.body).toMatchObject({
        plan: 'pro',
        quotas: { questions: { limit: PLANS.pro.questionsPerMonth } },
      });
    });

    it('an unknown plan name gets the free limits, not unlimited ones', async () => {
      const { client, session } = await signedUpClient(t.server, 'weird');
      await system.query(`UPDATE organizations SET plan = 'platinum' WHERE id = $1`, [
        orgOf(session),
      ]);
      const quota = await client.get('/usage/quota');
      expect(quota.body).toMatchObject({ plan: 'free' });
    });

    it('counts tokens after an answer, so the next check sees them', async () => {
      const { client, session } = await signedUpClient(t.server, 'tok');
      const org = orgOf(session);
      await seedEvents(org, 'llm.generate', 1, PLANS.free.tokensPerMonth - 2000);
      expect((await askOnce(client)).status).toBe(200); // 2,420 tokens: now over the budget
      expect(Number(await redis.get(counterKey(org, 'tokens')))).toBe(
        PLANS.free.tokensPerMonth - 2000 + 2420,
      );
      expect((await askOnce(client)).status).toBe(429);
    });

    it('QUOTAS_ENABLED=false keeps recording but stops blocking', async () => {
      const off = await createTestApp({ QUOTAS_ENABLED: 'false' });
      try {
        const { client, session } = await signedUpClient(off.server, 'off');
        await seedEvents(orgOf(session), 'chat.question', PLANS.free.questionsPerMonth + 10);
        off.ai.streamScript = { events: answered };
        expect((await askOnce(client)).status).toBe(200);
        expect(await events(orgOf(session))).not.toHaveLength(0);
      } finally {
        await off.close();
      }
    });
  });

  describe('capacity quotas (documents and storage)', () => {
    const upload = (client: ApiClient, sizeBytes = 1234) =>
      client.post('/documents/uploads', {
        filename: `f-${randomUUID()}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes,
        checksumSha256: randomUUID().replaceAll('-', '').repeat(2),
      });

    async function seedDocuments(
      org: string,
      count: number,
      opts: { sizeBytes?: number; status?: string; age?: string; deleted?: boolean } = {},
    ): Promise<void> {
      await system.query(
        `INSERT INTO documents
           (id, organization_id, filename, mime_type, size_bytes, checksum_sha256, storage_key,
            status, created_at, updated_at, deleted_at)
         SELECT x.id, $1::uuid, 'f' || x.g || '.pdf', 'application/pdf', $2,
                md5(random()::text || x.g) || md5(x.g::text),
                'tenants/' || $1::text || '/documents/' || x.id || '/original',
                $3::document_status, now() - $4::interval, now(),
                CASE WHEN $6::boolean THEN now() ELSE NULL END
           FROM (SELECT gen_random_uuid() AS id, g FROM generate_series(1, $5) g) x`,
        [
          org,
          opts.sizeBytes ?? 1000,
          opts.status ?? 'READY',
          opts.age ?? '0 seconds',
          count,
          opts.deleted ?? false,
        ],
      );
    }

    it('refuses a new document once the plan count is reached', async () => {
      const { client, session } = await signedUpClient(t.server, 'dfull');
      await seedDocuments(orgOf(session), PLANS.free.documents);
      const res = await upload(client);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        resource: 'documents',
        limit: PLANS.free.documents,
        used: PLANS.free.documents,
      });
    });

    it('refuses an upload that would push storage over the plan', async () => {
      const { client, session } = await signedUpClient(t.server, 'sfull');
      await seedDocuments(orgOf(session), 1, { sizeBytes: PLANS.free.storageBytes - 1000 });
      expect((await upload(client, 1000)).status).toBe(201); // exactly fits
      const res = await upload(client, 1001);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'QUOTA_EXCEEDED', resource: 'storageBytes' });
    });

    it('deleted documents and abandoned uploads do not count', async () => {
      const { client, session } = await signedUpClient(t.server, 'free');
      const org = orgOf(session);
      await seedDocuments(org, PLANS.free.documents - 1);
      await seedDocuments(org, 10, { deleted: true });
      await seedDocuments(org, 10, { status: 'PENDING_UPLOAD', age: '3 hours' });
      const first = await upload(client);
      const { TenantDatabase } = await import('../../src/infrastructure/database/tenant-database');
      const { holdings } = await import('../../src/modules/usage/usage-queries');
      const h = await t.moduleRef.get(TenantDatabase).run({ tenantId: org, userId: null }, (tx) => holdings(tx, org, new Date()));
      expect(JSON.stringify(h)).toBe('');
      expect(first.status).toBe(201);
      // ...but a fresh pending upload counts: the plan is now full.
      expect((await upload(client)).status).toBe(403);
    });

    it('resuming an unconfirmed upload does not need free capacity', async () => {
      const { client } = await signedUpClient(t.server, 'resume');
      const body = {
        filename: 'same.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1234,
        checksumSha256: 'a'.repeat(64),
      };
      expect((await client.post('/documents/uploads', body)).status).toBe(201);
      expect((await client.post('/documents/uploads', body)).status).toBe(201);
    });
  });

  describe('the usage dashboard', () => {
    it('matches the database exactly', async () => {
      const owner = await signedUpClient(t.server, 'dash');
      const org = orgOf(owner.session);
      expect((await askOnce(owner.client)).status).toBe(200);
      expect((await askOnce(owner.client)).status).toBe(200);

      const { rows } = await system.query<{ q: string; inp: string; out: string; cost: string }>(
        `SELECT count(*) FILTER (WHERE event_type = 'chat.question') AS q,
                sum(input_tokens) FILTER (WHERE event_type LIKE 'llm.%') AS inp,
                sum(output_tokens) FILTER (WHERE event_type LIKE 'llm.%') AS out,
                sum(cost_micros_usd) AS cost
           FROM usage_events WHERE organization_id = $1`,
        [org],
      );
      const db = rows[0];

      const res = await owner.client.get('/usage/summary');
      expect(res.status).toBe(200);
      const body = res.body as {
        plan: string;
        priceVersion: string;
        totals: Record<string, number>;
        quotas: { questions: { used: number }; tokens: { used: number } };
        byType: { eventType: string; count: number; costMicrosUsd: number }[];
        byDay: { date: string; questions: number; tokens: number; costMicrosUsd: number }[];
        byUser: { userId: string; name: string; questions: number; costMicrosUsd: number }[];
      };
      expect(body.totals).toEqual({
        questions: Number(db?.q),
        llmInputTokens: Number(db?.inp),
        llmOutputTokens: Number(db?.out),
        embeddingTokens: 24,
        costMicrosUsd: Number(db?.cost),
      });
      expect(body.totals).toMatchObject({ questions: 2, costMicrosUsd: 2 * EXPECTED_COST });
      expect(body.quotas.questions.used).toBe(2);
      expect(body.quotas.tokens.used).toBe(2 * 2420);
      expect(body.plan).toBe('free');
      expect(body.priceVersion).toBe('2026-12');
      expect(body.byType.find((r) => r.eventType === 'llm.generate')).toMatchObject({
        count: 2,
        costMicrosUsd: 2700,
      });
      expect(body.byDay).toEqual([
        {
          date: new Date().toISOString().slice(0, 10),
          questions: 2,
          tokens: 2 * 2420,
          costMicrosUsd: 2 * EXPECTED_COST,
        },
      ]);
      expect(body.byUser).toMatchObject([
        { userId: owner.session.user.id, questions: 2, costMicrosUsd: 2 * EXPECTED_COST },
      ]);
      expect(body.byUser[0]?.name).toContain('Test');
    });

    it('shows past months and rejects bad ones', async () => {
      const { client, session } = await signedUpClient(t.server, 'month');
      await system.query(
        `INSERT INTO usage_events (id, organization_id, event_type, provider, model, price_version, created_at)
         VALUES (gen_random_uuid(), $1, 'chat.question', 'internal', 'n/a', 'v1', '2026-02-10T12:00:00Z')`,
        [orgOf(session)],
      );
      const feb = await client.get('/usage/summary?month=2026-02');
      expect(feb.body).toMatchObject({ totals: { questions: 1 } });
      expect(feb.body).toMatchObject({ period: { start: '2026-02-01T00:00:00.000Z' } });
      const current = await client.get('/usage/summary');
      expect(current.body).toMatchObject({ totals: { questions: 0 } });
      for (const bad of ['2026-13', 'garbage', '2026-1']) {
        expect((await client.get(`/usage/summary?month=${bad}`)).status).toBe(400);
      }
      expect((await client.get('/usage/summary?org=other')).status).toBe(400); // unknown field
    });

    it('is for owners and admins only; every member can see the plan status', async () => {
      const owner = await signedUpClient(t.server, 'rbacu');
      const admin = await join(owner, 'ADMIN');
      const member = await join(owner, 'MEMBER');
      const viewer = await join(owner, 'VIEWER');
      expect((await owner.client.get('/usage/summary')).status).toBe(200);
      expect((await admin.get('/usage/summary')).status).toBe(200);
      expect((await member.get('/usage/summary')).status).toBe(403);
      expect((await viewer.get('/usage/summary')).status).toBe(403);
      for (const c of [owner.client, admin, member, viewer]) {
        const res = await c.get('/usage/quota');
        expect(res.status).toBe(200);
        expect(res.body).not.toHaveProperty('byUser'); // no spend details for ordinary members
      }
      const anonymous = await new ApiClient(t.server).init();
      expect((await anonymous.get('/usage/quota')).status).toBe(401);
    });

    it("never includes another organization's usage", async () => {
      const a = await signedUpClient(t.server, 'isoA');
      const b = await signedUpClient(t.server, 'isoB');
      await askOnce(a.client);
      await askOnce(a.client);
      const res = await b.client.get('/usage/summary');
      expect(res.body).toMatchObject({
        totals: { questions: 0, costMicrosUsd: 0 },
        byType: [],
        byDay: [],
        byUser: [],
      });
    });

    it('counts documents and storage live from the documents table', async () => {
      const { client, session } = await signedUpClient(t.server, 'hold');
      await system.query(
        `INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes,
                                checksum_sha256, storage_key, status, updated_at)
         SELECT x.id, $1::uuid, 'a.pdf', 'application/pdf', 5000, $2,
                'tenants/' || $1::text || '/documents/' || x.id || '/original', 'READY', now()
           FROM (SELECT gen_random_uuid() AS id) x`,
        [orgOf(session), 'b'.repeat(64)],
      );
      const res = await client.get('/usage/quota');
      expect(res.body).toMatchObject({
        quotas: { documents: { used: 1 }, storageBytes: { used: 5000 } },
      });
    });
  });

  describe('reconciling Redis from Postgres', () => {
    it('repairs a drifted counter and removes counters of organizations with no usage', async () => {
      const { client, session } = await signedUpClient(t.server, 'recon');
      const org = orgOf(session);
      await askOnce(client);
      await redis.set(counterKey(org, 'questions'), '999'); // drift
      await redis.set(counterKey(org, 'tokens'), '1');
      const ghost = randomUUID();
      await redis.set(counterKey(ghost, 'questions'), '7'); // a leaked reservation

      await t.moduleRef.get(QuotaService).reconcile();

      expect(await redis.get(counterKey(org, 'questions'))).toBe('1');
      expect(await redis.get(counterKey(org, 'tokens'))).toBe('2420');
      expect(await redis.get(counterKey(ghost, 'questions'))).toBeNull();
    });

    it('rebuilds a lost counter from Postgres on first use', async () => {
      const { client, session } = await signedUpClient(t.server, 'lost');
      const org = orgOf(session);
      await seedEvents(org, 'chat.question', PLANS.free.questionsPerMonth);
      await t.resetRedis(); // Redis lost everything
      expect((await askOnce(client)).status).toBe(429); // still enforced, from Postgres
      expect(await redis.get(counterKey(org, 'questions'))).toBe(
        String(PLANS.free.questionsPerMonth),
      );
    });
  });
});
