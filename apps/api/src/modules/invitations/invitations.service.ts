import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { type MemberRole } from '../../generated/prisma/enums';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type AuthContext, type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { type RequestMeta } from '../../common/http/request-meta';
import { SystemDatabase } from '../../infrastructure/database/system-database';
import { TenantDatabase } from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { generateOpaqueToken, hashToken } from '../auth/opaque-token';
import { canGrantRole } from '../rbac/role-policy';

export interface InvitationView {
  id: string;
  email: string;
  role: MemberRole;
  expiresAt: Date;
  createdAt: Date;
}

export interface CreatedInvitation {
  invitation: InvitationView;
  /** Contains the raw token. Returned once; only its hash is stored. */
  acceptUrl: string;
}

const invitationSelect = {
  id: true,
  email: true,
  role: true,
  expiresAt: true,
  createdAt: true,
} as const;

const invalidInvitation = (): AppError =>
  new AppError(
    HttpStatus.NOT_FOUND,
    'INVITATION_INVALID',
    'This invitation is invalid or has expired.',
  );

@Injectable()
export class InvitationsService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: TenantDatabase,
    private readonly systemDb: SystemDatabase,
    private readonly audit: AuditService,
  ) {}

  /**
   * Creates (or replaces) the invitation for an email. Until outbound email
   * exists, the inviter shares the returned link themselves.
   */
  async create(
    auth: TenantAuthContext,
    email: string,
    role: MemberRole,
    meta: RequestMeta,
  ): Promise<CreatedInvitation> {
    if (!canGrantRole(auth.role, role)) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'You cannot invite someone with a role ranked at or above your own.',
      );
    }
    const token = generateOpaqueToken();
    const invitation = await this.db.run(auth, async (tx) => {
      const alreadyMember = await tx.membership.findFirst({
        where: { organizationId: auth.tenantId, user: { email } },
        select: { id: true },
      });
      if (alreadyMember) {
        throw new AppError(
          HttpStatus.CONFLICT,
          'ALREADY_MEMBER',
          'This person is already a member.',
        );
      }
      // Re-inviting replaces the old invitation, which invalidates its link.
      await tx.invitation.deleteMany({ where: { organizationId: auth.tenantId, email } });
      const created = await tx.invitation.create({
        data: {
          organizationId: auth.tenantId,
          email,
          role,
          tokenHash: hashToken(token),
          invitedById: auth.userId,
          expiresAt: new Date(Date.now() + this.config.auth.invitationTtlDays * 86_400_000),
        },
        select: invitationSelect,
      });
      await this.audit.record(tx, auth.tenantId, {
        action: 'invitation.created',
        actorUserId: auth.userId,
        resourceType: 'invitation',
        resourceId: created.id,
        metadata: { role },
        meta,
      });
      return created;
    });
    // The token goes in the URL fragment (#), which browsers never send to
    // servers, so it can't leak through access logs or Referer headers.
    return { invitation, acceptUrl: `${this.config.appUrl}/invite#token=${token}` };
  }

  list(auth: TenantAuthContext): Promise<InvitationView[]> {
    return this.db.run(auth, (tx) =>
      tx.invitation.findMany({
        where: { organizationId: auth.tenantId },
        orderBy: { createdAt: 'desc' },
        select: invitationSelect,
      }),
    );
  }

  async revoke(auth: TenantAuthContext, invitationId: string, meta: RequestMeta): Promise<void> {
    await this.db.run(auth, async (tx) => {
      // RLS means another tenant's invitation id simply matches nothing.
      const deleted = await tx.invitation.deleteMany({
        where: { id: invitationId, organizationId: auth.tenantId },
      });
      if (deleted.count === 0) {
        throw new AppError(HttpStatus.NOT_FOUND, 'INVITATION_NOT_FOUND', 'Invitation not found.');
      }
      await this.audit.record(tx, auth.tenantId, {
        action: 'invitation.revoked',
        actorUserId: auth.userId,
        resourceType: 'invitation',
        resourceId: invitationId,
        meta,
      });
    });
  }

  /**
   * Accepting is the one flow where the tenant isn't known from the caller's
   * token: it comes from the invitation. Steps:
   * 1. Look the token up with the system role (the invitee isn't a member yet,
   *    so RLS would hide the row). Purpose-scoped and logged.
   * 2. Check the signed-in user's email matches the invitation.
   * 3. Switch to a normal tenant transaction, scoped to the organization the
   *    *verified invitation* names, to add the membership.
   */
  async accept(
    auth: AuthContext,
    token: string,
    meta: RequestMeta,
  ): Promise<{ organizationId: string; role: MemberRole }> {
    const invitation = await this.systemDb.run('invitation.lookup', (tx) =>
      tx.invitation.findUnique({
        where: { tokenHash: hashToken(token) },
        select: { id: true, organizationId: true, email: true, role: true, expiresAt: true },
      }),
    );
    if (!invitation || invitation.expiresAt <= new Date()) throw invalidInvitation();

    const ctx = { tenantId: invitation.organizationId, userId: auth.userId };
    return this.db.run(ctx, async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: auth.userId },
        select: { email: true },
      });
      if (user?.email !== invitation.email) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          'INVITATION_EMAIL_MISMATCH',
          'This invitation was sent to a different email address.',
        );
      }
      // Deleting first makes acceptance single-use, even under concurrency.
      const consumed = await tx.invitation.deleteMany({ where: { id: invitation.id } });
      if (consumed.count === 0) throw invalidInvitation();

      const existing = await tx.membership.findUnique({
        where: {
          organizationId_userId: { organizationId: invitation.organizationId, userId: auth.userId },
        },
        select: { role: true },
      });
      if (existing) return { organizationId: invitation.organizationId, role: existing.role };

      await tx.membership.create({
        data: {
          organizationId: invitation.organizationId,
          userId: auth.userId,
          role: invitation.role,
        },
      });
      await this.audit.record(tx, invitation.organizationId, {
        action: 'invitation.accepted',
        actorUserId: auth.userId,
        resourceType: 'invitation',
        resourceId: invitation.id,
        metadata: { role: invitation.role },
        meta,
      });
      return { organizationId: invitation.organizationId, role: invitation.role };
    });
  }
}
