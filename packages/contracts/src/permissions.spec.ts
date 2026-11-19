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
      'organization',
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
      'assignments.manage', // Phase 2 Batch 2.4: assignments (ORGANIZATION; PROGRAM from 2.8)
      'attendance.approve', // Phase 4 Batch 4.1: activated (no route until Batch 4.6)
      'attendance.manage', // Phase 4 Batch 4.1: activated (no route until Batch 4.3)
      'attendance.manage_pins', // Phase 4 Batch 4.1: new (no route until Batch 4.2)
      'attendance.policies.manage', // Phase 4 Batch 4.1: /attendance/policies writes (ORGANIZATION)
      'attendance.read', // Phase 4 Batch 4.1: /attendance/policies reads, policy resolution
      'attendance.reopen', // Phase 4 Batch 4.1: new (no route until Batch 4.6)
      'audit.read',
      'documents.manage', // Phase 2 Batch 2.10 (ADMIN: P12c)
      'documents.read', // Phase 2 Batch 2.10 (ADMIN: P12c; EMPLOYEE SELF: own, VISIBLE)
      'documents.read_restricted', // Phase 2 Batch 2.10: restricted categories (P23)
      'documents.verify', // Phase 2 Batch 2.10 (never ADMIN) // Batch 9: GET /audit/events
      'grants.read',
      'kiosks.manage', // Phase 4 Batch 4.1: activated (no route until Batch 4.2)
      'organization.manage', // Phase 2 Batch 2.1: /organization/*
      'organization.manage_identity', // Phase 2 Batch 2.1: protected legal identity (Owner only)
      'organization.manage_safeguarding', // Phase 3 Batch 3.4A: downgrade BLOCKING; activation (Owner only, S43)
      'organization.read', // Phase 2 Batch 2.1
      'roles.assign',
      'roles.manage',
      'roles.read',
      'schedules.approve_overlap', // Phase 3 Batch 3.3: overlap authorization (ADMIN, S9)
      'schedules.manage', // Phase 3 Batch 3.1A: /schedules writes (ORGANIZATION, PROGRAM)
      'schedules.publish', // Phase 3 Batch 3.2: publication (ORGANIZATION, PROGRAM; ADMIN, S27)
      'schedules.read', // Phase 3 Batch 3.1A: /schedules reads (SELF: /me/schedule, Batch 3.5)
      'schedules.read_coverage_terms', // Phase 3 Batch 3.4B: coverage pay category (ADMIN, S15)
      'users.manage',
      'users.read',
      'workforce.manage', // Phase 2 Batch 2.3: /people (organization-wide only, P32)
      'workforce.read', // Phase 2 Batch 2.3: /people (ORGANIZATION; SELF from 2.5)
      'workforce.read_minors', // Phase 2 Batch 2.3: age-protected Persons (P39)
      'workforce.read_protected', // Phase 2 Batch 2.3: tier 2 (P12b adds EMPLOYEE SELF)
    ]);
  });

  it('keeps workforce.manage organization-wide and leaves later workforce keys reserved', () => {
    expect(PERMISSION_BY_KEY.get('workforce.manage')?.allowedScopes).toEqual(['ORGANIZATION']);
    expect(PERMISSION_BY_KEY.get('assignments.manage')?.status).toBe('ACTIVE');
    expect(SYSTEM_ROLES.PAYROLL_STAFF.permissions).not.toContain('assignments.manage');
    expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain('workforce.read_protected');
    expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain('workforce.read_minors');
    expect(SYSTEM_ROLES.PAYROLL_STAFF.permissions).toEqual(
      expect.not.arrayContaining([
        'workforce.read_protected',
        'workforce.read_minors',
        'workforce.manage',
      ]),
    );
    // P12b: EMPLOYEE (SELF only) holds read_protected for its own data.
    expect(SYSTEM_ROLES.EMPLOYEE.permissions).toContain('workforce.read_protected');
    expect(SYSTEM_ROLES.EMPLOYEE.grantableScopes).toEqual(['SELF']);
    expect(SYSTEM_ROLES.EMPLOYEE.permissions).not.toContain('workforce.read_minors');
    expect(SYSTEM_ROLES.OWNER.permissions).toEqual(
      expect.arrayContaining(['workforce.read_protected', 'workforce.read_minors']),
    );
  });
});

describe('documents (Batch 2.10)', () => {
  it('gives ADMIN non-restricted read and manage only (P12c)', () => {
    expect(SYSTEM_ROLES.ADMIN.permissions).toEqual(
      expect.arrayContaining(['documents.read', 'documents.manage']),
    );
    for (const key of [
      'documents.verify',
      'documents.read_restricted',
      'workforce.read_protected',
      'workforce.read_minors',
    ] as const) {
      expect(SYSTEM_ROLES.ADMIN.permissions).not.toContain(key);
    }
  });

  it('gives EMPLOYEE documents.read only (SELF), and Payroll Staff no documents', () => {
    const employeeDocs = SYSTEM_ROLES.EMPLOYEE.permissions.filter((p) =>
      p.startsWith('documents.'),
    );
    expect(employeeDocs).toEqual(['documents.read']);
    expect(SYSTEM_ROLES.PAYROLL_STAFF.permissions.some((p) => p.startsWith('documents.'))).toBe(
      false,
    );
  });

  it('keeps restricted reading organization-wide and management off supervisor scope', () => {
    expect(PERMISSION_BY_KEY.get('documents.read_restricted')?.allowedScopes).toEqual([
      'ORGANIZATION',
    ]);
    expect(PERMISSION_BY_KEY.get('documents.manage')?.allowedScopes).toEqual([
      'ORGANIZATION',
      'PROGRAM',
    ]);
    expect(PERMISSION_BY_KEY.get('documents.verify')?.allowedScopes).toEqual([
      'ORGANIZATION',
      'PROGRAM',
    ]);
    expect(SYSTEM_ROLES.OWNER.permissions).toEqual(
      expect.arrayContaining([
        'documents.read',
        'documents.read_restricted',
        'documents.manage',
        'documents.verify',
      ]),
    );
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
      'organization.manage_identity',
      'organization.manage_safeguarding',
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

  it('makes protected legal identity non-delegable and Owner-only (Batch 2.1)', () => {
    expect(PERMISSION_BY_KEY.get('organization.manage_identity')).toMatchObject({
      allowedScopes: ['ORGANIZATION'],
      delegable: false,
      sensitivity: 'RESTRICTED',
      status: 'ACTIVE',
    });
    const holders = Object.values(SYSTEM_ROLES)
      .filter((role) =>
        (role.permissions as readonly string[]).includes('organization.manage_identity'),
      )
      .map((role) => role.key);
    expect(holders).toEqual(['OWNER']);
  });

  it('gives ADMIN ordinary organization management but not legal identity (decision P12a)', () => {
    const admin = new Set<string>(SYSTEM_ROLES.ADMIN.permissions);
    expect(admin.has('organization.read')).toBe(true);
    expect(admin.has('organization.manage')).toBe(true);
    expect(admin.has('organization.manage_identity')).toBe(false);
    for (const role of ['EMPLOYEE', 'PAYROLL_STAFF'] as const) {
      const keys = SYSTEM_ROLES[role].permissions as readonly string[];
      expect(
        keys.some((key) => key.startsWith('organization.')),
        role,
      ).toBe(false);
    }
  });

  it('limits EMPLOYEE to SELF scope', () => {
    expect(SYSTEM_ROLES.EMPLOYEE.grantableScopes).toEqual(['SELF']);
  });
});
