import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { readIntEnv } from './int-env';

/**
 * Database-level tenant isolation, tested as the real application role.
 * These tests don't go through the API at all: they prove the database
 * itself refuses cross-tenant access, even for a query with no WHERE clause.
 */
describe('Row-Level Security (as cog_app)', () => {
  const env = readIntEnv();
  const app = new Client({ connectionString: env.appUrl });
  const system = new Client({ connectionString: env.systemUrl });
  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();

  /** Runs `sql` in a transaction with the RLS context set, like TenantDatabase.run. */
  async function asTenant<T extends object>(
    tenantId: string | null,
    userId: string | null,
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    await app.query('BEGIN');
    try {
      await app.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`,
        [tenantId ?? '', userId ?? ''],
      );
      const res = await app.query<T>(sql, params);
      await app.query('COMMIT');
      return res.rows;
    } catch (err) {
      await app.query('ROLLBACK');
      throw err;
    }
  }

  beforeAll(async () => {
    await Promise.all([app.connect(), system.connect()]);
    // Seed through the system role (BYPASSRLS), as the tests' "god mode".
    await system.query(
      `INSERT INTO users (id, email, password_hash, full_name, updated_at)
       VALUES ($1, $3, 'x', 'A', now()), ($2, $4, 'x', 'B', now())`,
      [userA, userB, `a-${orgA}@example.test`, `b-${orgB}@example.test`],
    );
    await system.query(
      `INSERT INTO organizations (id, name, slug, updated_at)
       VALUES ($1, 'Org A', $3, now()), ($2, 'Org B', $4, now())`,
      [orgA, orgB, `org-a-${orgA.slice(0, 8)}`, `org-b-${orgB.slice(0, 8)}`],
    );
    await system.query(
      `INSERT INTO memberships (id, organization_id, user_id, role, updated_at)
       VALUES (gen_random_uuid(), $1, $3, 'OWNER', now()), (gen_random_uuid(), $2, $4, 'OWNER', now())`,
      [orgA, orgB, userA, userB],
    );
    await system.query(
      `INSERT INTO invitations (id, organization_id, email, role, token_hash, expires_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'x@example.test', 'MEMBER', $3, now() + interval '1 day', now()),
              (gen_random_uuid(), $2, 'y@example.test', 'MEMBER', $4, now() + interval '1 day', now())`,
      [orgA, orgB, 'a'.repeat(56) + orgA.slice(0, 8), 'b'.repeat(56) + orgB.slice(0, 8)],
    );
    await system.query(
      `INSERT INTO audit_logs (id, organization_id, action) VALUES (gen_random_uuid(), $1, 'test'), (gen_random_uuid(), $2, 'test')`,
      [orgA, orgB],
    );
  });

  afterAll(async () => {
    await Promise.all([app.end(), system.end()]);
  });

  it('runs as a role that is not superuser, not owner and cannot bypass RLS', async () => {
    const { rows } = await app.query<{ rolsuper: boolean; rolbypassrls: boolean; owner: string }>(
      `SELECT r.rolsuper, r.rolbypassrls, pg_get_userbyid(c.relowner) AS owner
       FROM pg_roles r, pg_class c WHERE r.rolname = current_user AND c.relname = 'organizations'`,
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, owner: 'cog_migrator' });
  });

  it.each(['organizations', 'memberships', 'invitations', 'audit_logs'])(
    'sees no %s rows without a tenant context (fail closed)',
    async (table) => {
      const rows = await asTenant(null, null, `SELECT 1 FROM ${table}`);
      expect(rows).toHaveLength(0);
    },
  );

  it.each(['memberships', 'invitations', 'audit_logs'])(
    'sees only its own tenant in %s, even with no WHERE clause',
    async (table) => {
      const rows = await asTenant<{ organization_id: string }>(
        orgA,
        userA,
        `SELECT organization_id FROM ${table}`,
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.organization_id === orgA)).toBe(true);
    },
  );

  it('cannot read another organization even by id', async () => {
    const rows = await asTenant(orgA, userA, 'SELECT id FROM organizations WHERE id = $1', [orgB]);
    expect(rows).toHaveLength(0);
  });

  it('lets a user see the organizations they belong to (org switcher) but no others', async () => {
    const rows = await asTenant<{ id: string }>(null, userA, 'SELECT id FROM organizations');
    expect(rows.map((r) => r.id)).toEqual([orgA]);
  });

  it('cannot insert a row into another tenant', async () => {
    await expect(
      asTenant(
        orgA,
        userA,
        `INSERT INTO memberships (id, organization_id, user_id, role, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'OWNER', now())`,
        [orgB, userA],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('cannot move a row into another tenant with UPDATE', async () => {
    await expect(
      asTenant(orgA, userA, 'UPDATE invitations SET organization_id = $1', [orgB]),
    ).rejects.toThrow(/row-level security/);
  });

  it('updates and deletes of another tenant silently match nothing', async () => {
    await asTenant(
      orgA,
      userA,
      `UPDATE memberships SET role = 'VIEWER' WHERE organization_id = $1`,
      [orgB],
    );
    await asTenant(orgA, userA, 'DELETE FROM invitations WHERE organization_id = $1', [orgB]);
    const { rows } = await system.query<{ role: string; invites: string }>(
      `SELECT (SELECT role::text FROM memberships WHERE organization_id = $1) AS role,
              (SELECT count(*)::text FROM invitations WHERE organization_id = $1) AS invites`,
      [orgB],
    );
    expect(rows[0]).toEqual({ role: 'OWNER', invites: '1' });
  });

  it('forgets the tenant at COMMIT, so a pooled connection never leaks it', async () => {
    await asTenant(orgA, userA, 'SELECT 1');
    const { rows } = await app.query<{ tenant: string | null }>(
      `SELECT current_setting('app.tenant_id', true) AS tenant`,
    );
    expect(rows[0]?.tenant ?? '').toBe('');
  });

  it('cannot change or delete audit history', async () => {
    await expect(asTenant(orgA, userA, `UPDATE audit_logs SET action = 'forged'`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asTenant(orgA, userA, 'DELETE FROM audit_logs')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('cannot turn RLS off or read the migration history', async () => {
    await expect(app.query('ALTER TABLE organizations DISABLE ROW LEVEL SECURITY')).rejects.toThrow(
      /must be owner/,
    );
    await expect(app.query('SELECT * FROM _prisma_migrations')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('rejects a malformed tenant id instead of matching anything', async () => {
    await expect(asTenant('not-a-uuid', null, 'SELECT 1 FROM memberships')).rejects.toThrow(
      /invalid input syntax for type uuid/,
    );
  });
});
