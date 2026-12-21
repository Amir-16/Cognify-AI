import { MemberRole } from '../../generated/prisma/enums';

/** Higher number = more power. */
export const ROLE_RANK: Readonly<Record<MemberRole, number>> = {
  [MemberRole.OWNER]: 4,
  [MemberRole.ADMIN]: 3,
  [MemberRole.MEMBER]: 2,
  [MemberRole.VIEWER]: 1,
};

/**
 * Who may manage whom. Pure functions, so every rule is unit-tested.
 * - Owners can manage anyone and grant any role.
 * - Everyone else can only manage members ranked below them, and only grant
 *   roles ranked below them. So an admin manages members and viewers, but
 *   cannot touch other admins or owners, and cannot create admins.
 */
export function canManageMember(actor: MemberRole, target: MemberRole): boolean {
  return actor === MemberRole.OWNER || ROLE_RANK[actor] > ROLE_RANK[target];
}

export function canGrantRole(actor: MemberRole, role: MemberRole): boolean {
  return actor === MemberRole.OWNER || ROLE_RANK[actor] > ROLE_RANK[role];
}

/** An organization must always keep at least one owner. */
export function wouldRemoveLastOwner(
  targetRole: MemberRole,
  newRole: MemberRole | null,
  ownerCount: number,
): boolean {
  return targetRole === MemberRole.OWNER && newRole !== MemberRole.OWNER && ownerCount <= 1;
}
