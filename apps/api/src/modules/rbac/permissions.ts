import { MemberRole } from '../../generated/prisma/enums';

/**
 * What a member may do. Roles map to permissions here, in code, never in the
 * token alone, so changing the matrix needs no token migration.
 * Matches PROJECT_GUIDELINES.md §7.2.
 */
export enum Permission {
  OrgManagePlan = 'org:manage-plan',
  OrgDelete = 'org:delete',
  MembersRead = 'members:read',
  MembersManage = 'members:manage',
  InvitationsManage = 'invitations:manage',
  DocumentsRead = 'documents:read',
  DocumentsWrite = 'documents:write',
  ChatUse = 'chat:use',
  UsageRead = 'usage:read',
  EvalsManage = 'evals:manage',
}

const ALL = Object.values(Permission);

export const ROLE_PERMISSIONS: Readonly<Record<MemberRole, ReadonlySet<Permission>>> = {
  [MemberRole.OWNER]: new Set(ALL),
  [MemberRole.ADMIN]: new Set([
    Permission.MembersRead,
    Permission.MembersManage,
    Permission.InvitationsManage,
    Permission.DocumentsRead,
    Permission.DocumentsWrite,
    Permission.ChatUse,
    Permission.UsageRead,
    Permission.EvalsManage,
  ]),
  [MemberRole.MEMBER]: new Set([
    Permission.MembersRead,
    Permission.DocumentsRead,
    Permission.DocumentsWrite,
    Permission.ChatUse,
  ]),
  [MemberRole.VIEWER]: new Set([
    Permission.MembersRead,
    Permission.DocumentsRead,
    Permission.ChatUse,
  ]),
};

export function hasPermission(role: MemberRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}
