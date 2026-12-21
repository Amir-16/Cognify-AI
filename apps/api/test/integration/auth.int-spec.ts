import { Client } from 'pg';
import { ApiClient, newUser, type SessionBody, signedUpClient } from './api-client';
import { readIntEnv } from './int-env';
import { createTestApp, type TestApp } from './test-app';

describe('Authentication (integration)', () => {
  let t: TestApp;
  const db = new Client({ connectionString: readIntEnv().systemUrl });

  beforeAll(async () => {
    // Grace 0 so a replayed refresh token is always treated as theft here.
    t = await createTestApp({ REFRESH_REUSE_GRACE_SECONDS: '0' });
    await db.connect();
  });
  afterAll(async () => {
    await db.end();
    await t.close();
  });
  beforeEach(async () => {
    await t.resetRedis();
  });

  it('signs up, sets httpOnly session cookies, and returns the session', async () => {
    const client = await new ApiClient(t.server).init();
    const credentials = newUser('signup');
    const res = await client.post('/auth/signup', { ...credentials, organizationName: 'Acme' });

    expect(res.status).toBe(201);
    const body = res.body as SessionBody;
    expect(body.user.email).toBe(credentials.email);
    expect(body.activeOrganization?.role).toBe('OWNER');
    const cookies = (res.headers['set-cookie'] as unknown as string[]).join('\n');
    expect(cookies).toMatch(/cog_at=[^;]+;.*HttpOnly/);
    expect(cookies).toMatch(/cog_rt=[^;]+;.*Path=\/api\/v1\/auth;.*HttpOnly;.*SameSite=Strict/);
    expect(JSON.stringify(body)).not.toContain('password');

    const me = await client.get('/auth/me');
    expect(me.status).toBe(200);
    expect((me.body as SessionBody).user.id).toBe(body.user.id);
  });

  it('stores only an Argon2id hash and lower-cases the email', async () => {
    const client = await new ApiClient(t.server).init();
    const credentials = newUser('Hash');
    const res = await client.post('/auth/signup', {
      ...credentials,
      email: credentials.email.toUpperCase(),
    });
    expect(res.status).toBe(201);

    const { rows } = await db.query<{ email: string; password_hash: string }>(
      'SELECT email, password_hash FROM users WHERE email = $1',
      [credentials.email.toLowerCase()],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$/);
  });

  it('rejects a duplicate email with 409', async () => {
    const { credentials } = await signedUpClient(t.server, 'dup');
    const other = await new ApiClient(t.server).init();
    const res = await other.post('/auth/signup', credentials);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'EMAIL_TAKEN' });
  });

  it('rejects weak passwords and unknown fields without echoing input', async () => {
    const client = await new ApiClient(t.server).init();
    const res = await client.post('/auth/signup', { ...newUser('weak'), password: 'short' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('short');

    const extra = await client.post('/auth/signup', { ...newUser('extra'), role: 'OWNER' });
    expect(extra.status).toBe(400);
  });

  it('requires the CSRF token on state-changing requests', async () => {
    const client = await new ApiClient(t.server).init();
    const res = await client.postWithoutCsrf('/auth/login', {
      email: 'a@example.test',
      password: 'x',
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'CSRF_INVALID' });
  });

  it('logs in, and gives the same error for a wrong password and an unknown email', async () => {
    const { credentials } = await signedUpClient(t.server, 'login');
    const client = await new ApiClient(t.server).init();

    const wrong = await client.post('/auth/login', {
      email: credentials.email,
      password: 'wrong password!!',
    });
    const unknown = await client.post('/auth/login', {
      email: 'nobody@example.test',
      password: 'wrong password!!',
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      detail: (unknown.body as { detail: string }).detail,
    });

    const ok = await client.post('/auth/login', {
      email: credentials.email,
      password: credentials.password,
    });
    expect(ok.status).toBe(200);
    expect((await client.get('/auth/me')).status).toBe(200);
  });

  it('locks the account after repeated failures, with Retry-After', async () => {
    const { credentials } = await signedUpClient(t.server, 'lock');
    const client = await new ApiClient(t.server).init();
    for (let i = 0; i < 5; i++) {
      const res = await client.post('/auth/login', {
        email: credentials.email,
        password: 'wrong password!!',
      });
      expect(res.status).toBe(401);
    }
    // Even the right password is refused while locked.
    const locked = await client.post('/auth/login', {
      email: credentials.email,
      password: credentials.password,
    });
    expect(locked.status).toBe(429);
    expect(locked.body).toMatchObject({ code: 'ACCOUNT_LOCKED' });
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rejects requests without a valid access token', async () => {
    const anonymous = await new ApiClient(t.server).init();
    expect((await anonymous.get('/auth/me')).status).toBe(401);

    const { client } = await signedUpClient(t.server, 'tamper');
    const token = client.cookie('cog_at') ?? '';
    const [header, payload, signature] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >;
    const forged = Buffer.from(
      JSON.stringify({ ...claims, role: 'OWNER', tid: '00000000-0000-7000-8000-000000000000' }),
    ).toString('base64url');
    const res = await anonymous.rawPost(
      '/auth/switch-organization',
      `cog_at=${String(header)}.${forged}.${String(signature)}`,
    );
    expect(res.status).toBe(401);
  });

  it('rotates the refresh token on every use', async () => {
    const { client } = await signedUpClient(t.server, 'rotate');
    const first = client.cookie('cog_rt');
    const res = await client.post('/auth/refresh');
    expect(res.status).toBe(200);
    const second = client.cookie('cog_rt');
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect((await client.get('/auth/me')).status).toBe(200);
  });

  it('detects refresh-token reuse and revokes the whole session family', async () => {
    const { client, session } = await signedUpClient(t.server, 'reuse');
    const stolen = client.cookie('cog_rt') ?? '';
    expect((await client.post('/auth/refresh')).status).toBe(200); // legitimate rotation

    // The attacker replays the old token...
    const replay = await client.rawPost('/auth/refresh', `cog_rt=${stolen}`);
    expect(replay.status).toBe(401);
    // ...which also kills the legitimate user's newer token.
    expect((await client.post('/auth/refresh')).status).toBe(401);

    const { rows } = await db.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.refresh_reuse_detected'`,
      [session.user.id],
    );
    // Logged at least for the replay; presenting the now-revoked newer token logs it again.
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it('logout revokes the refresh token and clears cookies', async () => {
    const { client } = await signedUpClient(t.server, 'logout');
    const refresh = client.cookie('cog_rt') ?? '';
    const res = await client.post('/auth/logout');
    expect(res.status).toBe(204);
    expect((res.headers['set-cookie'] as unknown as string[]).join('\n')).toMatch(/cog_rt=;/);
    expect((await client.rawPost('/auth/refresh', `cog_rt=${refresh}`)).status).toBe(401);
  });

  it('signs up without an organization and creates one later', async () => {
    const client = await new ApiClient(t.server).init();
    const res = await client.post('/auth/signup', newUser('noorg'));
    expect((res.body as SessionBody).activeOrganization).toBeNull();

    // Tenant routes need an active organization.
    expect((await client.get('/members')).body).toMatchObject({ code: 'NO_ACTIVE_ORGANIZATION' });

    const org = await client.post('/organizations', { name: 'Later Inc' });
    expect(org.status).toBe(201);
    const switched = await client.post('/auth/switch-organization', {
      organizationId: (org.body as { id: string }).id,
    });
    expect(switched.status).toBe(200);
    expect((switched.body as SessionBody).activeOrganization?.role).toBe('OWNER');
    expect((await client.get('/members')).status).toBe(200);
  });

  it('writes audit events without secrets', async () => {
    const { session } = await signedUpClient(t.server, 'audit');
    const { rows } = await db.query<{ action: string; metadata: unknown }>(
      'SELECT action, metadata FROM audit_logs WHERE actor_user_id = $1 ORDER BY created_at',
      [session.user.id],
    );
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['organization.created', 'auth.signup']),
    );
    expect(JSON.stringify(rows)).not.toMatch(/password|horse|@example/);
  });
});
