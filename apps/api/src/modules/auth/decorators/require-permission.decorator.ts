import { SetMetadata } from '@nestjs/common';
import { type Permission } from '../../rbac/permissions';

export interface PermissionRequirement {
  permission: Permission;
  /**
   * Re-read the caller's role from the database instead of trusting the
   * (up to 15-minute-old) access token. Use for anything that changes
   * membership or permissions, so a just-demoted admin can't keep acting.
   */
  fresh: boolean;
}

export const PERMISSION_KEY = 'cognify:permission';

/** Requires an active organization and a role that grants `permission`. */
export const RequirePermission = (
  permission: Permission,
  options: { fresh?: boolean } = {},
): MethodDecorator & ClassDecorator =>
  SetMetadata(PERMISSION_KEY, {
    permission,
    fresh: options.fresh ?? false,
  } satisfies PermissionRequirement);
