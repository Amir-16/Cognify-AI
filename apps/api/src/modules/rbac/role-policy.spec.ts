import { MemberRole } from '../../generated/prisma/enums';
import { Permission, hasPermission } from './permissions';
import { canGrantRole, canManageMember, wouldRemoveLastOwner } from './role-policy';

const { OWNER, ADMIN, MEMBER, VIEWER } = MemberRole;

describe('permission matrix (guidelines §7.2)', () => {
  it.each([
    [Permission.OrgDelete, [OWNER]],
    [Permission.OrgManagePlan, [OWNER]],
    [Permission.MembersManage, [OWNER, ADMIN]],
    [Permission.InvitationsManage, [OWNER, ADMIN]],
    [Permission.DocumentsRead, [OWNER, ADMIN, MEMBER, VIEWER]],
    [Permission.DocumentsWrite, [OWNER, ADMIN, MEMBER]],
    [Permission.ChatUse, [OWNER, ADMIN, MEMBER, VIEWER]],
    [Permission.MembersRead, [OWNER, ADMIN, MEMBER, VIEWER]],
    [Permission.UsageRead, [OWNER, ADMIN]],
    [Permission.EvalsManage, [OWNER, ADMIN]],
  ])('%s is granted exactly to %j', (permission, allowed) => {
    for (const role of [OWNER, ADMIN, MEMBER, VIEWER]) {
      expect(hasPermission(role, permission)).toBe(allowed.includes(role));
    }
  });
});

describe('canManageMember', () => {
  it.each([
    [OWNER, OWNER, true],
    [OWNER, ADMIN, true],
    [ADMIN, MEMBER, true],
    [ADMIN, VIEWER, true],
    [ADMIN, ADMIN, false],
    [ADMIN, OWNER, false],
    [MEMBER, VIEWER, true],
    [MEMBER, MEMBER, false],
    [VIEWER, VIEWER, false],
  ])('%s managing %s -> %s', (actor, target, expected) => {
    expect(canManageMember(actor, target)).toBe(expected);
  });
});

describe('canGrantRole', () => {
  it('lets owners grant any role, including owner', () => {
    expect(canGrantRole(OWNER, OWNER)).toBe(true);
  });

  it('stops admins from creating admins or owners', () => {
    expect(canGrantRole(ADMIN, ADMIN)).toBe(false);
    expect(canGrantRole(ADMIN, OWNER)).toBe(false);
    expect(canGrantRole(ADMIN, MEMBER)).toBe(true);
  });
});

describe('wouldRemoveLastOwner', () => {
  it('blocks demoting or removing the only owner', () => {
    expect(wouldRemoveLastOwner(OWNER, ADMIN, 1)).toBe(true);
    expect(wouldRemoveLastOwner(OWNER, null, 1)).toBe(true);
  });

  it('allows it when another owner remains, or for non-owners', () => {
    expect(wouldRemoveLastOwner(OWNER, ADMIN, 2)).toBe(false);
    expect(wouldRemoveLastOwner(ADMIN, null, 1)).toBe(false);
    expect(wouldRemoveLastOwner(OWNER, OWNER, 1)).toBe(false);
  });
});
