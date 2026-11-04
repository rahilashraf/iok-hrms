import { PERMISSION_BY_KEY, type ScopeType } from '@iok/contracts';

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export const USER_STATUS: Record<string, { label: string; tone: Tone }> = {
  INVITED: { label: 'Invited', tone: 'info' },
  ACTIVE: { label: 'Active', tone: 'success' },
  DEACTIVATED: { label: 'Deactivated', tone: 'neutral' },
};

export const CREDENTIAL_STATE: Record<string, string> = {
  NONE: 'No password yet (invitation not accepted)',
  PASSWORD_SET: 'Password set',
  RESET_REQUIRED: 'Waiting for the person to set a new password',
};

export const INVITATION_STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: 'Pending', tone: 'info' },
  EXPIRED: { label: 'Expired', tone: 'warning' },
  ACCEPTED: { label: 'Accepted', tone: 'success' },
  REVOKED: { label: 'Revoked', tone: 'neutral' },
  SUPERSEDED: { label: 'Superseded', tone: 'neutral' },
};

export const SCOPE_LABEL: Record<ScopeType, string> = {
  ORGANIZATION: 'Whole organisation',
  SELF: 'Own records only',
  DEPARTMENT: 'Department',
  PROGRAM: 'Program',
  ASSIGNED_PEOPLE: 'Assigned people',
};

/** Short form for badges. */
export const SCOPE_SHORT: Record<ScopeType, string> = {
  ORGANIZATION: 'organisation',
  SELF: 'own records',
  DEPARTMENT: 'department',
  PROGRAM: 'program',
  ASSIGNED_PEOPLE: 'assigned people',
};

/** Functional groups of the permission catalogue, in display order. */
export const RESOURCE_GROUPS: readonly { label: string; resources: readonly string[] }[] = [
  { label: 'Users and access', resources: ['users', 'roles', 'grants'] },
  { label: 'Audit and settings', resources: ['audit', 'settings'] },
  { label: 'Workforce', resources: ['workforce', 'assignments'] },
  { label: 'Scheduling', resources: ['schedules'] },
  { label: 'Attendance', resources: ['attendance', 'kiosks'] },
  { label: 'Volunteers', resources: ['volunteers'] },
  { label: 'Compensation and payroll', resources: ['compensation', 'payroll'] },
  { label: 'Leave', resources: ['leave'] },
  { label: 'Reports', resources: ['reports'] },
];

export function groupOf(key: string): string {
  const resource = key.split('.')[0] ?? key;
  return RESOURCE_GROUPS.find((g) => g.resources.includes(resource))?.label ?? 'Other';
}

/** Catalogue description; `short` drops the "(SELF: …)" note where the scope is shown anyway. */
export function permissionDescription(key: string, short = false): string {
  const text = PERMISSION_BY_KEY.get(key)?.description ?? key;
  return short ? text.replace(/\s*\(SELF:[^)]*\)/, '') : text;
}

/**
 * Reserved permissions are defined in the catalogue but no endpoint enforces them yet: they
 * grant nothing until their module is built. Unknown keys count as reserved (inert).
 */
export function isReserved(key: string): boolean {
  return PERMISSION_BY_KEY.get(key)?.status !== 'ACTIVE';
}

/** The module a permission belongs to, e.g. "Workforce (Phase 2)". */
export function permissionModule(key: string): string {
  return PERMISSION_BY_KEY.get(key)?.module ?? 'A later module';
}

/** Status of a grant at `now`, from its history fields. */
export function grantState(
  grant: {
    revokedAt: string | null;
    revocationReason: string | null;
    validFrom: string;
    validUntil: string | null;
  },
  now: number,
): { label: string; tone: Tone; current: boolean } {
  if (grant.revokedAt) {
    return grant.revocationReason === 'ACCOUNT_DEACTIVATED'
      ? { label: 'Ended by deactivation', tone: 'neutral', current: false }
      : { label: 'Revoked', tone: 'neutral', current: false };
  }
  if (grant.validUntil && Date.parse(grant.validUntil) <= now) {
    return { label: 'Expired', tone: 'neutral', current: false };
  }
  if (Date.parse(grant.validFrom) > now) return { label: 'Scheduled', tone: 'info', current: true };
  return { label: 'Active', tone: 'success', current: true };
}
