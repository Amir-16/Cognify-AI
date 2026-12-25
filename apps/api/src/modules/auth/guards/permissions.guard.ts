import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Request } from 'express';
import { AppError } from '../../../common/http/app-error';
import { TenantDatabase } from '../../../infrastructure/database/tenant-database';
import { hasPermission } from '../../rbac/permissions';
import {
  PERMISSION_KEY,
  type PermissionRequirement,
} from '../decorators/require-permission.decorator';

/**
 * Role-based access control. Runs after AuthGuard. Authorization is decided
 * here, in code, from the token (or the database when `fresh`), never by
 * anything the client or an LLM says.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: TenantDatabase,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requirement = this.reflector.getAllAndOverride<PermissionRequirement | undefined>(
      PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requirement) return true;

    const req = context.switchToHttp().getRequest<Request>();
    const auth = req.auth;
    if (!auth)
      throw new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Sign in to continue.');
    const { tenantId } = auth;
    if (tenantId === null || auth.role === null) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'NO_ACTIVE_ORGANIZATION',
        'Select or create an organization first.',
      );
    }

    let role = auth.role;
    if (requirement.fresh) {
      const membership = await this.db.run({ tenantId, userId: auth.userId }, (tx) =>
        tx.membership.findUnique({
          where: { organizationId_userId: { organizationId: tenantId, userId: auth.userId } },
          select: { role: true },
        }),
      );
      if (!membership) {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          'NOT_A_MEMBER',
          'You are no longer a member of this organization.',
        );
      }
      role = membership.role;
      req.auth = { ...auth, role };
    }

    if (!hasPermission(role, requirement.permission)) {
      throw new AppError(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'Your role does not allow this action.',
      );
    }
    return true;
  }
}
