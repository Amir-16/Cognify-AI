import { Inject, Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type AiCaller } from './ports/ai-service.port';

export const INTERNAL_ISSUER = 'cognify-api';
export const INTERNAL_AUDIENCE = 'cognify-ai';
const LIFETIME_SECONDS = 60;

/**
 * The credential the AI service requires on every call (guidelines §4.1). It lives 60
 * seconds, so a leaked token is nearly useless, and the tenant id inside it is the ONLY
 * place the AI service learns the tenant from.
 */
@Injectable()
export class InternalTokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.key = new TextEncoder().encode(config.ai.internalJwtSecret);
  }

  sign(caller: AiCaller): Promise<string> {
    return new SignJWT({ tid: caller.tenantId, role: caller.role, rid: caller.requestId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(caller.userId)
      .setIssuer(INTERNAL_ISSUER)
      .setAudience(INTERNAL_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${String(LIFETIME_SECONDS)}s`)
      .sign(this.key);
  }
}
