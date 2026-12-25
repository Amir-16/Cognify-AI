import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { type AppConfig } from '../../config/env';
import { MemberRole } from '../../generated/prisma/enums';
import { AccessTokenService } from './access-token.service';

const secret = 'test-secret-that-is-at-least-32-chars-long';
const config = { auth: { accessTokenSecret: secret, accessTokenTtlSeconds: 900 } } as AppConfig;
const service = new AccessTokenService(config);
const userId = randomUUID();
const tenantId = randomUUID();

describe('AccessTokenService', () => {
  it('round-trips the identity claims', async () => {
    const token = await service.sign({ userId, tenantId, role: MemberRole.ADMIN });

    await expect(service.verify(token)).resolves.toMatchObject({
      userId,
      tenantId,
      role: MemberRole.ADMIN,
    });
  });

  it('accepts a user without an active organization', async () => {
    const token = await service.sign({ userId, tenantId: null, role: null });

    await expect(service.verify(token)).resolves.toMatchObject({ tenantId: null, role: null });
  });

  it('rejects a token signed with another key', async () => {
    const other = new AccessTokenService({
      auth: {
        accessTokenSecret: 'another-secret-that-is-32-chars-long!!',
        accessTokenTtlSeconds: 900,
      },
    } as AppConfig);
    const token = await other.sign({ userId, tenantId, role: MemberRole.OWNER });

    await expect(service.verify(token)).resolves.toBeNull();
  });

  it('rejects a tampered payload (e.g. switching tenant)', async () => {
    const token = await service.sign({ userId, tenantId, role: MemberRole.VIEWER });
    const [header, , signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ sub: userId, tid: randomUUID(), role: 'OWNER', jti: 'x' }),
    ).toString('base64url');

    await expect(service.verify(`${header}.${forged}.${signature}`)).resolves.toBeNull();
  });

  it('rejects "alg: none" tokens', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: userId,
        tid: tenantId,
        role: 'OWNER',
        jti: 'x',
        iss: 'cognify-api',
        aud: 'cognify',
      }),
    ).toString('base64url');

    await expect(service.verify(`${header}.${payload}.`)).resolves.toBeNull();
  });

  it('rejects expired tokens', async () => {
    const key = new TextEncoder().encode(secret);
    const expired = await new SignJWT({ tid: tenantId, role: 'OWNER' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setJti('x')
      .setIssuer('cognify-api')
      .setAudience('cognify')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(key);

    await expect(service.verify(expired)).resolves.toBeNull();
  });

  it('rejects garbage', async () => {
    await expect(service.verify('not-a-jwt')).resolves.toBeNull();
  });
});
