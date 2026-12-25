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
  PROGRAM: 'A program',
  ASSIGNED_PEOPLE: 'People they supervise',
};

/** Short form for badges. */
export const SCOPE_SHORT: Record<ScopeType, string> = {
  ORGANIZATION: 'organisation',
  SELF: 'own records',
  DEPARTMENT: 'department',
  PROGRAM: 'program',
  ASSIGNED_PEOPLE: 'people they supervise',
};

/** What each grantable scope means, for the role editor and the grant dialog (Batch 2.9). */
export const SCOPE_HELP: Partial<Record<ScopeType, string>> = {
  ORGANIZATION: 'Everyone and everything in IOK.',
  SELF: 'Only the account holder’s own records.',
  PROGRAM: 'People and work in one program, chosen when the role is granted.',
  ASSIGNED_PEOPLE:
    'People the account’s own linked person currently supervises. HRMS works this out; it is never chosen by hand.',
};

/** Supervision kinds and program oversight roles (Batch 2.7). */
export const SUPERVISION_KIND: Record<string, { label: string; tone: Tone }> = {
  PRIMARY: { label: 'Primary', tone: 'info' },
  SECONDARY: { label: 'Secondary', tone: 'neutral' },
};

export const OVERSIGHT_ROLE: Record<string, string> = {
  COORDINATOR: 'Coordinator',
  SUPERVISOR: 'Program supervisor',
};

export const SUPERVISION_WARNING: Record<string, string> = {
  cross_program_mutual_supervision:
    'These two people also supervise each other in another program over overlapping dates. This is allowed, but check it is intended.',
};

/** Functional groups of the permission catalogue, in display order. */
export const RESOURCE_GROUPS: readonly { label: string; resources: readonly string[] }[] = [
  { label: 'Users and access', resources: ['users', 'roles', 'grants'] },
  { label: 'Organization', resources: ['organization'] },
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
    if (grant.revocationReason === 'ACCOUNT_DEACTIVATED') {
      return { label: 'Ended by deactivation', tone: 'neutral', current: false };
    }
    if (grant.revocationReason === 'ACCOUNT_UNLINKED') {
      return { label: 'Ended by unlinking', tone: 'neutral', current: false };
    }
    return { label: 'Revoked', tone: 'neutral', current: false };
  }
  if (grant.validUntil && Date.parse(grant.validUntil) <= now) {
    return { label: 'Expired', tone: 'neutral', current: false };
  }
  if (Date.parse(grant.validFrom) > now) return { label: 'Scheduled', tone: 'info', current: true };
  return { label: 'Active', tone: 'success', current: true };
}

