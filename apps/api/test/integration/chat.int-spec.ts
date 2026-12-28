import { type AiStreamEvent } from '../../src/modules/answers/ports/ai-service.port';
import { ApiClient, newUser, type SessionBody, signedUpClient } from './api-client';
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
const usage = { model: 'fake-llm', inputTokens: 10, outputTokens: 5 };

const answered = (text: string): AiStreamEvent[] => [
  { type: 'meta', searchQuery: 'refund window', condensed: false },
  ...text.split(' ').map((w, i): AiStreamEvent => ({ type: 'token', text: i ? ` ${w}` : w })),
  { type: 'citations', answer: `${text} [1]`, citations: [citation] },
  { type: 'usage', promptVersion: 'answer_v1', ...usage },
  { type: 'done' },
];

/** supertest buffers a finished SSE body as text. */
function parseSse(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((b) => b.includes('event:'))
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? '{}';
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

interface ConversationBody {
  id: string;
  title: string | null;
  messages: {
    id: string;
    role: string;
    content: string;
    status: string;
    errorCode: string | null;
    citations: { number: number; filename: string; pageNumber: number | null }[];
  }[];
}

describe('Chat: conversations and streaming messages (integration, AI service faked)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
    t.ai.streamCalls.length = 0;
    t.ai.streamScript = { events: [] };
  });

  async function newConversation(client: ApiClient): Promise<string> {
    const res = await client.post('/conversations');
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }
  async function conversation(client: ApiClient, id: string): Promise<ConversationBody> {
    const res = await client.get(`/conversations/${id}`);
    expect(res.status).toBe(200);
    return res.body as ConversationBody;
  }
  async function ask(client: ApiClient, id: string, content: string) {
    const res = await client.post(`/conversations/${id}/messages`, { content });
    return { res, events: parseSse(res.text) };
  }
  async function joinAs(owner: { client: ApiClient; session: SessionBody }, role: string) {
    const invitee = newUser('chatmate');
    const invited = await owner.client.post('/invitations', { email: invitee.email, role });
    const token = (invited.body as { acceptUrl: string }).acceptUrl.split('#token=')[1] ?? '';
    const client = await new ApiClient(t.server).init();
    await client.post('/auth/signup', { ...invitee, organizationName: 'Own org' });
    await client.post('/invitations/accept', { token });
    await client.post('/auth/switch-organization', {
      organizationId: owner.session.activeOrganization?.id ?? '',
    });
    return client;
  }

  it('streams events in order and saves the answer with its citations', async () => {
    const { client } = await signedUpClient(t.server, 'chat');
    const id = await newConversation(client);
    t.ai.streamScript = { events: answered('Refunds take thirty days') };

    const { res, events } = await ask(client, id, '  How long do refunds take?  ');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const names = events.map((e) => e.event);
    expect(names[0]).toBe('start');
    expect(names).toContain('citations');
    expect(names.at(-1)).toBe('done');
    expect(events.at(-1)?.data).toMatchObject({ status: 'COMPLETE' });

    const saved = await conversation(client, id);
    expect(saved.title).toBe('How long do refunds take?');
    expect(saved.messages.map((m) => [m.role, m.status])).toEqual([
      ['USER', 'COMPLETE'],
      ['ASSISTANT', 'COMPLETE'],
    ]);
    expect(saved.messages[1]?.content).toBe('Refunds take thirty days [1]');
    expect(saved.messages[1]?.citations).toMatchObject([
      { number: 1, filename: 'policy.pdf', pageNumber: 3 },
    ]);
  });

  it('sends earlier finished turns as history, and tenant/user come from the token', async () => {
    const { client, session } = await signedUpClient(t.server, 'hist');
    const id = await newConversation(client);
    t.ai.streamScript = { events: answered('Thirty days') };
    await ask(client, id, 'refund window?');
    await ask(client, id, 'and for sale items?');

    expect(t.ai.streamCalls[0]?.input.history).toEqual([]);
    expect(t.ai.streamCalls[1]?.input.history).toEqual([
      { role: 'user', content: 'refund window?' },
      { role: 'assistant', content: 'Thirty days [1]' },
    ]);
    expect(t.ai.streamCalls[1]?.caller).toMatchObject({
      tenantId: session.activeOrganization?.id,
      userId: session.user.id,
    });
  });

  it('records "not found" answers without citations', async () => {
    const { client } = await signedUpClient(t.server, 'nf');
    const id = await newConversation(client);
    t.ai.streamScript = {
      events: [
        { type: 'meta', searchQuery: 'q', condensed: false },
        { type: 'no_answer', answer: 'I could not find that.', usage: null },
        { type: 'done' },
      ],
    };
    const { events } = await ask(client, id, 'weather?');
    expect(events.at(-1)?.data).toMatchObject({ status: 'NOT_FOUND' });
    const saved = await conversation(client, id);
    expect(saved.messages[1]).toMatchObject({ status: 'NOT_FOUND', citations: [] });
  });

  it('keeps partial text when the AI fails mid-stream, then retry completes it', async () => {
    const { client } = await signedUpClient(t.server, 'retry');
    const id = await newConversation(client);
    t.ai.streamScript = {
      events: [
        { type: 'token', text: 'Refunds ta' },
        { type: 'error', code: 'llm_unavailable', message: 'The language model is unavailable.' },
      ],
    };
    const failed = await ask(client, id, 'refund window?');
    expect(failed.events.map((e) => e.event)).toContain('error');
    expect(failed.events.at(-1)?.data).toMatchObject({ status: 'FAILED' });

    let saved = await conversation(client, id);
    const bad = saved.messages[1];
    expect(bad).toMatchObject({
      status: 'FAILED',
      content: 'Refunds ta',
      errorCode: 'llm_unavailable',
    });
    // A failed reply is not offered to the model as history.
    t.ai.streamScript = { events: answered('Thirty days') };
    const retried = await client.post(`/conversations/${id}/messages/${bad?.id ?? ''}/retry`);
    expect(retried.status).toBe(200);
    expect(t.ai.streamCalls.at(-1)?.input).toMatchObject({
      question: 'refund window?',
      history: [],
    });

    saved = await conversation(client, id);
    expect(saved.messages.map((m) => [m.role, m.status])).toEqual([
      ['USER', 'COMPLETE'],
      ['ASSISTANT', 'COMPLETE'],
    ]);
  });

  it('refuses to retry a reply that succeeded', async () => {
    const { client } = await signedUpClient(t.server, 'noretry');
    const id = await newConversation(client);
    t.ai.streamScript = { events: answered('Thirty days') };
    await ask(client, id, 'q?');
    const good = (await conversation(client, id)).messages[1]?.id ?? '';
    const res = await client.post(`/conversations/${id}/messages/${good}/retry`);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'NOTHING_TO_RETRY' });
  });

  it('retries with the same document scope as the original question', async () => {
    const { client } = await signedUpClient(t.server, 'scope');
    const id = await newConversation(client);
    t.ai.streamScript = {
      events: [
        { type: 'error', code: 'llm_unavailable', message: 'The language model is unavailable.' },
      ],
    };
    const first = await client.post(`/conversations/${id}/messages`, {
      content: 'refund window?',
      documentIds: [DOC],
    });
    expect(first.status).toBe(200);
    const bad = (await conversation(client, id)).messages[1]?.id ?? '';

    t.ai.streamScript = { events: answered('Thirty days') };
    await client.post(`/conversations/${id}/messages/${bad}/retry`);
    expect(t.ai.streamCalls.at(-1)?.input).toMatchObject({ documentIds: [DOC] });
  });

  it('lets only one of two simultaneous sends start an answer', async () => {
    const { client } = await signedUpClient(t.server, 'race');
    const id = await newConversation(client);
    t.ai.streamScript = { events: [{ type: 'token', text: 'Refunds ' }], hang: true };

    const a = client.startPost(`/conversations/${id}/messages`, { content: 'one?' });
    const b = client.startPost(`/conversations/${id}/messages`, { content: 'two?' });
    const settle = (r: typeof a) =>
      r.then(
        (res) => res.status,
        () => 0,
      );
    const results = Promise.all([settle(a), settle(b)]);
    await new Promise((r) => setTimeout(r, 800));
    const streaming = (await conversation(client, id)).messages.filter(
      (m) => m.role === 'ASSISTANT',
    );
    expect(streaming).toHaveLength(1);
    a.abort();
    b.abort();
    await results;
  });

  it('saves a cancelled reply when the browser disconnects mid-stream', async () => {
    const { client } = await signedUpClient(t.server, 'stop');
    const id = await newConversation(client);
    t.ai.streamScript = { events: [{ type: 'token', text: 'Refunds ' }], hang: true };

    const req = client.startPost(`/conversations/${id}/messages`, { content: 'refunds?' });
    const done = req.then(
      () => undefined,
      () => undefined,
    );
    await new Promise((r) => setTimeout(r, 500));
    req.abort();
    await done;

    let status = '';
    for (let i = 0; i < 40 && status !== 'CANCELLED'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await conversation(client, id)).messages[1]?.status ?? '';
    }
    expect(status).toBe('CANCELLED');
    expect((await conversation(client, id)).messages[1]?.content).toBe('Refunds ');
  });

  it('is private to its author: colleagues (even admins) and other tenants get 404', async () => {
    const owner = await signedUpClient(t.server, 'priv');
    const id = await newConversation(owner.client);
    t.ai.streamScript = { events: answered('Thirty days') };
    await ask(owner.client, id, 'secret question');

    const admin = await joinAs(owner, 'ADMIN');
    const outsider = (await signedUpClient(t.server, 'outsider')).client;
    for (const other of [admin, outsider]) {
      expect((await other.get(`/conversations/${id}`)).status).toBe(404);
      expect((await other.delete(`/conversations/${id}`)).status).toBe(404);
      const send = await other.post(`/conversations/${id}/messages`, { content: 'hi' });
      expect(send.status).toBe(404);
      const list = await other.get('/conversations');
      expect((list.body as { items: { id: string }[] }).items.map((c) => c.id)).not.toContain(id);
    }
    expect(t.ai.streamCalls).toHaveLength(1); // the 404s never reached the AI service
  });

  it('lists newest activity first, paginates, and hides deleted conversations', async () => {
    const { client } = await signedUpClient(t.server, 'list');
    const ids = [await newConversation(client), await newConversation(client)];
    await newConversation(client);
    expect((await client.delete(`/conversations/${ids[0] ?? ''}`)).status).toBe(204);

    const page = await client.get('/conversations?limit=1');
    const body = page.body as { items: { id: string }[]; nextCursor: string | null };
    expect(body.items).toHaveLength(1);
    expect(body.nextCursor).not.toBeNull();
    const rest = await client.get(`/conversations?limit=5&cursor=${body.nextCursor ?? ''}`);
    const all = [...body.items, ...(rest.body as { items: { id: string }[] }).items].map(
      (c) => c.id,
    );
    expect(all).toHaveLength(2);
    expect(all).not.toContain(ids[0]);
    expect((await client.get('/conversations?cursor=garbage')).status).toBe(400);
  });

  it('validates input: empty, too long, and a body that tries to choose the tenant', async () => {
    const { client } = await signedUpClient(t.server, 'val');
    const id = await newConversation(client);
    for (const body of [
      { content: '   ' },
      { content: 'x'.repeat(2001) },
      { content: 'hi', organizationId: '0192a000-0000-7000-8000-0000000000b1' },
    ]) {
      expect((await client.post(`/conversations/${id}/messages`, body)).status).toBe(400);
    }
    expect((await client.get('/conversations/not-a-uuid')).status).toBe(400);
    expect(t.ai.streamCalls).toHaveLength(0);
  });

  it('requires authentication', async () => {
    const anonymous = await new ApiClient(t.server).init();
    expect((await anonymous.get('/conversations')).status).toBe(401);
    expect((await anonymous.post('/conversations')).status).toBe(401);
  });
});
