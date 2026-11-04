import { describe, expect, it } from 'vitest';
import {
  ACTIVE_SCOPE_TYPES,
  PERMISSION_BY_KEY,
  PERMISSION_KEYS,
  PERMISSIONS,
  SYSTEM_ROLES,
} from './permissions.js';

describe('permission catalogue', () => {
  it('has unique, well-formed, stable keys', () => {
    expect(new Set(PERMISSION_KEYS).size).toBe(PERMISSION_KEYS.length);
    for (const key of PERMISSION_KEYS) {
      expect(key).toMatch(/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/);
    }
  });

  it('gives every permission at least one scope and a description', () => {
    for (const permission of PERMISSIONS) {
      expect(permission.allowedScopes.length).toBeGreaterThan(0);
      expect(permission.description.length).toBeGreaterThan(10);
    }
  });

  it('covers every module named in the access-control brief', () => {
    const resources = new Set(PERMISSION_KEYS.map((key) => key.split('.')[0]));
    for (const resource of [
      'users',
      'roles',
      'audit',
      'workforce',
      'assignments',
      'schedules',
      'attendance',
      'volunteers',
      'compensation',
      'payroll',
      'leave',
      'reports',
      'settings',
    ]) {
      expect(resources.has(resource)).toBe(true);
    }
  });

  it('marks only the permissions enforced by current endpoints as ACTIVE', () => {
    expect(
      PERMISSIONS.filter((p) => p.status === 'ACTIVE')
        .map((p) => p.key)
        .sort(),
    ).toEqual([
      'audit.read', // Batch 9: GET /audit/events
      'grants.read',
      'roles.assign',
      'roles.manage',
      'roles.read',
      'users.manage',
      'users.read',
    ]);
  });
});

describe('built-in roles', () => {
  const roles = Object.values(SYSTEM_ROLES);

  it('reference only catalogued permissions, each usable at every grantable scope', () => {
    for (const role of roles) {
      expect(
        role.grantableScopes.every((s) => (ACTIVE_SCOPE_TYPES as readonly string[]).includes(s)),
      ).toBe(true);
      for (const key of role.permissions) {
        const permission = PERMISSION_BY_KEY.get(key);
        expect(permission, `${role.key}: ${key}`).toBeDefined();
        for (const scope of role.grantableScopes) {
          expect(permission?.allowedScopes, `${role.key}: ${key} at ${scope}`).toContain(scope);
        }
      }
    }
  });

  it('gives non-delegable permissions only to OWNER', () => {
    for (const role of roles) {
      if (role.key === 'OWNER') continue;
      for (const key of role.permissions) expect(PERMISSION_BY_KEY.get(key)?.delegable).toBe(true);
    }
  });

  it('gives OWNER every organisation-level permission', () => {
    expect([...SYSTEM_ROLES.OWNER.permissions].sort()).toEqual(
      PERMISSIONS.filter((p) => (p.allowedScopes as readonly string[]).includes('ORGANIZATION'))
        .map((p) => p.key)
        .sort(),
    );
  });

  it('keeps ADMIN away from ownership, role definition, audit, settings changes and pay', () => {
    const admin = new Set<string>(SYSTEM_ROLES.ADMIN.permissions);
    for (const key of [
      'roles.manage',
      'audit.read',
      'settings.manage',
      'compensation.read',
      'compensation.propose',
      'compensation.approve',
      'payroll.prepare',
      'payroll.approve',
    ]) {
      expect(admin.has(key), key).toBe(false);
    }
  });

  it('keeps PAYROLL_STAFF to least privilege, with no approval rights', () => {
    expect([...SYSTEM_ROLES.PAYROLL_STAFF.permissions].sort()).toEqual([
      'compensation.propose',
      'compensation.read',
      'payroll.prepare',
      'workforce.read',
    ]);
  });

  it('limits EMPLOYEE to SELF scope', () => {
    expect(SYSTEM_ROLES.EMPLOYEE.grantableScopes).toEqual(['SELF']);
  });
});