/** Plain-language names for audit actions; unknown actions show their code. */
export const AUDIT_ACTION_LABEL: Readonly<Record<string, string>> = {
  'access.denied': 'Access refused',
  'access.escalation_blocked': 'Privilege escalation blocked',
  'access.grant.created': 'Role assigned',
  'access.grant.revoked': 'Role revoked',
  'access.last_owner_blocked': 'Last Owner protected',
  'access.role.activated': 'Custom role activated',
  'access.role.created': 'Custom role created',
  'access.role.deactivated': 'Custom role deactivated',
  'access.role.updated': 'Custom role changed',
  'auth.login.blocked': 'Sign-in blocked',
  'auth.login.failed': 'Sign-in failed',
  'auth.login.locked': 'Sign-in locked temporarily',
  'auth.login.succeeded': 'Signed in',
  'auth.logout.succeeded': 'Signed out',
  'auth.mfa.challenge_issued': 'Two-step verification requested',
  'auth.mfa.disabled': 'Two-step verification turned off',
  'auth.mfa.enrollment_confirmed': 'Google Authenticator set up',
  'auth.mfa.enrollment_started': 'Google Authenticator setup started',
  'auth.mfa.recovery_code_used': 'Recovery code used',
  'auth.mfa.recovery_codes_generated': 'Recovery codes generated',
  'auth.mfa.step_up_required': 'Two-step verification required',
  'auth.mfa.verification_failed': 'Verification code rejected',
  'auth.mfa.verified': 'Two-step verification passed',
  'auth.password.change_failed': 'Password change failed',
  'auth.password.changed': 'Password changed',
  'auth.session.ended': 'Session ended',
  'auth.session.expired': 'Session expired',
  'auth.session.replay_rejected': 'Reused session rejected',
  'auth.session.revoked': 'Session signed out',
  'auth.session.revoked_others': 'Other sessions signed out',
  'identity.account.activated': 'Account activated',
  'identity.bootstrap.owner_invited': 'First Owner invited (setup)',
  'identity.bootstrap.refused': 'Owner setup refused',
  'identity.invitation.created': 'Invitation created',
  'identity.invitation.reissued': 'Invitation reissued',
  'identity.invitation.rejected': 'Invitation acceptance refused',
  'identity.invitation.revoked': 'Invitation revoked',
  'identity.mfa.reset': 'Two-step verification reset',
  'identity.owner.bootstrapped': 'First Owner activated',
  'identity.password_reset.completed': 'Password reset completed',
  'identity.password_reset.issued': 'Password reset issued',
  'identity.user.created': 'Account created',
  'identity.user.deactivated': 'Account deactivated',
  'identity.user.reactivated': 'Account reactivated',
  'identity.user.session_revoked': 'Session signed out by an administrator',
  'identity.user.sessions_revoked': 'All sessions signed out by an administrator',
  'identity.user.updated': 'Account details changed',
  'organization.updated': 'Organization details changed',
  'organization.identity_changed': 'Organization legal name changed',
  'organization.legal_employer.updated': 'Legal employer operating name changed',
  'organization.legal_employer.identity_changed': 'Legal employer legal name changed',
  'organization.program.created': 'Program created',
  'organization.program.updated': 'Program changed',
  'organization.program.deactivated': 'Program deactivated',
  'organization.program.reactivated': 'Program reactivated',
  'organization.position.created': 'Position created',
  'organization.position.updated': 'Position changed',
  'organization.position.deactivated': 'Position deactivated',
  'organization.position.reactivated': 'Position reactivated',
  'organization.work_location.created': 'Work location created',
  'organization.work_location.updated': 'Work location changed',
  'organization.work_location.deactivated': 'Work location deactivated',
  'organization.work_location.reactivated': 'Work location reactivated',
  'organization.program_location.linked': 'Program linked to a work location',
  'organization.program_location.ended': 'Program work-location link ended',
  'schedule.busy.disclosed': 'Busy time in another program shown',
  'workforce.person.created': 'Person created',
  'workforce.person.updated': 'Person changed',
  'workforce.person.age_reclassified': 'Person age category changed',
  'workforce.person.employee_id_assigned': 'Employee ID assigned',
  'workforce.person.employee_id_corrected': 'Employee ID corrected (previous ID retired)',
  'workforce.person.deactivated': 'Person deactivated',
  'workforce.person.reactivated': 'Person reactivated',
  'workforce.person.duplicate_confirmed': 'Possible duplicate confirmed as a different person',
  'workforce.person.protected_viewed': 'Protected personal details viewed',
  'workforce.person.protected_updated': 'Protected personal details changed',
  'workforce.contact.created': 'Contact added',
  'workforce.contact.updated': 'Contact changed',
  'workforce.contact.archived': 'Contact archived',
  'workforce.emergency_contact.created': 'Emergency contact added',
  'workforce.emergency_contact.updated': 'Emergency contact changed',
  'workforce.emergency_contact.archived': 'Emergency contact archived',
  'workforce.engagement.created': 'Engagement created',
  'workforce.engagement.concurrent_confirmed': 'Concurrent engagement confirmed',
  'workforce.engagement.corrected': 'Engagement corrected',
  'workforce.engagement.ended': 'Engagement ended',
  'workforce.engagement.cancelled': 'Engagement cancelled',
  'workforce.assignment.created': 'Assignment created',
  'workforce.assignment.duplicate_confirmed': 'Duplicate assignment confirmed',
  'workforce.assignment.corrected': 'Assignment corrected',
  'workforce.assignment.transferred': 'Assignment transferred to another program',
  'workforce.assignment.ended': 'Assignment ended',
  'workforce.account.linked': 'Account linked to person',
  'workforce.account.unlinked': 'Account unlinked from person',
  'workforce.assignment.cancelled': 'Assignment cancelled',
};

export const AUDIT_CATEGORY_LABEL: Readonly<Record<string, string>> = {
  auth: 'Sign-in and sessions',
  access: 'Roles and access',
  identity: 'Accounts',
  organization: 'Organization',
  workforce: 'People',
};

export const AUDIT_OUTCOME: Record<string, { label: string; tone: Tone }> = {
  SUCCESS: { label: 'Success', tone: 'success' },
  DENIED: { label: 'Denied', tone: 'warning' },
  FAILURE: { label: 'Failed', tone: 'danger' },
};

