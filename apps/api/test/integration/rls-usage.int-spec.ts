import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { readIntEnv } from './int-env';

/** usage_events: tenant isolation and append-only, as the application roles. */
describe('Row-Level Security and append-only for usage_events', () => {
  const env = readIntEnv();
  const app = new Client({ connectionString: env.appUrl });
  const system = new Client({ connectionString: env.systemUrl });
  const orgA = randomUUID();
  const orgB = randomUUID();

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

  const insert = (org: string, label: string) => ({
    sql: `INSERT INTO usage_events (id, organization_id, event_type, provider, model, price_version, request_id)
          VALUES (gen_random_uuid(), $1::uuid, 'llm.generate', 'google', 'm', 'v1', $2)`,
    params: [org, label],
  });

  beforeAll(async () => {
    await Promise.all([app.connect(), system.connect()]);
    await system.query(
      `INSERT INTO organizations (id, name, slug, updated_at)
       VALUES ($1, 'A', $3, now()), ($2, 'B', $4, now())`,
      [orgA, orgB, `use-a-${orgA.slice(0, 8)}`, `use-b-${orgB.slice(0, 8)}`],
    );
    for (const org of [orgA, orgB]) {
      const { sql, params } = insert(org, `secret-of-${org}`);
      await system.query(sql, params);
    }
  });
  afterAll(async () => {
    await Promise.all([app.end(), system.end()]);
  });

  it('each tenant sees only its own events, and none without a tenant', async () => {
    const a = await asTenant<{ organization_id: string }>(
      orgA,
      'SELECT organization_id FROM usage_events',
    );
    expect(a.length).toBeGreaterThan(0);
    expect(new Set(a.map((r) => r.organization_id))).toEqual(new Set([orgA]));
    expect(await asTenant(null, 'SELECT 1 FROM usage_events')).toHaveLength(0);
  });

  it("cannot read another tenant's event even by guessing its id or filtering for it", async () => {
    expect(
      await asTenant(orgA, 'SELECT 1 FROM usage_events WHERE organization_id = $1', [orgB]),
    ).toHaveLength(0);
  });

  it('cannot write an event into another tenant, or without a tenant (WITH CHECK)', async () => {
    const { sql, params } = insert(orgB, 'forged');
    await expect(asTenant(orgA, sql, params)).rejects.toThrow(/row-level security/i);
    await expect(asTenant(null, sql, params)).rejects.toThrow(/row-level security/i);
  });

  it('is append-only: neither application role may update, delete or truncate', async () => {
    for (const client of [app, system]) {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgA]);
      await expect(
        client.query(`UPDATE usage_events SET cost_micros_usd = 0 WHERE organization_id = $1`, [
          orgA,
        ]),
      ).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await expect(client.query('DELETE FROM usage_events')).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await expect(client.query('TRUNCATE usage_events')).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');
    }
  });

  it('refuses negative tokens or cost', async () => {
    await expect(
      system.query(
        `INSERT INTO usage_events (id, organization_id, event_type, provider, model, price_version, cost_micros_usd)
         VALUES (gen_random_uuid(), $1, 'llm.generate', 'g', 'm', 'v1', -5)`,
        [orgA],
      ),
    ).rejects.toThrow(/usage_events_non_negative/);
  });
});
