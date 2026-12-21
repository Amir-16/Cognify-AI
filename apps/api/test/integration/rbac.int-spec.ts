import { type ApiClient, type SessionBody, signedUpClient } from './api-client';
import { createTestApp, type TestApp } from './test-app';

/** Role rules enforced end to end, including the database re-check for stale tokens. */
describe('Role-based access control (integration)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
  });

  /** An organization with one member of each role, all switched into it. */
  async function team() {
    const owner = await signedUpClient(t.server, 'owner', 'Team Org');
    const orgId = owner.session.activeOrganization?.id ?? '';
    const join = async (prefix: string, role: string) => {
      const m = await signedUpClient(t.server, prefix, undefined);
      const invite = await owner.client.post('/invitations', { email: m.credentials.email, role });
      const token = (invite.body as { acceptUrl: string }).acceptUrl.split('#token=')[1] ?? '';
      expect((await m.client.post('/invitations/accept', { token })).status).toBe(200);
      const switched = await m.client.post('/auth/switch-organization', { organizationId: orgId });
      expect((switched.body as SessionBody).activeOrganization?.role).toBe(role);
      return { client: m.client, id: m.session.user.id, email: m.credentials.email };
    };
    return {
      orgId,
      owner: { client: owner.client, id: owner.session.user.id },
      admin: await join('admin', 'ADMIN'),
      member: await join('member', 'MEMBER'),
      viewer: await join('viewer', 'VIEWER'),
    };
  }

  const invite = (client: ApiClient, role: string) =>
    client.post('/invitations', {
      email: `new-${String(Math.random()).slice(2)}@example.test`,
      role,
    });

  it('every role can read the member list', async () => {
    const { owner, admin, member, viewer } = await team();
    for (const { client } of [owner, admin, member, viewer]) {
      const res = await client.get('/members');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(4);
    }
  });

  it.each([
    ['member', 403],
    ['viewer', 403],
  ] as const)('a %s cannot invite (%i)', async (who, status) => {
    const members = await team();
    expect((await invite(members[who].client, 'VIEWER')).status).toBe(status);
  });

  it('an admin can invite members but not admins or owners', async () => {
    const { admin } = await team();
    expect((await invite(admin.client, 'MEMBER')).status).toBe(201);
    expect((await invite(admin.client, 'ADMIN')).status).toBe(403);
    expect((await invite(admin.client, 'OWNER')).status).toBe(403);
  });

  it('an admin manages lower ranks only', async () => {
    const { owner, admin, member } = await team();
    expect((await admin.client.patch(`/members/${member.id}`, { role: 'VIEWER' })).status).toBe(
      200,
    );
    expect((await admin.client.patch(`/members/${member.id}`, { role: 'ADMIN' })).status).toBe(403);
    expect((await admin.client.patch(`/members/${owner.id}`, { role: 'VIEWER' })).status).toBe(403);
    expect((await admin.client.delete(`/members/${owner.id}`)).status).toBe(403);
  });

  it('a member cannot change roles or remove others, but can leave', async () => {
    const { member, viewer } = await team();
    expect((await member.client.patch(`/members/${viewer.id}`, { role: 'MEMBER' })).status).toBe(
      403,
    );
    expect((await member.client.delete(`/members/${viewer.id}`)).status).toBe(403);
    expect((await member.client.delete(`/members/${member.id}`)).status).toBe(204);
  });

  it('protects the last owner', async () => {
    const { owner, admin } = await team();
    const demote = await owner.client.patch(`/members/${owner.id}`, { role: 'ADMIN' });
    expect(demote.status).toBe(409);
    expect(demote.body).toMatchObject({ code: 'LAST_OWNER' });
    expect((await owner.client.delete(`/members/${owner.id}`)).status).toBe(409);

    // With a second owner, the first may step down.
    expect((await owner.client.patch(`/members/${admin.id}`, { role: 'OWNER' })).status).toBe(200);
    expect((await owner.client.patch(`/members/${owner.id}`, { role: 'ADMIN' })).status).toBe(200);
  });

  it('a demoted admin loses power immediately, despite a still-valid token', async () => {
    const { owner, admin } = await team();
    expect((await owner.client.patch(`/members/${admin.id}`, { role: 'VIEWER' })).status).toBe(200);

    // The admin's access token still says ADMIN, but sensitive routes re-check the DB.
    const res = await invite(admin.client, 'MEMBER');
    expect(res.status).toBe(403);
  });

  it('a removed member is locked out of the organization immediately and on refresh', async () => {
    const { owner, member } = await team();
    expect((await owner.client.delete(`/members/${member.id}`)).status).toBe(204);

    expect((await member.client.delete(`/members/${member.id}`)).status).toBe(403); // fresh check
    const refreshed = await member.client.post('/auth/refresh');
    expect(refreshed.status).toBe(200);
    expect((refreshed.body as SessionBody).activeOrganization).toBeNull();
    expect((await member.client.get('/members')).status).toBe(403);
  });
});
