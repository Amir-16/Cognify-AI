import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { ApiClient, newUser, type SessionBody, signedUpClient } from './api-client';
import { readIntEnv } from './int-env';
import { createTestApp, type TestApp } from './test-app';
import { IngestionStatusService } from '../../src/modules/ingestion/ingestion-status.service';
import { OutboxPublisher } from '../../src/modules/outbox/outbox-publisher';

interface DocBody {
  id: string;
  status: string;
  filename: string;
  failureCode: string | null;
  chunkCount: number | null;
}
interface TicketBody {
  document: DocBody;
  upload: { url: string; method: string; headers: Record<string, string>; expiresAt: string };
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('Documents: upload, confirm, status, delete (integration)', () => {
  let t: TestApp;
  let status: IngestionStatusService;
  const db = new Client({ connectionString: readIntEnv().systemUrl });

  beforeAll(async () => {
    t = await createTestApp();
    status = t.moduleRef.get(IngestionStatusService);
    await db.connect();
  });
  afterAll(async () => {
    await db.end();
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
  });

  const fileBody = (name: string, content = name) => ({
    filename: `${name}.pdf`,
    mimeType: 'application/pdf',
    sizeBytes: 1234,
    checksumSha256: sha(`${content}-${randomUUID()}`),
  });

  async function upload(client: ApiClient, body = fileBody('doc')): Promise<TicketBody> {
    const res = await client.post('/documents/uploads', body);
    expect(res.status).toBe(201);
    return res.body as TicketBody;
  }

  /** Uploads, "puts the file in storage" and confirms. */
  async function queued(client: ApiClient): Promise<{ id: string; tenantId: string }> {
    const ticket = await upload(client);
    const { rows } = await db.query<{ storage_key: string; organization_id: string }>(
      'SELECT storage_key, organization_id FROM documents WHERE id = $1',
      [ticket.document.id],
    );
    t.storage.objects.set(rows[0]?.storage_key ?? '', 1234);
    const res = await client.post(`/documents/${ticket.document.id}/confirm`);
    expect(res.status).toBe(202);
    return { id: ticket.document.id, tenantId: rows[0]?.organization_id ?? '' };
  }

  function event(
    type: 'started' | 'completed' | 'failed',
    tenantId: string,
    documentId: string,
    documentVersion = 1,
  ) {
    const payloads = {
      started: {},
      completed: {
        chunkCount: 7,
        pageCount: 3,
        embeddingModel: 'BAAI/bge-small-en-v1.5',
        embeddingTokens: 2800,
      },
      failed: { code: 'CORRUPT_FILE', reason: 'The file is damaged.' },
    };
    return {
      eventId: randomUUID(),
      eventType: `document.ingestion.${type}`,
      version: 1,
      occurredAt: new Date().toISOString(),
      tenantId,
      correlationId: 'test',
      payload: { documentId, documentVersion, ...payloads[type] },
    };
  }

  async function statusOf(id: string): Promise<string> {
    const { rows } = await db.query<{ status: string }>(
      'SELECT status FROM documents WHERE id = $1',
      [id],
    );
    return rows[0]?.status ?? 'MISSING';
  }

  describe('creating an upload', () => {
    it('registers the document and returns a short-lived presigned PUT bound to a tenant-scoped key', async () => {
      const { client, session } = await signedUpClient(t.server, 'up');
      const ticket = await upload(client);
      expect(ticket.document.status).toBe('PENDING_UPLOAD');
      expect(ticket.upload.method).toBe('PUT');
      expect(ticket.upload.headers['Content-Type']).toBe('application/pdf');

      const orgId = session.activeOrganization?.id ?? '';
      const { rows } = await db.query<{ storage_key: string }>(
        'SELECT storage_key FROM documents WHERE id = $1',
        [ticket.document.id],
      );
      expect(rows[0]?.storage_key).toBe(
        `tenants/${orgId}/documents/${ticket.document.id}/original`,
      );
      // The key never contains the user-supplied filename.
      expect(rows[0]?.storage_key).not.toContain('doc.pdf');
    });

    it('rejects unsupported types, wrong MIME types, oversize and empty files, and unknown fields', async () => {
      const { client } = await signedUpClient(t.server, 'bad');
      const base = fileBody('x');
      const cases: [object, number, string][] = [
        [
          { ...base, filename: 'virus.exe', mimeType: 'application/x-msdownload' },
          415,
          'UNSUPPORTED_FILE_TYPE',
        ],
        [{ ...base, mimeType: 'text/html' }, 415, 'FILE_TYPE_MISMATCH'],
        [{ ...base, sizeBytes: 26 * 1024 * 1024 }, 413, 'FILE_TOO_LARGE'],
        [{ ...base, sizeBytes: 0 }, 400, ''],
        [{ ...base, checksumSha256: 'nothex' }, 400, ''],
        [{ ...base, organizationId: randomUUID() }, 400, ''],
      ];
      for (const [body, statusCode, code] of cases) {
        const res = await client.post('/documents/uploads', body);
        expect(res.status).toBe(statusCode);
        if (code) expect(res.body).toMatchObject({ code });
      }
    });

    it('resumes an unconfirmed upload of the same file and rejects a duplicate of a confirmed one', async () => {
      const { client } = await signedUpClient(t.server, 'dup');
      const body = fileBody('same');
      const first = await upload(client, body);
      const again = await upload(client, body);
      expect(again.document.id).toBe(first.document.id);

      const { rows } = await db.query<{ storage_key: string }>(
        'SELECT storage_key FROM documents WHERE id = $1',
        [first.document.id],
      );
      t.storage.objects.set(rows[0]?.storage_key ?? '', 1234);
      expect((await client.post(`/documents/${first.document.id}/confirm`)).status).toBe(202);

      const dup = await client.post('/documents/uploads', body);
      expect(dup.status).toBe(409);
      expect(dup.body).toMatchObject({ code: 'DUPLICATE_DOCUMENT' });
    });

    it('lets two organizations upload the same file independently', async () => {
      const a = await signedUpClient(t.server, 'sameA');
      const b = await signedUpClient(t.server, 'sameB');
      const body = fileBody('shared');
      await upload(a.client, body);
      await upload(b.client, body);
    });

    it('lets viewers read but not upload', async () => {
      const owner = await signedUpClient(t.server, 'own');
      const viewer = await joinAs(owner, 'VIEWER');
      expect((await viewer.post('/documents/uploads', fileBody('v'))).status).toBe(403);
      expect((await viewer.get('/documents')).status).toBe(200);
    });
  });

  async function joinAs(owner: { client: ApiClient; session: SessionBody }, role: string) {
    const invitee = newUser('invitee');
    const invited = await owner.client.post('/invitations', { email: invitee.email, role });
    const token = (invited.body as { acceptUrl: string }).acceptUrl.split('#token=')[1] ?? '';
    const client = await new ApiClient(t.server).init();
    await client.post('/auth/signup', { ...invitee, organizationName: 'Own org' });
    await client.post('/invitations/accept', { token });
    const orgId = owner.session.activeOrganization?.id ?? '';
    const switched = await client.post('/auth/switch-organization', { organizationId: orgId });
    expect(switched.status).toBe(200);
    return client;
  }

  describe('confirming an upload', () => {
    it('refuses to queue a file that is not in storage', async () => {
      const { client } = await signedUpClient(t.server, 'noobj');
      const ticket = await upload(client);
      const res = await client.post(`/documents/${ticket.document.id}/confirm`);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      expect(await statusOf(ticket.document.id)).toBe('PENDING_UPLOAD');
    });

    it('fails an upload whose stored size differs from what was declared', async () => {
      const { client } = await signedUpClient(t.server, 'size');
      const ticket = await upload(client);
      const { rows } = await db.query<{ storage_key: string }>(
        'SELECT storage_key FROM documents WHERE id = $1',
        [ticket.document.id],
      );
      t.storage.objects.set(rows[0]?.storage_key ?? '', 999);
      const res = await client.post(`/documents/${ticket.document.id}/confirm`);
      expect(res.status).toBe(422);
      expect(await statusOf(ticket.document.id)).toBe('FAILED');
    });

    it('queues the document and writes exactly one outbox event, even if confirmed twice', async () => {
      const { client } = await signedUpClient(t.server, 'queue');
      const { id, tenantId } = await queued(client);
      expect((await client.post(`/documents/${id}/confirm`)).status).toBe(202); // idempotent

      expect(await statusOf(id)).toBe('QUEUED');
      const { rows } = await db.query<{ topic: string; payload: Record<string, unknown> }>(
        `SELECT topic, payload FROM outbox_events WHERE aggregate_id = $1`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.topic).toBe('document.ingestion.requested.v1');
      expect(rows[0]?.payload).toMatchObject({
        eventType: 'document.ingestion.requested',
        tenantId,
        payload: { documentId: id, documentVersion: 1, mimeType: 'application/pdf' },
      });
    });
  });

  describe('applying worker events', () => {
    it('moves QUEUED -> PROCESSING -> READY and records chunk and page counts', async () => {
      const { client } = await signedUpClient(t.server, 'flow');
      const { id, tenantId } = await queued(client);
      expect(await status.handle(event('started', tenantId, id))).toBe('applied');
      expect(await statusOf(id)).toBe('PROCESSING');
      expect(await status.handle(event('completed', tenantId, id))).toBe('applied');

      const res = await client.get(`/documents/${id}`);
      expect(res.body).toMatchObject({ status: 'READY', chunkCount: 7, pageCount: 3 });
    });

    it('meters the embedding work once, for the uploader, even if the event is redelivered', async () => {
      const { client, session } = await signedUpClient(t.server, 'meter');
      const { id, tenantId } = await queued(client);
      const completed = event('completed', tenantId, id);
      await status.handle(completed);
      await status.handle(completed); // redelivery
      const { rows } = await db.query<{
        event_type: string;
        input_tokens: number;
        user_id: string;
        model: string;
        cost_micros_usd: string;
      }>(
        `SELECT event_type, input_tokens, user_id, model, cost_micros_usd
           FROM usage_events WHERE organization_id = $1`,
        [tenantId],
      );
      expect(rows).toEqual([
        {
          event_type: 'embedding.document',
          input_tokens: 2800,
          user_id: session.user.id,
          model: 'BAAI/bge-small-en-v1.5',
          cost_micros_usd: '0', // local model: no money, but visible
        },
      ]);
    });

    it('records a user-safe failure reason', async () => {
      const { client } = await signedUpClient(t.server, 'fail');
      const { id, tenantId } = await queued(client);
      await status.handle(event('failed', tenantId, id));
      const res = await client.get(`/documents/${id}`);
      expect(res.body).toMatchObject({
        status: 'FAILED',
        failureCode: 'CORRUPT_FILE',
        failureReason: 'The file is damaged.',
      });
    });

    it('lets a replayed success rescue a FAILED document (DLQ replay)', async () => {
      const { client } = await signedUpClient(t.server, 'replay');
      const { id, tenantId } = await queued(client);
      await status.handle(event('failed', tenantId, id));
      expect(await statusOf(id)).toBe('FAILED');
      expect(await status.handle(event('completed', tenantId, id))).toBe('applied');
      expect(await statusOf(id)).toBe('READY');
    });

    it('is idempotent: a redelivered event changes nothing', async () => {
      const { client } = await signedUpClient(t.server, 'idem');
      const { id, tenantId } = await queued(client);
      const completed = event('completed', tenantId, id);
      expect(await status.handle(completed)).toBe('applied');
      expect(await status.handle(completed)).toBe('duplicate');
      const { rows } = await db.query('SELECT 1 FROM processed_events WHERE event_id = $1', [
        completed.eventId,
      ]);
      expect(rows).toHaveLength(1);
    });

    it('ignores late, stale and out-of-order events', async () => {
      const { client } = await signedUpClient(t.server, 'late');
      const { id, tenantId } = await queued(client);
      await status.handle(event('completed', tenantId, id));
      expect(await status.handle(event('started', tenantId, id))).toBe('ignored'); // late
      expect(await status.handle(event('failed', tenantId, id))).toBe('ignored'); // READY is final
      expect(await status.handle(event('completed', tenantId, id, 99))).toBe('ignored'); // stale version
      expect(await statusOf(id)).toBe('READY');
    });

    it("cannot be used to change another tenant's document", async () => {
      const a = await signedUpClient(t.server, 'evA');
      const b = await signedUpClient(t.server, 'evB');
      const { id } = await queued(a.client);
      const orgB = b.session.activeOrganization?.id ?? '';
      // An event claiming tenant B but naming A's document: RLS hides the row.
      expect(await status.handle(event('completed', orgB, id))).toBe('ignored');
      expect(await statusOf(id)).toBe('QUEUED');
    });

    it('drops malformed events without throwing', async () => {
      expect(await status.handle({ nope: true })).toBe('invalid');
      expect(await status.handle(null)).toBe('invalid');
      const bad = event('completed', randomUUID(), randomUUID());
      bad.payload = { documentId: 'not-a-uuid' } as never;
      expect(await status.handle(bad)).toBe('invalid');
    });
  });

  describe('retry and delete', () => {
    it('retries a failed document under a new version, and refuses other states', async () => {
      const { client } = await signedUpClient(t.server, 'retry');
      const { id, tenantId } = await queued(client);
      expect((await client.post(`/documents/${id}/retry`)).status).toBe(409); // still QUEUED

      await status.handle(event('failed', tenantId, id));
      const res = await client.post(`/documents/${id}/retry`);
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: 'QUEUED', failureCode: null });

      const { rows } = await db.query<{ payload: { payload: { documentVersion: number } } }>(
        `SELECT payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at`,
        [id],
      );
      expect(rows.map((r) => r.payload.payload.documentVersion)).toEqual([1, 2]);
      // The old run's late events no longer apply.
      expect(await status.handle(event('completed', tenantId, id, 1))).toBe('ignored');
    });

    it('soft-deletes, hides the document and emits a purge event', async () => {
      const { client } = await signedUpClient(t.server, 'del');
      const { id } = await queued(client);
      expect((await client.delete(`/documents/${id}`)).status).toBe(204);
      expect((await client.get(`/documents/${id}`)).status).toBe(404);
      const list = await client.get('/documents');
      expect((list.body as { items: DocBody[] }).items.map((d) => d.id)).not.toContain(id);

      const { rows } = await db.query<{ topic: string }>(
        `SELECT topic FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'document.deleted'`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect((await client.delete(`/documents/${id}`)).status).toBe(404);
    });

    it('lets the same file be uploaded again after deletion', async () => {
      const { client } = await signedUpClient(t.server, 'redo');
      const body = fileBody('again');
      const first = await upload(client, body);
      await client.delete(`/documents/${first.document.id}`);
      const second = await upload(client, body);
      expect(second.document.id).not.toBe(first.document.id);
    });
  });

  describe('listing', () => {
    it('paginates newest first with a cursor and filters by status', async () => {
      const { client } = await signedUpClient(t.server, 'page');
      const ids: string[] = [];
      for (let i = 0; i < 3; i++)
        ids.push((await upload(client, fileBody(`p${String(i)}`))).document.id);

      const first = await client.get('/documents?limit=2');
      const page1 = first.body as { items: DocBody[]; nextCursor: string | null };
      expect(page1.items.map((d) => d.id)).toEqual([ids[2], ids[1]]);
      expect(page1.nextCursor).toBe(ids[1]);

      const second = await client.get(`/documents?limit=2&cursor=${page1.nextCursor ?? ''}`);
      const page2 = second.body as { items: DocBody[]; nextCursor: string | null };
      expect(page2.items.map((d) => d.id)).toEqual([ids[0]]);
      expect(page2.nextCursor).toBeNull();

      const filtered = await client.get('/documents?status=READY');
      expect((filtered.body as { items: unknown[] }).items).toHaveLength(0);
      expect((await client.get('/documents?limit=1000')).status).toBe(400);
    });
  });

  describe('tenant isolation (cross-tenant leak tests)', () => {
    it("org B cannot see, confirm, retry or delete org A's document, and cannot learn that it exists", async () => {
      const a = await signedUpClient(t.server, 'leakA');
      const b = await signedUpClient(t.server, 'leakB');
      const { id } = await queued(a.client);

      expect((await b.client.get(`/documents/${id}`)).status).toBe(404);
      expect((await b.client.post(`/documents/${id}/confirm`)).status).toBe(404);
      expect((await b.client.post(`/documents/${id}/retry`)).status).toBe(404);
      expect((await b.client.delete(`/documents/${id}`)).status).toBe(404);
      const list = await b.client.get('/documents');
      expect((list.body as { items: unknown[] }).items).toHaveLength(0);
      expect(await statusOf(id)).toBe('QUEUED'); // untouched
    });

    it('ignores a tenant id supplied in the request', async () => {
      const a = await signedUpClient(t.server, 'tidA');
      const b = await signedUpClient(t.server, 'tidB');
      const orgA = a.session.activeOrganization?.id ?? '';
      const res = await b.client.post('/documents/uploads', {
        ...fileBody('t'),
        organizationId: orgA,
      });
      expect(res.status).toBe(400); // strict schema rejects the field
      const header = await b.client.get(`/documents?organizationId=${orgA}`);
      expect(header.status).toBe(400);
    });
  });

  describe('outbox publisher', () => {
    it('publishes rows in order, marks them published and does not resend them', async () => {
      const { client } = await signedUpClient(t.server, 'pub');
      const { id } = await queued(client);
      const publisher = t.moduleRef.get(OutboxPublisher);
      const sent: { topic: string; key: string }[] = [];
      const producer = {
        send: (record: { topic: string; messages: { key?: unknown }[] }) => {
          sent.push({ topic: record.topic, key: String(record.messages[0]?.key) });
          return Promise.resolve([]);
        },
      };
      await publisher.publishBatch(producer);
      expect(sent).toContainEqual({ topic: 'document.ingestion.requested.v1', key: id });
      const before = sent.length;
      await publisher.publishBatch(producer);
      expect(sent).toHaveLength(before); // nothing left to send
    });

    it('keeps rows after a failed send, records the error, and keeps earlier progress', async () => {
      const { client } = await signedUpClient(t.server, 'pubfail');
      const { id } = await queued(client);
      const publisher = t.moduleRef.get(OutboxPublisher);
      const failing = { send: () => Promise.reject(new Error('broker down')) };
      await expect(publisher.publishBatch(failing)).rejects.toThrow('broker down');
      const { rows } = await db.query<{
        published_at: Date | null;
        attempts: number;
        last_error: string;
      }>('SELECT published_at, attempts, last_error FROM outbox_events WHERE aggregate_id = $1', [
        id,
      ]);
      expect(rows[0]?.published_at).toBeNull();
      expect(rows[0]?.attempts).toBeGreaterThanOrEqual(1);
      expect(rows[0]?.last_error).toContain('broker down');
    });
  });
});
