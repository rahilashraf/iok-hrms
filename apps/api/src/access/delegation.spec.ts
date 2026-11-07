import { PERMISSIONS, type ScopeType, SYSTEM_ROLES } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import type { EffectiveGrant } from './authorization.types.js';
import { BUILT_IN_SELF_GRANT_EXCEPTIONS, checkDelegation } from './delegation.js';

function orgGrant(roleKey: string, permissions: readonly string[]): EffectiveGrant {
  return {
    grantId: `g-${roleKey}`,
    roleId: `r-${roleKey}`,
    roleKey,
    roleName: roleKey,
    scopeType: 'ORGANIZATION',
    scopeId: null,
    permissions: new Set(permissions),
  };
}

const ADMIN = [orgGrant('ADMIN', SYSTEM_ROLES.ADMIN.permissions)];
const OWNER = [orgGrant('OWNER', SYSTEM_ROLES.OWNER.permissions)];
const EMPLOYEE_ROLE = { key: 'EMPLOYEE', permissions: [...SYSTEM_ROLES.EMPLOYEE.permissions] };

const check = (
  actorGrants: readonly EffectiveGrant[],
  role: { key: string | null; permissions: readonly string[] },
  scope: ScopeType,
  targetUserId: string | null = 'target',
) => checkDelegation({ actorUserId: 'actor', actorGrants, targetUserId, role, scope });

describe('delegation: the built-in EMPLOYEE / SELF exception (P12b clarification)', () => {
  it('is exactly one permission of exactly one built-in role', () => {
    expect(BUILT_IN_SELF_GRANT_EXCEPTIONS).toEqual({
      EMPLOYEE: ['workforce.read_protected', 'documents.read'],
    });
    expect(SYSTEM_ROLES.EMPLOYEE.grantableScopes).toEqual(['SELF']);
    expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain('workforce.read_protected');
    expect(SYSTEM_ROLES.PAYROLL_STAFF.permissions).not.toContain('workforce.read_protected');
  });

  it('lets an Admin grant or invite the built-in Employee role at SELF scope', () => {
    expect(check(ADMIN, EMPLOYEE_ROLE, 'SELF')).toBeNull();
    expect(check(ADMIN, EMPLOYEE_ROLE, 'SELF', null)).toBeNull(); // invitation (no account yet)
  });

  it('does not apply at another scope (modified scope)', () => {
    expect(check(ADMIN, EMPLOYEE_ROLE, 'ORGANIZATION')).toEqual({
      reason: 'exceeds_actor_permissions',
      missingPermissions: ['workforce.read_protected'],
    });
    expect(check(ADMIN, EMPLOYEE_ROLE, 'PROGRAM')?.reason).toBe('exceeds_actor_permissions');
  });

  it('does not apply to custom roles, whatever they contain', () => {
    const custom = { key: null, permissions: ['workforce.read_protected'] };
    expect(check(ADMIN, custom, 'SELF')).toEqual({
      reason: 'exceeds_actor_permissions',
      missingPermissions: ['workforce.read_protected'],
    });
    expect(
      check(ADMIN, { key: null, permissions: EMPLOYEE_ROLE.permissions }, 'SELF')?.reason,
    ).toBe('exceeds_actor_permissions');
  });

  it('does not apply to other built-in roles', () => {
    for (const key of ['ADMIN', 'PAYROLL_STAFF']) {
      expect(check(ADMIN, { key, permissions: ['workforce.read_protected'] }, 'SELF')?.reason).toBe(
        'exceeds_actor_permissions',
      );
    }
  });

  it('exempts only workforce.read_protected even if the EMPLOYEE role were altered', () => {
    // Any other SELF-allowed, non-SELF-only permission the Admin does not hold stays checked.
    const other = PERMISSIONS.find(
      (p) =>
        (p.allowedScopes as readonly string[]).includes('SELF') &&
        p.allowedScopes.length > 1 &&
        !(SYSTEM_ROLES.ADMIN.permissions as readonly string[]).includes(p.key) &&
        p.key !== 'workforce.read_protected',
    );
    expect(other).toBeDefined();
    const altered = {
      key: 'EMPLOYEE',
      permissions: [...EMPLOYEE_ROLE.permissions, other?.key ?? ''],
    };
    expect(check(ADMIN, altered, 'SELF')).toEqual({
      reason: 'exceeds_actor_permissions',
      missingPermissions: [other?.key],
    });
  });

  it('keeps organization-wide delegation, self-grant and Owner rules', () => {
    expect(
      check(
        ADMIN,
        { key: 'PAYROLL_STAFF', permissions: SYSTEM_ROLES.PAYROLL_STAFF.permissions },
        'ORGANIZATION',
      )?.reason,
    ).toBe('exceeds_actor_permissions');
    expect(
      check(
        ADMIN,
        { key: null, permissions: ['workforce.read', 'workforce.read_minors'] },
        'ORGANIZATION',
      ),
    ).toEqual({
      reason: 'exceeds_actor_permissions',
      missingPermissions: ['workforce.read_minors'],
    });
    expect(check(ADMIN, EMPLOYEE_ROLE, 'SELF', 'actor')).toEqual({ reason: 'own_grant' });
    expect(check(ADMIN, { key: 'OWNER', permissions: [] }, 'ORGANIZATION')).toEqual({
      reason: 'owner_role_requires_owner',
    });
    // An Owner holds the permission anyway: unaffected.
    expect(check(OWNER, EMPLOYEE_ROLE, 'SELF')).toBeNull();
  });
});
