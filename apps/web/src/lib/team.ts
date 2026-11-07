import type { EffectiveAccessResponse } from '@iok/contracts';
import type { PermissionSet } from '@/lib/navigation';

/**
 * My Team (Batch 2.9): what the caller's own grants cover, described from `GET /access/me`
 * (the API's scope labels), and which list views make sense. Display only; the API filters
 * every list in SQL.
 */

type Roles = EffectiveAccessResponse['roles'];

export interface TeamCoverage {
  readonly items: { key: string; label: string; tone: 'info' | 'success' | 'neutral' }[];
  /** Programs the caller holds a PROGRAM grant for (for the program filter). */
  readonly programs: { id: string; name: string }[];
  readonly supervises: boolean;
  readonly organisation: boolean;
}

export function teamCoverage(roles: Roles): TeamCoverage {
  const items: TeamCoverage['items'] = [];
  const programs = new Map<string, string>();
  let supervises = false;
  let organisation = false;
  for (const r of roles) {
    if (r.scopeType === 'PROGRAM' && r.scopeId) {
      const name = r.scopeLabel ?? 'A program';
      programs.set(r.scopeId, name);
      items.push({ key: `p-${r.roleId}-${r.scopeId}`, label: `${r.name} · ${name}`, tone: 'info' });
    } else if (r.scopeType === 'ASSIGNED_PEOPLE') {
      supervises = true;
      items.push({
        key: `a-${r.roleId}`,
        label: `${r.name} · ${r.scopeLabel ?? 'People they supervise'}`,
        tone: 'success',
      });
    } else if (r.scopeType === 'ORGANIZATION') {
      organisation = true;
      items.push({
        key: `o-${r.roleId}`,
        label: `${r.name} · Whole organisation`,
        tone: 'neutral',
      });
    }
  }
  return {
    items,
    programs: [...programs]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    supervises,
    organisation,
  };
}

export type TeamView = 'all' | 'supervised';

/**
 * "Everyone my access covers" is offered only to readers without organisation-wide
 * `workforce.read` (for them it would be the whole directory, which has its own page);
 * "People I supervise" is always offered (it matches no one without a linked Person).
 */
export function teamViews(
  perms: PermissionSet,
  coverage: TeamCoverage,
): { value: TeamView; label: string }[] {
  if (perms.hasOrg('workforce.read')) return [{ value: 'supervised', label: 'People I supervise' }];
  // Supervisor access only: everything it covers is the people one supervises.
  if (coverage.programs.length === 0) return [{ value: 'all', label: 'People I supervise' }];
  return [
    { value: 'all', label: 'Everyone my access covers' },
    { value: 'supervised', label: 'People I supervise' },
  ];
}
