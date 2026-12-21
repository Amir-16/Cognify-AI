import { Client } from 'pg';
import { type SessionBody, signedUpClient } from './api-client';
import { readIntEnv } from './int-env';
import { createTestApp, type TestApp } from './test-app';

/**
 * Cross-tenant leak tests through the API: two organizations, and every
 * attempt by one to reach the other must fail without revealing anything.
 */
describe('Tenant isolation through the API (integration)', () => {
  let t: TestApp;
  const db = new Client({ connectionString: readIntEnv().systemUrl });

  beforeAll(async () => {
    t = await createTestApp();
    await db.connect();
  });
  afterAll(async () => {
    await db.end();
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
  });

  async function twoTenants() {
    const alice = await signedUpClient(t.server, 'alice', 'Alice Org');
    const bob = await signedUpClient(t.server, 'bob', 'Bob Org');
    return {
      alice,
      bob,
      orgA: alice.session.activeOrganization?.id ?? '',
      orgB: bob.session.activeOrganization?.id ?? '',
    };
  }

  it("lists only the caller's own members", async () => {
    const { alice, bob } = await twoTenants();
    const res = await bob.client.get('/members');
    expect(res.status).toBe(200);
    const ids = (res.body as { userId: string }[]).map((m) => m.userId);
    expect(ids).toEqual([bob.session.user.id]);
    expect(ids).not.toContain(alice.session.user.id);
  });

  it('cannot switch into an organization without a membership', async () => {
    const { bob, orgA } = await twoTenants();
    const res = await bob.client.post('/auth/switch-organization', { organizationId: orgA });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_A_MEMBER' });
  });

  it('cannot manage members of another organization (looks like "not found")', async () => {
    const { alice, bob } = await twoTenants();
    const patch = await bob.client.patch(`/members/${alice.session.user.id}`, { role: 'VIEWER' });
    expect(patch.status).toBe(404);
    const del = await bob.client.delete(`/members/${alice.session.user.id}`);
    expect(del.status).toBe(404);

    const { rows } = await db.query<{ role: string }>(
      'SELECT role::text FROM memberships WHERE user_id = $1',
      [alice.session.user.id],
    );
    expect(rows).toEqual([{ role: 'OWNER' }]);
  });

  it("cannot see or revoke another organization's invitations", async () => {
    const { alice, bob } = await twoTenants();
    const created = await alice.client.post('/invitations', {
      email: 'guest@example.test',
      role: 'MEMBER',
    });
    expect(created.status).toBe(201);
    const invitationId = (created.body as { invitation: { id: string } }).invitation.id;

    expect((await bob.client.get('/invitations')).body).toEqual([]);
    expect((await bob.client.delete(`/invitations/${invitationId}`)).status).toBe(404);
    expect((await alice.client.get('/invitations')).body).toHaveLength(1);
  });

  it('ignores any attempt to pick the tenant from the request', async () => {
    const { bob, orgA } = await twoTenants();
    // Unknown body fields are rejected outright...
    const body = await bob.client.post('/invitations', {
      email: 'x@example.test',
      role: 'MEMBER',
      organizationId: orgA,
    });
    expect(body.status).toBe(400);
    // ...and headers or query strings are simply not read.
    const res = await bob.client.get(`/members?organizationId=${orgA}`);
    const ids = (res.body as { userId: string }[]).map((m) => m.userId);
    expect(ids).toEqual([bob.session.user.id]);
  });

  it('invitation flow: only the invited email can join, and only once', async () => {
    const { alice, bob, orgA } = await twoTenants();
    const carol = await signedUpClient(t.server, 'carol', undefined);

    const created = await alice.client.post('/invitations', {
      email: bob.credentials.email,
      role: 'MEMBER',
    });
    expect(created.status).toBe(201);
    const { acceptUrl } = created.body as { acceptUrl: string };
    expect(acceptUrl).toMatch(/^http:\/\/localhost:3000\/invite#token=/);
    const token = acceptUrl.split('#token=')[1] ?? '';

    // The token is stored only as a hash.
    const { rows } = await db.query<{ token_hash: string }>(
      'SELECT token_hash FROM invitations WHERE organization_id = $1',
      [orgA],
    );
    expect(rows[0]?.token_hash).not.toBe(token);

    // Someone else holding the link can't use it.
    const wrongUser = await carol.client.post('/invitations/accept', { token });
    expect(wrongUser.status).toBe(403);
    expect(wrongUser.body).toMatchObject({ code: 'INVITATION_EMAIL_MISMATCH' });

    const accepted = await bob.client.post('/invitations/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ organizationId: orgA, role: 'MEMBER' });

    // Single use.
    expect((await bob.client.post('/invitations/accept', { token })).status).toBe(404);

    // Bob can now switch in and see Alice's organization, with his role.
    const switched = await bob.client.post('/auth/switch-organization', { organizationId: orgA });
    expect((switched.body as SessionBody).activeOrganization).toMatchObject({
      id: orgA,
      role: 'MEMBER',
    });
    const members = (await bob.client.get('/members')).body as { userId: string }[];
    expect(members.map((m) => m.userId).sort()).toEqual(
      [alice.session.user.id, bob.session.user.id].sort(),
    );
  });

  it('rejects an invalid invitation token', async () => {
    const { bob } = await twoTenants();
    const res = await bob.client.post('/invitations/accept', { token: 'x'.repeat(43) });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'INVITATION_INVALID' });
  });
});
