import { HttpStatus, Injectable } from '@nestjs/common';
import { MemberRole } from '../../generated/prisma/enums';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { type RequestMeta } from '../../common/http/request-meta';
import { TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import { AuditService } from '../audit/audit.service';
import { Permission, hasPermission } from '../rbac/permissions';
import { canGrantRole, canManageMember, wouldRemoveLastOwner } from '../rbac/role-policy';

export interface MemberView {
  userId: string;
  email: string;
  fullName: string;
  role: MemberRole;
  joinedAt: Date;
}

const forbidden = (detail: string): AppError =>
  new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', detail);
const lastOwner = (): AppError =>
  new AppError(HttpStatus.CONFLICT, 'LAST_OWNER', 'An organization must keep at least one owner.');

@Injectable()
export class MembersService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly audit: AuditService,
  ) {}

  /** No `where organizationId` needed: RLS already limits rows to the tenant. */
  list(auth: TenantAuthContext): Promise<MemberView[]> {
    return this.db.run(auth, async (tx) => {
      const rows = await tx.membership.findMany({
        where: { organizationId: auth.tenantId }, // explicit anyway: defence in depth + index use
        orderBy: { createdAt: 'asc' },
        select: {
          role: true,
          createdAt: true,
          user: { select: { id: true, email: true, fullName: true } },
        },
      });
      return rows.map((r) => ({
        userId: r.user.id,
        email: r.user.email,
        fullName: r.user.fullName,
        role: r.role,
        joinedAt: r.createdAt,
      }));
    });
  }

  async changeRole(
    auth: TenantAuthContext,
    targetUserId: string,
    newRole: MemberRole,
    meta: RequestMeta,
  ): Promise<MemberView> {
    await this.db.run(auth, async (tx) => {
      const ownerCount = await this.lockOwners(tx, auth.tenantId);
      const target = await this.findTarget(tx, auth.tenantId, targetUserId);
      const isSelf = targetUserId === auth.userId;

      if (!isSelf && !canManageMember(auth.role, target.role)) {
        throw forbidden('You cannot change the role of a member ranked at or above you.');
      }
      if (!canGrantRole(auth.role, newRole)) {
        throw forbidden('You cannot grant a role ranked at or above your own.');
      }
      if (wouldRemoveLastOwner(target.role, newRole, ownerCount)) throw lastOwner();
      if (target.role === newRole) return;

      await tx.membership.update({
        where: { id: target.id },
        data: { role: newRole },
      });
      await this.audit.record(tx, auth.tenantId, {
        action: 'member.role_changed',
        actorUserId: auth.userId,
        resourceType: 'user',
        resourceId: targetUserId,
        metadata: { from: target.role, to: newRole },
        meta,
      });
    });
    const updated = (await this.list(auth)).find((m) => m.userId === targetUserId);
    if (!updated) throw new AppError(HttpStatus.NOT_FOUND, 'MEMBER_NOT_FOUND', 'Member not found.');
    return updated;
  }

  /** Removes a member. Anyone may leave; removing others needs members:manage and a higher rank. */
  async remove(auth: TenantAuthContext, targetUserId: string, meta: RequestMeta): Promise<void> {
    await this.db.run(auth, async (tx) => {
      const ownerCount = await this.lockOwners(tx, auth.tenantId);
      const target = await this.findTarget(tx, auth.tenantId, targetUserId);
      const isSelf = targetUserId === auth.userId;

      if (!isSelf) {
        if (!hasPermission(auth.role, Permission.MembersManage)) {
          throw forbidden('Your role does not allow removing members.');
        }
        if (!canManageMember(auth.role, target.role)) {
          throw forbidden('You cannot remove a member ranked at or above you.');
        }
      }
      if (wouldRemoveLastOwner(target.role, null, ownerCount)) throw lastOwner();

      await tx.membership.delete({ where: { id: target.id } });
      await this.audit.record(tx, auth.tenantId, {
        action: 'member.removed',
        actorUserId: auth.userId,
        resourceType: 'user',
        resourceId: targetUserId,
        metadata: { role: target.role, selfRemoval: isSelf },
        meta,
      });
    });
  }

  /**
   * Locks the organization's owner rows until COMMIT and returns how many
   * there are. Without the lock, two owners demoting each other at the same
   * moment could both pass the "another owner exists" check and leave zero.
   */
  private async lockOwners(tx: Tx, organizationId: string): Promise<number> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM memberships
      WHERE organization_id = ${organizationId}::uuid AND role = 'OWNER'::member_role
      FOR UPDATE`;
    return rows.length;
  }

  private async findTarget(
    tx: Tx,
    organizationId: string,
    userId: string,
  ): Promise<{ id: string; role: MemberRole }> {
    const target = await tx.membership.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      select: { id: true, role: true },
    });
    // A user of another organization is indistinguishable from a non-existent one.
    if (!target) throw new AppError(HttpStatus.NOT_FOUND, 'MEMBER_NOT_FOUND', 'Member not found.');
    return target;
  }
}
