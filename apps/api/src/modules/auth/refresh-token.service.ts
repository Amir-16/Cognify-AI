import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { AppError } from '../../common/http/app-error';
import { type RequestMeta } from '../../common/http/request-meta';
import { ANONYMOUS, TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { generateOpaqueToken, hashToken } from './opaque-token';

export interface RotatedSession {
  userId: string;
  /** Organization requested for the new session (membership not yet re-checked). */
  organizationId: string | null;
  refreshToken: string;
  tokenId: string;
}

const invalid = (): AppError =>
  new AppError(HttpStatus.UNAUTHORIZED, 'INVALID_REFRESH_TOKEN', 'Session expired. Sign in again.');

/**
 * Long-lived, opaque, rotating refresh tokens.
 *
 * - Opaque + stored hashed: revocable server-side, useless if the table leaks.
 * - Rotation: every refresh returns a new token and revokes the old one.
 * - Reuse detection: if a revoked token comes back, someone copied it. We
 *   can't tell the thief from the user, so we revoke the whole family (every
 *   token descended from that login) and both must sign in again.
 * - Grace window: two browser tabs refreshing at once would look like reuse;
 *   a token rotated a few seconds ago is answered with 401 but not punished.
 */
@Injectable()
export class RefreshTokenService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: TenantDatabase,
    private readonly audit: AuditService,
  ) {}

  /** Starts a new token family (a login). */
  async issue(
    tx: Tx,
    input: { userId: string; organizationId: string | null; meta: RequestMeta },
  ): Promise<{ refreshToken: string; tokenId: string }> {
    return this.insert(tx, { ...input, familyId: randomUUID() });
  }

  /**
   * Exchanges a refresh token for a new one in the same family.
   * `organizationId` overrides the session's organization (switch-organization).
   */
  async rotate(
    rawToken: string,
    meta: RequestMeta,
    options: { organizationId?: string | null } = {},
  ): Promise<RotatedSession> {
    const outcome = await this.db.run(ANONYMOUS, async (tx) => {
      const current = await tx.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
        select: {
          id: true,
          userId: true,
          familyId: true,
          organizationId: true,
          expiresAt: true,
          revokedAt: true,
          replacedById: true,
          user: { select: { status: true } },
        },
      });
      if (!current || current.expiresAt <= new Date()) return { kind: 'invalid' } as const;
      if (current.user.status !== 'ACTIVE') {
        await this.revokeFamilyInTx(tx, current.familyId);
        return { kind: 'invalid' } as const;
      }
      if (current.revokedAt !== null) {
        return this.withinGrace(current.revokedAt, current.replacedById)
          ? ({ kind: 'invalid' } as const)
          : ({ kind: 'reuse', userId: current.userId, familyId: current.familyId } as const);
      }

      // Conditional update: of two concurrent rotations, exactly one wins.
      const claimed = await tx.refreshToken.updateMany({
        where: { id: current.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (claimed.count === 0) return { kind: 'invalid' } as const;

      const organizationId =
        options.organizationId !== undefined ? options.organizationId : current.organizationId;
      const next = await this.insert(tx, {
        userId: current.userId,
        organizationId,
        familyId: current.familyId,
        meta,
      });
      await tx.refreshToken.update({
        where: { id: current.id },
        data: { replacedById: next.tokenId },
      });
      return { kind: 'rotated', userId: current.userId, organizationId, ...next } as const;
    });

    if (outcome.kind === 'reuse') {
      await this.db.run(ANONYMOUS, (tx) => this.revokeFamilyInTx(tx, outcome.familyId));
      await this.audit.recordSystem({
        action: 'auth.refresh_reuse_detected',
        actorUserId: outcome.userId,
        resourceType: 'refresh_token_family',
        resourceId: outcome.familyId,
        meta,
      });
      throw invalid();
    }
    if (outcome.kind === 'invalid') throw invalid();
    return {
      userId: outcome.userId,
      organizationId: outcome.organizationId,
      refreshToken: outcome.refreshToken,
      tokenId: outcome.tokenId,
    };
  }

  /** Logout: revokes every token of the session. Returns the user, if the token was known. */
  async revokeByToken(rawToken: string): Promise<string | null> {
    return this.db.run(ANONYMOUS, async (tx) => {
      const token = await tx.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
        select: { userId: true, familyId: true },
      });
      if (!token) return null;
      await this.revokeFamilyInTx(tx, token.familyId);
      return token.userId;
    });
  }

  private async revokeFamilyInTx(tx: Tx, familyId: string): Promise<void> {
    await tx.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private withinGrace(revokedAt: Date, replacedById: string | null): boolean {
    // Only a token that was *rotated* (not revoked by logout/reuse) gets grace.
    const graceMs = this.config.auth.refreshReuseGraceSeconds * 1000;
    return replacedById !== null && Date.now() - revokedAt.getTime() <= graceMs;
  }

  private async insert(
    tx: Tx,
    input: { userId: string; organizationId: string | null; familyId: string; meta: RequestMeta },
  ): Promise<{ refreshToken: string; tokenId: string }> {
    const refreshToken = generateOpaqueToken();
    const row = await tx.refreshToken.create({
      data: {
        userId: input.userId,
        familyId: input.familyId,
        organizationId: input.organizationId,
        tokenHash: hashToken(refreshToken),
        expiresAt: new Date(Date.now() + this.config.auth.refreshTokenTtlDays * 86_400_000),
        userAgent: input.meta.userAgent,
        ip: input.meta.ip,
      },
      select: { id: true },
    });
    return { refreshToken, tokenId: row.id };
  }
}