/** Programs, positions, work locations and the legal employer (Phase 2, Batch 2.1). */
export const RECORD_STATUS: Record<string, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  INACTIVE: { label: 'Inactive', tone: 'neutral' },
};

/** Effective periods (program–work-location links), derived by the API from today's date. */
export const EFFECTIVE_PHASE: Record<string, { label: string; tone: Tone }> = {
  UPCOMING: { label: 'Upcoming', tone: 'info' },
  CURRENT: { label: 'Current', tone: 'success' },
  ENDED: { label: 'Ended', tone: 'neutral' },
};

// ---------------------------------------------------------------------------
// Workforce (Phase 2, Batch 2.6)
// ---------------------------------------------------------------------------

/** Person record status. */
export const PERSON_STATUS: Record<string, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  INACTIVE: { label: 'Inactive', tone: 'neutral' },
  MERGED: { label: 'Merged', tone: 'neutral' },
};

/**
 * Age categories (P39). Shown only to holders of `workforce.read_minors`; the API omits the
 * category for everyone else. UNKNOWN is protected exactly like KNOWN_MINOR.
 */
export const AGE_CATEGORY: Record<string, { label: string; description: string }> = {
  KNOWN_ADULT: { label: 'Known adult', description: 'Confirmed to be 18 or older.' },
  KNOWN_MINOR: {
    label: 'Known minor',
    description: 'Under 18. The record is protected and visible only to authorized staff.',
  },
  UNKNOWN: {
    label: 'Unknown',
    description:
      'Age not confirmed. Receives the same safeguarding protection as a known minor until classified.',
  },
};

export const ENGAGEMENT_KIND: Record<string, { label: string; description: string }> = {
  EMPLOYMENT: { label: 'Employment', description: 'Paid employment with the legal employer.' },
  TEMPORARY_PAID: {
    label: 'Temporary paid',
    description: 'Paid temporary work (for example supply cover) with the legal employer.',
  },
  VOLUNTEER: { label: 'Volunteer', description: 'Unpaid volunteering. No legal employer.' },
};

export const EMPLOYMENT_CATEGORY: Record<string, string> = {
  FULL_TIME: 'Full time',
  PART_TIME: 'Part time',
  FIXED_TERM: 'Fixed term',
  CASUAL: 'Casual',
};

export const END_REASON_CATEGORY: Record<string, string> = {
  COMPLETED: 'Completed',
  RESIGNED: 'Resigned',
  ENDED_BY_ORGANIZATION: 'Ended by the organization',
  OTHER: 'Other',
};

export const ASSIGNMENT_KIND: Record<string, { label: string; description: string }> = {
  REGULAR: { label: 'Regular', description: 'An ordinary assignment to a position.' },
  SUPPLY_POOL: {
    label: 'Supply pool',
    description: 'Available for supply or cover work in this program and position.',
  },
};

/** Cancelled records have no phase; they are shown as cancelled. */
export const CANCELLED = { label: 'Cancelled', tone: 'neutral' as Tone };

export const DUPLICATE_RULE: Record<string, string> = {
  legal_name: 'Same legal name',
  work_email: 'Same work email',
  work_phone: 'Same work phone',
};

export const ACCOUNT_MATCH: Record<string, string> = {
  work_email: 'Work email matches',
  personal_email: 'Personal email matches',
};

export const AGE_VERIFICATION_METHOD: Record<string, string> = {
  DOCUMENT_SIGHTED: 'Document sighted',
  DECLARATION: 'Declaration',
  OTHER: 'Other',
};

/** Workforce revision change kinds, for the history timeline. */
export const CHANGE_KIND: Record<string, string> = {
  created: 'Created',
  updated: 'Updated',
  corrected: 'Corrected',
  transferred: 'Transferred to another program',
  ended: 'Ended',
  cancelled: 'Cancelled',
  deactivated: 'Deactivated',
  reactivated: 'Reactivated',
  age_reclassified: 'Age category changed',
  employee_id_assigned: 'Employee ID assigned',
  employee_id_corrected: 'Employee ID corrected',
  archived: 'Archived',
  account_linked: 'Account linked',
  account_unlinked: 'Account unlinked',
  protected_updated: 'Protected details updated',
};

export const REVISION_ENTITY: Record<string, string> = {
  person: 'Person',
  person_protected_details: 'Protected details',
  person_contact_point: 'Contact',
  person_emergency_contact: 'Emergency contact',
  engagement: 'Engagement',
  assignment: 'Assignment',
};
