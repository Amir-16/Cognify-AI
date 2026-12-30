import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../src/common/http/app-error';
import { ApiClient, newUser, type SessionBody, signedUpClient } from './api-client';
import { createTestApp, type TestApp } from './test-app';

describe('Answers: POST /answers (integration, AI service faked)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
    t.ai.calls.length = 0;
  });

  async function joinAs(owner: { client: ApiClient; session: SessionBody }, role: string) {
    const invitee = newUser('invitee');
    const invited = await owner.client.post('/invitations', { email: invitee.email, role });
    const token = (invited.body as { acceptUrl: string }).acceptUrl.split('#token=')[1] ?? '';
    const client = await new ApiClient(t.server).init();
    const signup = await client.post('/auth/signup', { ...invitee, organizationName: 'Own org' });
    await client.post('/invitations/accept', { token });
    const orgId = owner.session.activeOrganization?.id ?? '';
    await client.post('/auth/switch-organization', { organizationId: orgId });
    return { client, userId: (signup.body as SessionBody).user.id };
  }

  it('requires authentication', async () => {
    const anonymous = await new ApiClient(t.server).init();
    expect((await anonymous.post('/answers', { question: 'hi' })).status).toBe(401);
    expect(t.ai.calls).toHaveLength(0);
  });

  it('passes the question on, with tenant and user taken from the token', async () => {
    const { client, session } = await signedUpClient(t.server, 'ask');
    const res = await client.post('/answers', { question: '  What is the refund window?  ' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'answered', promptVersion: 'answer_v1' });
    expect(t.ai.calls).toHaveLength(1);
    expect(t.ai.calls[0]?.input).toEqual({ question: 'What is the refund window?' });
    expect(t.ai.calls[0]?.caller).toMatchObject({
      tenantId: session.activeOrganization?.id,
      userId: session.user.id,
      role: 'OWNER',
    });
  });

  it('refuses a body that tries to choose the tenant', async () => {
    const { client } = await signedUpClient(t.server, 'evil');
    const res = await client.post('/answers', {
      question: 'hi',
      organizationId: '0192a000-0000-7000-8000-0000000000b1',
      tenantId: '0192a000-0000-7000-8000-0000000000b1',
    });
    expect(res.status).toBe(400);
    expect(t.ai.calls).toHaveLength(0);
  });

  it('validates the question and the document filter', async () => {
    const { client } = await signedUpClient(t.server, 'val');
    for (const body of [
      {},
      { question: '' },
      { question: '   ' },
      { question: 'x'.repeat(2001) },
      { question: 'q', documentIds: ['not-a-uuid'] },
      { question: 'q', documentIds: [] },
    ]) {
      expect((await client.post('/answers', body)).status).toBe(400);
    }
    expect(t.ai.calls).toHaveLength(0);
  });

  it('forwards a document filter', async () => {
    const { client } = await signedUpClient(t.server, 'filter');
    const id = '0192a000-0000-7000-8000-0000000000d1';
    await client.post('/answers', { question: 'q', documentIds: [id] });
    expect(t.ai.calls[0]?.input.documentIds).toEqual([id]);
  });

  it('lets viewers ask (chat:use) because they can already read the documents', async () => {
    const owner = await signedUpClient(t.server, 'own');
    const viewer = await joinAs(owner, 'VIEWER');
    expect((await viewer.client.post('/answers', { question: 'hi' })).status).toBe(200);
    expect(t.ai.calls[0]?.caller).toMatchObject({
      role: 'VIEWER',
      tenantId: owner.session.activeOrganization?.id,
    });
  });

  it('turns an AI outage into a Problem Details 503 without internals', async () => {
    const { client } = await signedUpClient(t.server, 'down');
    t.ai.next = new AppError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'AI_SERVICE_UNAVAILABLE',
      'The answer service is temporarily unavailable. Please try again shortly.',
    );
    const res = await client.post('/answers', { question: 'hi' });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
    t.ai.next = {
      status: 'not_found',
      answer: 'none',
      citations: [],
      promptVersion: 'v',
      usage: null,
      operations: [],
    };
  });

  it('rate limits a burst of questions', async () => {
    const { client } = await signedUpClient(t.server, 'burst');
    let limited = 0;
    for (let i = 0; i < 35; i += 1) {
      if ((await client.post('/answers', { question: 'hi' })).status === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
  });
});
