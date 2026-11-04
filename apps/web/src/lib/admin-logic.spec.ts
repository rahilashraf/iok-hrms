import { describe, expect, it } from 'vitest';
import type { Permission, Role } from '@iok/contracts';
import { activeScopes, offerableRoles } from '@/components/admin/invite-dialog';
import { unavailableReason } from '@/components/admin/role-editor';
import { grantState, groupOf, isReserved, permissionDescription, permissionModule } from './labels';
import { crumbsFor, isActive, NAV_ITEMS, PermissionSet } from './navigation';

// Pure presentation logic used by the administration pages. These decide only what the UI
// offers; the API enforces every rule independently (covered by e2e/admin.e2e.ts).

function role(partial: Partial<Role>): Role {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    key: null,
    name: 'Role',
    description: null,
    kind: 'CUSTOM',
    isActive: true,
    grantableScopes: ['ORGANIZATION'],
    permissions: [],
    version: 1,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    ...partial,
  };
}

function perms(entries: [string, ('ORGANIZATION' | 'SELF')[]][]): PermissionSet {
  return new PermissionSet({
    roles: [],
    permissions: entries.map(([key, scopes]) => ({ key, scopes })),
  });
}

const visibleKeys = (p: PermissionSet) =>
  NAV_ITEMS.filter((i) => i.href && i.visible(p)).map((i) => i.key);

describe('administration navigation', () => {
  it('shows nothing administrative for SELF-scoped access (Employee)', () => {
    const employee = perms([
      ['users.read', ['SELF']],
      ['grants.read', ['SELF']],
    ]);
    expect(visibleKeys(employee)).toEqual(['dashboard']);
  });

  it('shows each page only with the organisation-wide permission it needs', () => {
    expect(visibleKeys(perms([['users.read', ['ORGANIZATION']]]))).toEqual(['dashboard', 'users']);
    expect(visibleKeys(perms([['roles.read', ['ORGANIZATION']]]))).toEqual(['dashboard', 'roles']);
    expect(
      visibleKeys(
        perms([
          ['users.read', ['ORGANIZATION']],
          ['users.manage', ['ORGANIZATION']],
          ['roles.read', ['ORGANIZATION']],
        ]),
      ),
    ).toEqual(['dashboard', 'users', 'invitations', 'roles']);
  });

  it('marks the current section and builds breadcrumbs', () => {
    expect(isActive('/users', '/users/abc')).toBe(true);
    expect(isActive('/users', '/users-other')).toBe(false);
    expect(isActive('/', '/users')).toBe(false);
    expect(crumbsFor('/users/abc')).toEqual([
      { label: 'Users', href: '/users' },
      { label: 'User details' },
    ]);
    expect(crumbsFor('/roles/new').at(-1)).toEqual({ label: 'New role' });
  });
});

describe('roles offered for granting and inviting', () => {
  const owner = role({ key: 'OWNER', kind: 'SYSTEM', name: 'Owner' });
  const employee = role({ key: 'EMPLOYEE', kind: 'SYSTEM', grantableScopes: ['SELF'] });
  const inactive = role({ name: 'Old', isActive: false });
  const futureOnly = role({ name: 'Dept', grantableScopes: ['DEPARTMENT'] });

  it('never offers Owner to a non-Owner, inactive roles, or roles without a usable scope', () => {
    expect(offerableRoles([owner, employee, inactive, futureOnly], false)).toEqual([employee]);
    expect(offerableRoles([owner, employee], true)).toEqual([owner, employee]);
  });

  it('offers only the scopes the API supports today', () => {
    expect(activeScopes(role({ grantableScopes: ['ORGANIZATION', 'DEPARTMENT', 'SELF'] }))).toEqual(
      ['ORGANIZATION', 'SELF'],
    );
  });
});

describe('permission editor availability', () => {
  const p = (partial: Partial<Permission>): Permission => ({
    key: 'users.read',
    resource: 'users',
    action: 'read',
    description: 'View user accounts',
    allowedScopes: ['ORGANIZATION', 'SELF'],
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    ...partial,
  });
  const holdsAll = () => true;

  it('blocks Owner-only permissions', () => {
    expect(unavailableReason(p({ delegable: false }), ['ORGANIZATION'], holdsAll)).toMatch(
      /Owner only/,
    );
  });

  it('blocks permissions unusable at the chosen scopes', () => {
    expect(unavailableReason(p({ allowedScopes: ['SELF'] }), ['ORGANIZATION'], holdsAll)).toMatch(
      /Not usable/,
    );
    expect(
      unavailableReason(p({ allowedScopes: ['SELF'] }), ['ORGANIZATION', 'SELF'], holdsAll),
    ).toBeNull();
  });

  it('blocks permissions the editor does not hold organisation-wide', () => {
    expect(unavailableReason(p({}), ['ORGANIZATION'], () => false)).toMatch(/do not hold/);
  });

  it('allows reserved permissions (they are labelled, not hidden)', () => {
    expect(unavailableReason(p({ status: 'RESERVED' }), ['ORGANIZATION'], holdsAll)).toBeNull();
  });
});

describe('labels', () => {
  const base = {
    validFrom: '2026-11-01T00:00:00Z',
    validUntil: null,
    revokedAt: null,
    revocationReason: null,
  };
  const now = Date.parse('2026-11-03T12:00:00Z');

  it('derives grant states from history fields', () => {
    expect(grantState(base, now)).toMatchObject({ label: 'Active', current: true });
    expect(grantState({ ...base, validUntil: '2026-11-02T00:00:00Z' }, now)).toMatchObject({
      label: 'Expired',
      current: false,
    });
    expect(grantState({ ...base, validFrom: '2026-11-05T00:00:00Z' }, now)).toMatchObject({
      label: 'Scheduled',
      current: true,
    });
    expect(
      grantState({ ...base, revokedAt: '2026-11-02T00:00:00Z', revocationReason: 'REVOKED' }, now),
    ).toMatchObject({ label: 'Revoked' });
    expect(
      grantState(
        { ...base, revokedAt: '2026-11-02T00:00:00Z', revocationReason: 'ACCOUNT_DEACTIVATED' },
        now,
      ),
    ).toMatchObject({ label: 'Ended by deactivation' });
  });

  it('groups permissions and shortens SELF notes', () => {
    expect(groupOf('payroll.prepare')).toBe('Compensation and payroll');
    expect(groupOf('kiosks.manage')).toBe('Attendance');
    expect(permissionDescription('users.read')).toContain('(SELF:');
    expect(permissionDescription('users.read', true)).toBe('View user accounts');
  });

  it('tells reserved permissions apart from active ones', () => {
    expect(isReserved('users.read')).toBe(false);
    expect(isReserved('roles.assign')).toBe(false);
    expect(isReserved('leave.request')).toBe(true);
    expect(isReserved('payroll.prepare')).toBe(true);
    expect(isReserved('not.a.permission')).toBe(true);
    expect(permissionModule('leave.request')).toBe('Leave (Phase 8)');
  });
});
