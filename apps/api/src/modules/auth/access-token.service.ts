import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type AuthContext } from '../../common/http/auth-context';
import { MemberRole } from '../../generated/prisma/enums';

const ISSUER = 'cognify-api';
const AUDIENCE = 'cognify';
const ALGORITHM = 'HS256';

const claimsSchema = z.object({
  sub: z.uuid(),
  jti: z.string().min(1),
  tid: z.uuid().nullable(),
  role: z.enum(MemberRole).nullable(),
});

export interface AccessTokenInput {
  userId: string;
  tenantId: string | null;
  role: MemberRole | null;
}

/**
 * Short-lived (15 min) signed JWT carrying who the user is and which
 * organization is active. Short life is what makes stateless verification
 * acceptable: a removed member keeps access for at most one token lifetime,
 * and sensitive actions re-check the role in the database anyway.
 */
@Injectable()
export class AccessTokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.key = new TextEncoder().encode(config.auth.accessTokenSecret);
  }

  get ttlSeconds(): number {
    return this.config.auth.accessTokenTtlSeconds;
  }

  sign(input: AccessTokenInput): Promise<string> {
    return new SignJWT({ tid: input.tenantId, role: input.role })
      .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
      .setSubject(input.userId)
      .setJti(randomUUID())
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .sign(this.key);
  }

  /**
   * Returns the caller's identity, or null for any invalid token: bad
   * signature, wrong algorithm (pinned, so "alg: none" is rejected), wrong
   * issuer/audience, expired, or unexpected claims.
   */
  async verify(token: string): Promise<AuthContext | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience: AUDIENCE,
      });
      const claims = claimsSchema.safeParse(payload);
      if (!claims.success) return null;
      return {
        userId: claims.data.sub,
        tenantId: claims.data.tid,
        role: claims.data.role,
        tokenId: claims.data.jti,
      };
    } catch {
      return null;
    }
  }
}
