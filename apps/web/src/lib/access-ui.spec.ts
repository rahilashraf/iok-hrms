import type {
  EffectiveAccessResponse,
  Permission,
  Role,
  ScopeType,
  SupervisionRelationship,
} from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  assignedPeopleAvailability,
  grantableRoles,
  grantableScopesOf,
  grantScopeText,
  ineffectiveScopes,
  isConsequential,
  permissionUnavailable,
  roleChanges,
} from './access-logic';
import { SCOPE_LABEL } from './labels';
import { crumbsFor, NAV_ITEMS, PermissionSet } from './navigation';
import {
  canSeeCancelled,
  groupByAssignment,
  oversightActions,
  relationshipActions,
  sortRelationships,
} from './supervision';
import { teamCoverage, teamViews } from './team';

/** Phase 2, Batch 2.9: scoped-access and supervision UI logic (display only). */

const name = (s: ScopeType) => SCOPE_LABEL[s];

function perms(entries: Record<string, string[]>): PermissionSet {
  return new PermissionSet({
    roles: [],
    permissions: Object.entries(entries).map(([key, scopes]) => ({
      key,
      scopes: scopes as EffectiveAccessResponse['permissions'][number]['scopes'],
    })),
  });
}

function role(over: Partial<Role> = {}): Role {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    key: null,
    name: 'Program manager',
    description: null,
    kind: 'CUSTOM',
    isActive: true,
    grantableScopes: ['PROGRAM', 'ASSIGNED_PEOPLE'],
    permissions: ['workforce.read', 'assignments.manage'],
    version: 3,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    ...over,
  };
}

function permission(over: Partial<Permission> = {}): Permission {
  return {
    key: 'workforce.read',
    resource: 'workforce',
    action: 'read',
    description: 'Read people',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    ...over,
  };
}

describe('PermissionSet unit scopes', () => {
  it('counts organisation, program and supervisor scopes, never SELF', () => {
    const p = perms({ 'workforce.read': ['PROGRAM'], 'users.read': ['SELF'] });
    expect(p.hasUnit('workforce.read')).toBe(true);
    expect(p.hasUnitOnly('workforce.read')).toBe(true);
    expect(p.hasOrg('workforce.read')).toBe(false);
    expect(p.hasUnit('users.read')).toBe(false);
    expect(perms({ 'workforce.read': ['ORGANIZATION'] }).hasUnitOnly('workforce.read')).toBe(false);
  });

  it('offers My Team to program and supervisor readers only (not SELF-only, not org-only)', () => {
    const team = NAV_ITEMS.find((i) => i.key === 'my-team');
    expect(team?.href).toBe('/team');
    expect(team?.visible(perms({ 'workforce.read': ['ASSIGNED_PEOPLE'] }))).toBe(true);
    expect(team?.visible(perms({ 'workforce.read': ['PROGRAM'] }))).toBe(true);
    expect(team?.visible(perms({ 'workforce.read': ['SELF'] }))).toBe(false);
    expect(team?.visible(perms({ 'workforce.read': ['ORGANIZATION'] }))).toBe(false);
    expect(team?.visible(perms({ 'workforce.read': ['ORGANIZATION', 'PROGRAM'] }))).toBe(true);
    expect(team?.visible(perms({}))).toBe(false);
  });
});

describe('breadcrumbs', () => {
  it('lead program and supervisor readers back to My Team, organisation readers to the directory', () => {
    const id = '/workforce/people/00000000-0000-4000-8000-000000000001';
    expect(crumbsFor(id, perms({ 'workforce.read': ['PROGRAM'] }))[0]).toEqual({
      label: 'My team',
      href: '/team',
    });
    expect(crumbsFor(id, perms({ 'workforce.read': ['ORGANIZATION'] }))[0]?.href).toBe(
      '/workforce',
    );
    expect(crumbsFor('/team')).toEqual([{ label: 'My team' }]);
  });
});

