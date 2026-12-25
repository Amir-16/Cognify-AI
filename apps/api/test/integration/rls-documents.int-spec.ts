import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { readIntEnv } from './int-env';

/**
 * Database-level isolation for the Phase 2 tables, as the real application
 * role: documents, chunks (with embeddings), ingestion jobs, outbox, processed events.
 */
describe('Row-Level Security for documents and ingestion (as cog_app)', () => {
  const env = readIntEnv();
  const app = new Client({ connectionString: env.appUrl });
  const system = new Client({ connectionString: env.systemUrl });
  const orgA = randomUUID();
  const orgB = randomUUID();
  const docA = randomUUID();
  const docB = randomUUID();
  const vector = `[${Array.from({ length: 384 }, () => '0.01').join(',')}]`;
  const checksum = (c: string): string => c.repeat(64);

  async function asTenant<T extends object>(
    tenantId: string | null,
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId ?? '']);
      const res = await app.query<T>(sql, params);
      await app.query('COMMIT');
      return res.rows;
    } catch (err) {
      await app.query('ROLLBACK');
      throw err;
    }
  }

  const key = (org: string, doc: string): string => `tenants/${org}/documents/${doc}/original`;

  async function seed(org: string, doc: string, sum: string): Promise<void> {
    await system.query(
      `INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes, checksum_sha256, storage_key, updated_at)
       VALUES ($1, $2, 'f.pdf', 'application/pdf', 10, $3, $4, now())`,
      [doc, org, checksum(sum), key(org, doc)],
    );
    await system.query(
      `INSERT INTO document_chunks (id, organization_id, document_id, document_version, chunk_index, content, token_count, embedding, embedding_model)
       VALUES (gen_random_uuid(), $1::uuid, $2, 1, 0, 'secret text of ' || $1::text, 3, $3::vector, 'test-model')`,
      [org, doc, vector],
    );
    await system.query(
      `INSERT INTO ingestion_jobs (id, organization_id, document_id, document_version, idempotency_key, updated_at)
       VALUES (gen_random_uuid(), $1, $2, 1, $3, now())`,
      [org, doc, `${doc}:1`],
    );
    await system.query(
      `INSERT INTO outbox_events (id, organization_id, aggregate_type, aggregate_id, event_type, topic, payload)
       VALUES (gen_random_uuid(), $1, 'document', $2, 'x', 'x.v1', '{}')`,
      [org, doc],
    );
    await system.query(
      `INSERT INTO processed_events (consumer_name, event_id, organization_id) VALUES ('t', gen_random_uuid(), $1)`,
      [org],
    );
  }

  beforeAll(async () => {
    await Promise.all([app.connect(), system.connect()]);
    await system.query(
      `INSERT INTO organizations (id, name, slug, updated_at)
       VALUES ($1, 'A', $3, now()), ($2, 'B', $4, now())`,
      [orgA, orgB, `rls-a-${orgA.slice(0, 8)}`, `rls-b-${orgB.slice(0, 8)}`],
    );
    await seed(orgA, docA, 'a');
    await seed(orgB, docB, 'b');
  });
  afterAll(async () => {
    await Promise.all([app.end(), system.end()]);
  });

  it.each(['documents', 'document_chunks', 'ingestion_jobs', 'outbox_events', 'processed_events'])(
    '%s: each tenant sees only its own rows, and none without a tenant',
    async (table) => {
      const a = await asTenant<{ organization_id: string }>(
        orgA,
        `SELECT organization_id FROM ${table}`,
      );
      expect(a.length).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.organization_id))).toEqual(new Set([orgA]));
      const none = await asTenant(null, `SELECT 1 FROM ${table}`);
      expect(none).toHaveLength(0);
    },
  );

  it('chunk text and embeddings of another tenant cannot be read, even by id or by vector search', async () => {
    const byId = await asTenant(
      orgB,
      `SELECT content FROM document_chunks WHERE document_id = $1`,
      [docA],
    );
    expect(byId).toHaveLength(0);
    const nearest = await asTenant<{ content: string }>(
      orgB,
      `SELECT content FROM document_chunks ORDER BY embedding <=> $1::vector LIMIT 10`,
      [vector],
    );
    expect(nearest.map((r) => r.content)).toEqual([`secret text of ${orgB}`]);
  });

  it('cannot insert rows for another tenant', async () => {
    await expect(
      asTenant(
        orgA,
        `INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes, checksum_sha256, storage_key, updated_at)
         VALUES ($1, $2, 'x.pdf', 'application/pdf', 1, $3, $4, now())`,
        [randomUUID(), orgB, checksum('c'), key(orgB, randomUUID())],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(
        orgA,
        `INSERT INTO outbox_events (id, organization_id, aggregate_type, aggregate_id, event_type, topic, payload)
         VALUES (gen_random_uuid(), $1, 'document', 'x', 'x', 'x', '{}')`,
        [orgB],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot update or delete another tenant's documents (matches nothing)", async () => {
    await asTenant(orgA, `UPDATE documents SET filename = 'hacked' WHERE id = $1`, [docB]);
    await asTenant(orgA, `DELETE FROM documents WHERE id = $1`, [docB]);
    const { rows } = await system.query<{ filename: string }>(
      `SELECT filename FROM documents WHERE id = $1`,
      [docB],
    );
    expect(rows[0]?.filename).toBe('f.pdf');
  });

  it("refuses a storage key outside the document's own tenant prefix", async () => {
    await expect(
      asTenant(
        orgA,
        `INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes, checksum_sha256, storage_key, updated_at)
         VALUES ($1, $2, 'x.pdf', 'application/pdf', 1, $3, $4, now())`,
        [randomUUID(), orgA, checksum('d'), key(orgB, randomUUID())],
      ),
    ).rejects.toThrow(/storage_key_tenant_prefix/);
  });

  it('deduplicates active documents per organization but allows re-upload after soft delete', async () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const insert = (id: string) =>
      asTenant(
        orgA,
        `INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes, checksum_sha256, storage_key, updated_at)
         VALUES ($1, $2, 'd.pdf', 'application/pdf', 1, $3, $4, now())`,
        [id, orgA, checksum('e'), key(orgA, id)],
      );
    await insert(id1);
    await expect(insert(id2)).rejects.toThrow(/documents_org_checksum_active_key/);
    await asTenant(orgA, `UPDATE documents SET deleted_at = now() WHERE id = $1`, [id1]);
    await insert(id2);
  });

  it('keeps the outbox and processed-events history append-only for the app role', async () => {
    await expect(asTenant(orgA, `UPDATE outbox_events SET published_at = now()`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asTenant(orgA, `DELETE FROM outbox_events`)).rejects.toThrow(/permission denied/);
    await expect(asTenant(orgA, `DELETE FROM processed_events`)).rejects.toThrow(
      /permission denied/,
    );
    // The publisher role may mark rows published.
    await system.query(`UPDATE outbox_events SET published_at = now() WHERE organization_id = $1`, [
      orgA,
    ]);
  });
});
