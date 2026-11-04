import { describe, expect, it } from 'vitest';
import { formatCalendarDate, todayInToronto } from './format';
import { IdempotentOperation } from './idempotency';
import { crumbsFor, isActive, NAV_ITEMS, PermissionSet } from './navigation';

function perms(entries: Record<string, string[]>) {
  return new PermissionSet({
    userId: '00000000-0000-4000-8000-000000000000',
    roles: [],
    permissions: Object.entries(entries).map(([key, scopes]) => ({ key, scopes })),
  } as unknown as ConstructorParameters<typeof PermissionSet>[0]);
}

describe('idempotent create operations (Batch 2.2)', () => {
  it('reuses the key only for a retry of the same payload', () => {
    let n = 0;
    const op = new IdempotentOperation(() => `key-${(n += 1)}`);
    const first = op.keyFor({ name: 'Weekend', code: 'W' });
    expect(op.keyFor({ code: 'W', name: 'Weekend' })).toBe(first); // same payload, any order
    const changed = op.keyFor({ name: 'Weekend 2', code: 'W' });
    expect(changed).not.toBe(first); // a different operation
    op.reset();
    expect(op.keyFor({ name: 'Weekend 2', code: 'W' })).not.toBe(changed); // after success
  });

  it('uses UUIDs by default', () => {
    expect(new IdempotentOperation().keyFor({})).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});

describe('organization navigation', () => {
  const orgItems = ['organization', 'programs', 'positions', 'work-locations', 'legal-employer'];

  it('shows the Organization items with organisation-wide organization.read only', () => {
    const visibleTo = (p: PermissionSet) => NAV_ITEMS.filter((i) => i.visible(p)).map((i) => i.key);
    const admin = visibleTo(perms({ 'organization.read': ['ORGANIZATION'] }));
    for (const key of orgItems) expect(admin).toContain(key);
    const employee = visibleTo(perms({ 'users.read': ['SELF'], 'workforce.read': ['SELF'] }));
    for (const key of orgItems) expect(employee).not.toContain(key);
    const payroll = visibleTo(perms({ 'workforce.read': ['ORGANIZATION'] }));
    for (const key of orgItems) expect(payroll).not.toContain(key);
  });

  it('marks only the overview active on /organization, and only Programs on a program', () => {
    const overview = NAV_ITEMS.find((i) => i.key === 'organization');
    expect(overview?.exact).toBe(true);
    expect(isActive('/organization', '/organization', true)).toBe(true);
    expect(isActive('/organization', '/organization/programs', true)).toBe(false);
    expect(isActive('/organization/programs', '/organization/programs/abc')).toBe(true);
  });

  it('builds breadcrumbs for every organization page', () => {
    expect(crumbsFor('/organization')).toEqual([{ label: 'Organization' }]);
    expect(crumbsFor('/organization/programs/abc').map((c) => c.label)).toEqual([
      'Organization',
      'Programs',
      'Program',
    ]);
    expect(crumbsFor('/organization/legal-employer').at(-1)?.label).toBe('Legal employer');
  });
});

describe('calendar dates', () => {
  it('uses the Toronto calendar day', () => {
    expect(todayInToronto(new Date('2026-11-05T03:59:00Z'))).toBe('2026-11-04');
    expect(todayInToronto(new Date('2026-11-05T05:00:00Z'))).toBe('2026-11-05');
  });

  it('formats an effective date without shifting it by time zone', () => {
    expect(formatCalendarDate('2026-09-01')).toMatch(/Sep\.? 1, 2026/);
  });
});