describe('grant dialog', () => {
  it('offers every grantable scope except DEPARTMENT, and only grantable roles', () => {
    expect(grantableScopesOf(role({ grantableScopes: ['DEPARTMENT', 'PROGRAM'] }))).toEqual([
      'PROGRAM',
    ]);
    const roles = [
      role({ id: '00000000-0000-4000-8000-000000000002', grantableScopes: ['DEPARTMENT'] }),
      role({ id: '00000000-0000-4000-8000-000000000003', isActive: false }),
      role({
        id: '00000000-0000-4000-8000-000000000004',
        key: 'OWNER',
        grantableScopes: ['ORGANIZATION'],
      }),
      role({ id: '00000000-0000-4000-8000-000000000005' }),
    ];
    expect(grantableRoles(roles, false).map((r) => r.id)).toEqual([
      '00000000-0000-4000-8000-000000000005',
    ]);
    expect(grantableRoles(roles, true)).toHaveLength(2);
  });

  it('offers "People they supervise" only with a linked person the caller can see', () => {
    expect(assignedPeopleAvailability(null).available).toBe(false);
    const linked = assignedPeopleAvailability({ id: 'x', displayName: 'Amina Test' });
    expect(linked.available).toBe(true);
    expect(linked.explanation).toContain('Amina Test');
  });

  it('describes a grant scope with the API label', () => {
    expect(grantScopeText({ scopeType: 'PROGRAM', scopeLabel: 'School' }, name)).toBe(
      'Program: School',
    );
    expect(
      grantScopeText({ scopeType: 'ASSIGNED_PEOPLE', scopeLabel: 'People they supervise' }, name),
    ).toBe('People they supervise');
    expect(grantScopeText({ scopeType: 'ORGANIZATION' }, name)).toBe('Whole organisation');
  });
});

describe('role editor', () => {
  it('saves only changed fields, so unit scopes are never dropped by an unrelated edit', () => {
    const r = role();
    const renamed = roleChanges(r, {
      name: 'Program lead',
      description: '',
      permissionKeys: r.permissions,
      scopes: ['ASSIGNED_PEOPLE', 'PROGRAM'],
    });
    expect(renamed.name).toBe('Program lead');
    expect(renamed.grantableScopes).toBeUndefined();
    expect(renamed.permissionKeys).toBeUndefined();
    expect(isConsequential(renamed)).toBe(false);
  });

  it('reports exact scope and permission changes and flags them as consequential', () => {
    const r = role();
    const c = roleChanges(r, {
      name: r.name,
      description: '',
      permissionKeys: ['workforce.read'],
      scopes: ['PROGRAM', 'ORGANIZATION'],
    });
    expect(c.grantableScopes).toEqual(['PROGRAM', 'ORGANIZATION']);
    expect(c.addedScopes).toEqual(['ORGANIZATION']);
    expect(c.removedScopes).toEqual(['ASSIGNED_PEOPLE']);
    expect(c.removedPermissions).toEqual(['assignments.manage']);
    expect(c.addedPermissions).toEqual([]);
    expect(isConsequential(c)).toBe(true);
  });

  it('keeps an inert scope it cannot send unless the scopes are changed, and says so', () => {
    const r = role({ grantableScopes: ['ORGANIZATION', 'DEPARTMENT'] });
    const unchanged = roleChanges(r, {
      name: r.name,
      description: '',
      permissionKeys: r.permissions,
      scopes: ['ORGANIZATION'],
    });
    expect(unchanged.grantableScopes).toBeUndefined();
    expect(unchanged.droppedUnsupported).toEqual([]);
    const changed = roleChanges(r, {
      name: r.name,
      description: '',
      permissionKeys: r.permissions,
      scopes: ['ORGANIZATION', 'PROGRAM'],
    });
    expect(changed.droppedUnsupported).toEqual(['DEPARTMENT']);
  });

  it('marks permissions unusable at the chosen scopes and notes scopes without effect', () => {
    const orgOnly = permission({ key: 'workforce.manage', allowedScopes: ['ORGANIZATION'] });
    expect(permissionUnavailable(orgOnly, ['PROGRAM'], () => true, name)).toMatch(
      /Not usable.*whole organisation/,
    );
    expect(
      permissionUnavailable(orgOnly, ['PROGRAM', 'ORGANIZATION'], () => true, name),
    ).toBeNull();
    expect(ineffectiveScopes(orgOnly, ['PROGRAM', 'ORGANIZATION'])).toEqual(['PROGRAM']);
    expect(
      permissionUnavailable(permission({ delegable: false }), ['PROGRAM'], () => true, name),
    ).toMatch(/Owner only/);
    expect(permissionUnavailable(permission(), ['PROGRAM'], () => false, name)).toMatch(
      /do not hold/,
    );
  });
});

function rel(over: Partial<SupervisionRelationship> = {}): SupervisionRelationship {
  return {
    id: crypto.randomUUID(),
    type: 'assignment',
    supervisor: { personId: crypto.randomUUID(), displayName: 'Sup' },
    supervisee: { personId: crypto.randomUUID(), displayName: 'Worker' },
    assignment: {
      id: '00000000-0000-4000-8000-0000000000a1',
      program: { id: crypto.randomUUID(), name: 'School' },
      position: { id: crypto.randomUUID(), title: 'Teacher' },
    },
    kind: 'SECONDARY',
    startDate: '2026-01-01',
    endDate: null,
    phase: 'CURRENT',
    status: 'ACTIVE',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    version: 1,
    ...over,
  };
}

