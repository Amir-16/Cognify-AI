import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { readIntEnv } from './int-env';

/** Database-level isolation for conversations, messages and citations, as the app role. */
describe('Row-Level Security for chat tables (as cog_app)', () => {
  const env = readIntEnv();
  const app = new Client({ connectionString: env.appUrl });
  const system = new Client({ connectionString: env.systemUrl });
  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();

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

  async function seed(org: string, user: string): Promise<void> {
    const conv = randomUUID();
    const msg = randomUUID();
    await system.query(
      `INSERT INTO users (id, email, password_hash, full_name, updated_at)
       VALUES ($1, $2, 'x', 'U', now())`,
      [user, `chat-${user}@example.test`],
    );
    await system.query(
      `INSERT INTO conversations (id, organization_id, user_id, title, updated_at)
       VALUES ($1, $2::uuid, $3, 'secret chat of ' || $2::text, now())`,
      [conv, org, user],
    );
    await system.query(
      `INSERT INTO messages (id, organization_id, conversation_id, role, content, updated_at)
       VALUES ($1, $2::uuid, $3, 'USER', 'secret question of ' || $2::text, now())`,
      [msg, org, conv],
    );
    await system.query(
      `INSERT INTO message_citations (id, organization_id, message_id, number, filename, snippet, score)
       VALUES (gen_random_uuid(), $1::uuid, $2, 1, 'f.pdf', 'secret snippet of ' || $1::text, 0.5)`,
      [org, msg],
    );
  }

  beforeAll(async () => {
    await Promise.all([app.connect(), system.connect()]);
    await system.query(
      `INSERT INTO organizations (id, name, slug, updated_at)
       VALUES ($1, 'A', $3, now()), ($2, 'B', $4, now())`,
      [orgA, orgB, `chat-a-${orgA.slice(0, 8)}`, `chat-b-${orgB.slice(0, 8)}`],
    );
    await seed(orgA, userA);
    await seed(orgB, userB);
  });
  afterAll(async () => {
    await Promise.all([app.end(), system.end()]);
  });

  it.each(['conversations', 'messages', 'message_citations'])(
    '%s: each tenant sees only its own rows, and none without a tenant',
    async (table) => {
      const a = await asTenant<{ organization_id: string }>(
        orgA,
        `SELECT organization_id FROM ${table}`,
      );
      expect(a.length).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.organization_id))).toEqual(new Set([orgA]));
      expect(await asTenant(null, `SELECT 1 FROM ${table}`)).toHaveLength(0);
    },
  );

  it("cannot read another tenant's chat text by searching for it", async () => {
    for (const [table, column] of [
      ['conversations', 'title'],
      ['messages', 'content'],
      ['message_citations', 'snippet'],
    ] as const) {
      const rows = await asTenant(orgA, `SELECT 1 FROM ${table} WHERE ${column} LIKE '%' || $1`, [
        orgB,
      ]);
      expect(rows).toHaveLength(0);
    }
  });

  it('cannot insert rows for another tenant', async () => {
    await expect(
      asTenant(
        orgA,
        `INSERT INTO conversations (id, organization_id, user_id, updated_at)
         VALUES (gen_random_uuid(), $1, $2, now())`,
        [orgB, userB],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      asTenant(
        orgA,
        `INSERT INTO messages (id, organization_id, conversation_id, role, content, updated_at)
         SELECT gen_random_uuid(), $1, id, 'USER', 'x', now() FROM conversations LIMIT 1`,
        [orgB],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot update or delete another tenant's rows (matches nothing)", async () => {
    await asTenant(orgA, `UPDATE messages SET content = 'hacked' WHERE organization_id = $1`, [
      orgB,
    ]);
    await asTenant(orgA, `DELETE FROM conversations WHERE organization_id = $1`, [orgB]);
    const { rows } = await system.query<{ content: string }>(
      `SELECT content FROM messages WHERE organization_id = $1`,
      [orgB],
    );
    expect(rows[0]?.content).toContain('secret question');
    const convs = await system.query(`SELECT 1 FROM conversations WHERE organization_id = $1`, [
      orgB,
    ]);
    expect(convs.rowCount).toBe(1);
  });
});