describe('supervision display', () => {
  it('orders current before upcoming, ended and cancelled; primary first', () => {
    const items = [
      rel({ id: 'ended', phase: 'ENDED' }),
      rel({ id: 'cancelled', status: 'CANCELLED', phase: null }),
      rel({ id: 'secondary' }),
      rel({ id: 'upcoming', phase: 'UPCOMING' }),
      rel({ id: 'primary', kind: 'PRIMARY' }),
    ];
    expect(sortRelationships(items).map((r) => r.id)).toEqual([
      'primary',
      'secondary',
      'upcoming',
      'ended',
      'cancelled',
    ]);
  });

  it('groups assignment supervision by assignment', () => {
    const other = {
      id: '00000000-0000-4000-8000-0000000000a2',
      program: { id: crypto.randomUUID(), name: 'Masjid' },
      position: { id: crypto.randomUUID(), title: 'Helper' },
    };
    const groups = groupByAssignment([rel(), rel({ assignment: other }), rel()]);
    expect(groups.map((g) => [g.label, g.relationships.length])).toEqual([
      ['Masjid · Helper', 1],
      ['School · Teacher', 2],
    ]);
  });

  it('offers changes by scope: general supervision organisation-wide only', () => {
    const program = perms({ 'assignments.manage': ['PROGRAM'] });
    const org = perms({ 'assignments.manage': ['ORGANIZATION'] });
    expect(relationshipActions(rel(), program)).toEqual({ end: true, cancel: true });
    expect(relationshipActions(rel({ type: 'person', assignment: null }), program)).toEqual({
      end: false,
      cancel: false,
    });
    expect(relationshipActions(rel({ type: 'person', assignment: null }), org)).toEqual({
      end: true,
      cancel: true,
    });
    expect(relationshipActions(rel({ phase: 'ENDED' }), org)).toEqual({ end: false, cancel: true });
    expect(relationshipActions(rel({ status: 'CANCELLED', phase: null }), org)).toEqual({
      end: false,
      cancel: false,
    });
    expect(relationshipActions(rel(), perms({ 'assignments.manage': ['SELF'] }))).toEqual({
      end: false,
      cancel: false,
    });
  });

  it('manages oversight organisation-wide only and shows cancelled to organisation readers', () => {
    const o = { status: 'ACTIVE' as const, phase: 'CURRENT' as const };
    expect(oversightActions(o, perms({ 'assignments.manage': ['PROGRAM'] }))).toEqual({
      end: false,
      cancel: false,
    });
    expect(oversightActions(o, perms({ 'assignments.manage': ['ORGANIZATION'] }))).toEqual({
      end: true,
      cancel: true,
    });
    expect(canSeeCancelled(perms({ 'workforce.read': ['PROGRAM'] }))).toBe(false);
    expect(canSeeCancelled(perms({ 'workforce.read': ['ORGANIZATION'] }))).toBe(true);
  });
});

describe('My Team', () => {
  const roles: EffectiveAccessResponse['roles'] = [
    {
      roleId: 'r1',
      key: null,
      name: 'Program manager',
      scopeType: 'PROGRAM',
      scopeId: 'p2',
      scopeLabel: 'Weekend',
    },
    {
      roleId: 'r1',
      key: null,
      name: 'Program manager',
      scopeType: 'PROGRAM',
      scopeId: 'p1',
      scopeLabel: 'School',
    },
    {
      roleId: 'r2',
      key: null,
      name: 'Supervisor',
      scopeType: 'ASSIGNED_PEOPLE',
      scopeId: 'x',
      scopeLabel: 'People they supervise',
    },
    { roleId: 'r3', key: 'EMPLOYEE', name: 'Employee', scopeType: 'SELF', scopeId: null },
  ];

  it('describes coverage from the API labels and lists the caller’s programs', () => {
    const c = teamCoverage(roles);
    expect(c.items.map((i) => i.label)).toEqual([
      'Program manager · Weekend',
      'Program manager · School',
      'Supervisor · People they supervise',
    ]);
    expect(c.programs).toEqual([
      { id: 'p1', name: 'School' },
      { id: 'p2', name: 'Weekend' },
    ]);
    expect(c.supervises).toBe(true);
  });

  it('offers views that match the caller’s access', () => {
    const c = teamCoverage(roles);
    expect(teamViews(perms({ 'workforce.read': ['PROGRAM'] }), c).map((v) => v.value)).toEqual([
      'all',
      'supervised',
    ]);
    expect(teamViews(perms({ 'workforce.read': ['ORGANIZATION'] }), c).map((v) => v.value)).toEqual(
      ['supervised'],
    );
    expect(
      teamViews(perms({ 'workforce.read': ['ASSIGNED_PEOPLE'] }), teamCoverage([roles[2]!])),
    ).toEqual([{ value: 'all', label: 'People I supervise' }]);
  });
});
