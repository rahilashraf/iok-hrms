/**
 * IOK-HRMS permission catalogue and default (system) roles.
 *
 * This file is the single source of truth. The database copy (`permissions`, `roles`,
 * `role_permissions`) is seeded by migrations, and an integration test fails if they
 * differ. Keys are stable identifiers (`<resource>.<action>`): never rename or reuse one;
 * deprecate it and add a new key instead.
 */

/** Where a role grant applies. */
export const SCOPE_TYPES = [
  'ORGANIZATION',
  'SELF',
  'DEPARTMENT',
  'PROGRAM',
  'ASSIGNED_PEOPLE',
] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

/**
 * Scopes offered by invitations (decision Q7; Phase 2 decision P11: scoped grants are never
 * part of an invitation, they are configured after activation) and by the current
 * administration UI.
 */
export const ACTIVE_SCOPE_TYPES = ['ORGANIZATION', 'SELF'] as const satisfies readonly ScopeType[];

/**
 * Scopes a role may be granted at, or defined for, through the access API (Phase 2, Batch
 * 2.8): ACTIVE_SCOPE_TYPES plus PROGRAM (an active program) and ASSIGNED_PEOPLE (the
 * grantee's own linked Person). DEPARTMENT stays inert and is refused (decision P35).
 */
export const GRANTABLE_SCOPE_TYPES = [
  'ORGANIZATION',
  'SELF',
  'PROGRAM',
  'ASSIGNED_PEOPLE',
] as const satisfies readonly ScopeType[];

export type PermissionSensitivity = 'STANDARD' | 'SENSITIVE' | 'RESTRICTED';

/** ACTIVE: enforced by an endpoint today. RESERVED: defined now, enforced by a later module. */
export type PermissionStatus = 'ACTIVE' | 'RESERVED';

export interface PermissionDefinition {
  readonly key: string;
  readonly description: string;
  /** Scopes at which this permission is meaningful; other grant scopes confer nothing. */
  readonly allowedScopes: readonly ScopeType[];
  readonly sensitivity: PermissionSensitivity;
  /** False: only the built-in OWNER role may hold it (never a custom role). */
  readonly delegable: boolean;
  readonly status: PermissionStatus;
  /** Module and phase that uses it, for documentation. */
  readonly module: string;
}

const ORG: readonly ScopeType[] = ['ORGANIZATION'];
const ORG_SELF: readonly ScopeType[] = ['ORGANIZATION', 'SELF'];
const ORG_UNITS: readonly ScopeType[] = ['ORGANIZATION', 'DEPARTMENT', 'PROGRAM'];
const ORG_UNITS_PEOPLE: readonly ScopeType[] = [...ORG_UNITS, 'ASSIGNED_PEOPLE'];
const ANY: readonly ScopeType[] = [...ORG_UNITS_PEOPLE, 'SELF'];

export const PERMISSIONS = [
  // Access control: Phase 1.
  {
    key: 'roles.read',
    description: 'View roles and the permission catalogue',
    allowedScopes: ORG,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Access control (Phase 1, Batch 4)',
  },
  {
    key: 'roles.manage',
    description: 'Create, change, deactivate and reactivate custom roles',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: false,
    status: 'ACTIVE',
    module: 'Access control (Phase 1, Batch 4)',
  },
  {
    key: 'roles.assign',
    description: 'Grant and revoke roles, within the granter’s own permissions',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Access control (Phase 1, Batch 4)',
  },
  {
    key: 'grants.read',
    description: 'View role grants of users (SELF: one’s own)',
    allowedScopes: ORG_SELF,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Access control (Phase 1, Batch 4)',
  },
  {
    key: 'audit.read',
    description: 'View the audit log',
    allowedScopes: ORG,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Audit log viewer (Phase 1, Batch 9)',
  },

  // Users and settings: Phase 1 later batches / Phase 9.
  {
    key: 'users.read',
    description: 'View user accounts (SELF: one’s own)',
    allowedScopes: ORG_SELF,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'User directory (Phase 1, Batch 6)',
  },
  {
    key: 'users.manage',
    description: 'Invite, update, deactivate users and manage their sessions and resets',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Invitations and resets (Batch 5); user administration and sessions (Batch 6)',
  },
  {
    key: 'settings.read',
    description: 'View system settings',
    allowedScopes: ORG,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'RESERVED',
    module: 'System settings (later phase)',
  },
  {
    key: 'settings.manage',
    description: 'Change system settings',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: false,
    status: 'RESERVED',
    module: 'System settings (later phase)',
  },

  // Organization: Phase 2, Batch 2.1.
  {
    key: 'organization.read',
    description: 'View the organization, legal employer, programs, positions and work locations',
    allowedScopes: ORG,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Organization (Phase 2, Batch 2.1)',
  },
  {
    key: 'organization.manage',
    description:
      'Manage programs, positions, work locations and ordinary organization details (never legal identity)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Organization (Phase 2, Batch 2.1)',
  },
  {
    key: 'organization.manage_identity',
    description: 'Change the protected legal names of the organization and the legal employer',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: false,
    status: 'ACTIVE',
    module: 'Organization: protected legal identity (Phase 2, Batch 2.1)',
  },
  {
    key: 'organization.manage_safeguarding',
    description:
      'Downgrade a blocking eligibility requirement and activate eligibility enforcement for scheduling (one-way)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: false,
    status: 'ACTIVE',
    module: 'Scheduling eligibility enforcement (Phase 3, Batch 3.4A; S43)',
  },

  // Workforce: Phase 2.
  {
    key: 'workforce.read',
    description: 'View people, engagements and assignments (SELF: one’s own record)',
    allowedScopes: ANY,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Workforce (Phase 2, Batch 2.3; unit scopes from Batch 2.8)',
  },
  {
    key: 'workforce.manage',
    description: 'Create and change people (organization-wide only)',
    // Narrowed to the organization (decision P32): program managers never edit identities.
    allowedScopes: ORG,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Workforce (Phase 2, Batch 2.3)',
  },
  {
    key: 'workforce.read_protected',
    description:
      'View protected personal details: date of birth, age verification, personal and emergency contacts (SELF: one’s own)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Workforce: tier 2 (Phase 2, Batch 2.3)',
  },
  {
    key: 'workforce.read_minors',
    description: 'View and manage people who are minors or of unknown age',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Workforce: tier 3, age protection (Phase 2, Batch 2.3)',
  },
  {
    key: 'assignments.manage',
    description: 'Create and change assignments and supervisors',
    allowedScopes: ORG_UNITS,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Workforce: assignments (Phase 2, Batch 2.4; PROGRAM scope from 2.8)',
  },

  // Documents and qualifications: Phase 2, Batch 2.10 (P12c, P23, EMPLOYEE SELF read).
  {
    key: 'documents.read',
    description:
      'View non-restricted documents, qualifications, verification history and eligibility (SELF: one’s own, self-visible categories only)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Documents: tier 4 (Phase 2, Batch 2.10)',
  },
  {
    key: 'documents.read_restricted',
    description: 'View documents in restricted categories (organization-wide only)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Documents: tier 5 (Phase 2, Batch 2.10)',
  },
  {
    key: 'documents.manage',
    description: 'Upload documents and new versions, archive documents, record qualifications',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Documents (Phase 2, Batch 2.10)',
  },
  {
    key: 'documents.verify',
    description:
      'Verify, reject or revoke documents and qualifications (never one’s own, one’s own upload or one’s own record)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Documents (Phase 2, Batch 2.10)',
  },

  // Scheduling: Phase 3.
  {
    key: 'schedules.read',
    description: 'View schedules and coverage (SELF: one’s own shifts)',
    allowedScopes: ANY,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Scheduling (Phase 3)',
  },
  {
    key: 'schedules.manage',
    description:
      'Create and edit draft schedules (templates, duties and exceptions) for assignments in scope',
    allowedScopes: ORG_UNITS,
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Scheduling (Phase 3)',
  },
  {
    key: 'schedules.publish',
    description: 'Publish pending schedule changes for a program (never items involving oneself)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Scheduling (Phase 3)',
  },
  {
    // Batch 3.3 (S10, PERMISSIONS-AND-SCOPES §1): must cover BOTH assignments' programs;
    // never the Person themselves or a holder of either assignment.
    key: 'schedules.approve_overlap',
    description:
      'Authorize or revoke overlapping duties of one person on two assignments (never one’s own)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Scheduling (Phase 3)',
  },
  {
    // Batch 3.4B (S15, PERMISSIONS-AND-SCOPES §1): the pay arrangement CATEGORY of coverage
    // only (no rates; payroll is Phase 6).
    key: 'schedules.read_coverage_terms',
    description: 'See the pay arrangement category of supply coverage (no rates)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Scheduling (Phase 3)',
  },

  // Attendance: Phase 4 (Batch 4.1 activates them; PERMISSIONS-AND-SCOPES §2; P4-D31 semantics).
  // Activation is catalogue status only: a permission opens nothing until a route enforces it.
  {
    key: 'attendance.read',
    description: 'View attendance (SELF: one’s own)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE', 'SELF'],
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    key: 'attendance.manage',
    description:
      'Record manual attendance and correct attendance records in scope (never one’s own)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    key: 'attendance.approve',
    description: 'Approve attendance days (never one’s own)',
    allowedScopes: ['ORGANIZATION', 'PROGRAM', 'ASSIGNED_PEOPLE'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    key: 'attendance.manage_pins',
    description: 'Assign attendance numbers, issue and reset kiosk PINs, and unlock them',
    allowedScopes: ['ORGANIZATION', 'PROGRAM'],
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    // P4-D18: organization only; not part of ADMIN by default.
    key: 'attendance.reopen',
    description: 'Reopen approved attendance days and resolved exceptions (with a reason)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    // P4-D2: organization-level policy management only.
    key: 'attendance.policies.manage',
    description: 'Manage attendance policies, their revisions and bindings',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },
  {
    key: 'kiosks.manage',
    description: 'Register, revoke and configure kiosk devices',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'ACTIVE',
    module: 'Attendance (Phase 4)',
  },

  // Volunteers: Phase 5.
  {
    key: 'volunteers.read',
    description: 'View volunteer records, including minors (SELF: one’s own)',
    allowedScopes: ANY,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Volunteers (Phase 5)',
  },
  {
    key: 'volunteers.manage',
    description: 'Record and correct volunteer service',
    allowedScopes: ORG_UNITS_PEOPLE,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Volunteers (Phase 5)',
  },
  {
    key: 'volunteers.approve',
    description: 'Approve volunteer service (never one’s own)',
    allowedScopes: ORG_UNITS_PEOPLE,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Volunteers (Phase 5)',
  },

  // Compensation and payroll: Phase 6.
  {
    key: 'compensation.read',
    description: 'View compensation (SELF: one’s own)',
    allowedScopes: ORG_SELF,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'RESERVED',
    module: 'Compensation (Phase 6)',
  },
  {
    key: 'compensation.propose',
    description: 'Propose compensation changes',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'RESERVED',
    module: 'Compensation (Phase 6)',
  },
  {
    key: 'compensation.approve',
    description: 'Approve compensation proposals (never one’s own)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'RESERVED',
    module: 'Compensation (Phase 6)',
  },
  {
    key: 'payroll.prepare',
    description: 'Prepare payroll runs and exports',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'RESERVED',
    module: 'Payroll (Phase 6)',
  },
  {
    key: 'payroll.approve',
    description: 'Approve payroll runs (never one’s own preparation)',
    allowedScopes: ORG,
    sensitivity: 'RESTRICTED',
    delegable: true,
    status: 'RESERVED',
    module: 'Payroll (Phase 6)',
  },

  // Leave: Phase 8.
  {
    key: 'leave.request',
    description: 'Request leave for oneself',
    allowedScopes: ['SELF'],
    sensitivity: 'STANDARD',
    delegable: true,
    status: 'RESERVED',
    module: 'Leave (Phase 8)',
  },
  {
    key: 'leave.read',
    description: 'View leave (SELF: one’s own)',
    allowedScopes: ANY,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Leave (Phase 8)',
  },
  {
    key: 'leave.approve',
    description: 'Approve leave (never one’s own)',
    allowedScopes: ORG_UNITS_PEOPLE,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Leave (Phase 8)',
  },

  // Reports: Phase 9.
  {
    key: 'reports.read',
    description: 'View reports',
    allowedScopes: ORG_UNITS,
    sensitivity: 'SENSITIVE',
    delegable: true,
    status: 'RESERVED',
    module: 'Reports (Phase 9)',
  },
] as const satisfies readonly PermissionDefinition[];

export type PermissionKey = (typeof PERMISSIONS)[number]['key'];

export const PERMISSION_KEYS: readonly PermissionKey[] = PERMISSIONS.map((p) => p.key);

export const PERMISSION_BY_KEY: ReadonlyMap<string, PermissionDefinition> = new Map(
  PERMISSIONS.map((permission) => [permission.key, permission]),
);

export function isPermissionKey(value: string): value is PermissionKey {
  return PERMISSION_BY_KEY.has(value);
}

/**
 * Permissions that are meaningful only together with others in the **same role** (decision
 * B13-4, approved 2026-11-08). Role definitions must include the required permissions, and a
 * role that does not (for example one created before the rule) confers the dependent permission
 * on nobody: it is never broadened automatically.
 *
 * - `workforce.manage` requires `workforce.read`: a manager of Persons must be a reader of them,
 *   so duplicate detection and change responses never reveal Persons the role cannot read.
 */
export const PERMISSION_DEPENDENCIES: Readonly<
  Partial<Record<PermissionKey, readonly PermissionKey[]>>
> = {
  'workforce.manage': ['workforce.read'],
  // Phase 3 (PERMISSIONS-AND-SCOPES §1): managers must see the people they schedule.
  'schedules.manage': ['schedules.read', 'workforce.read'],
  // Batch 3.2 (PERMISSIONS-AND-SCOPES §1): a publisher reads what they publish.
  'schedules.publish': ['schedules.read'],
  // Batch 3.3 (PERMISSIONS-AND-SCOPES §1): an approver reads what they approve.
  'schedules.approve_overlap': ['schedules.read'],
  // Batch 3.4B: the pay category is read together with the coverage it belongs to.
  'schedules.read_coverage_terms': ['schedules.read'],
  // Batch 3.4A (S43): safeguarding authority extends ordinary organization management.
  'organization.manage_safeguarding': ['organization.read', 'organization.manage'],
  // Phase 4, Batch 4.1 (PERMISSIONS-AND-SCOPES §2): attendance readers read the people involved,
  // and every attendance authority includes reading what it acts on.
  'attendance.read': ['workforce.read'],
  'attendance.manage': ['attendance.read'],
  'attendance.approve': ['attendance.read'],
  'attendance.reopen': ['attendance.approve'],
  'attendance.manage_pins': ['attendance.read'],
  'attendance.policies.manage': ['attendance.read'],
};

/** The permissions in `keys` whose required companions are missing from `keys`. */
export function unmetPermissionDependencies(
  keys: Iterable<string>,
): { permission: PermissionKey; requires: readonly PermissionKey[] }[] {
  const held = new Set(keys);
  const unmet: { permission: PermissionKey; requires: readonly PermissionKey[] }[] = [];
  for (const [permission, requires] of Object.entries(PERMISSION_DEPENDENCIES)) {
    if (!held.has(permission) || !requires) continue;
    const missing = requires.filter((r) => !held.has(r));
    if (missing.length > 0)
      unmet.push({ permission: permission as PermissionKey, requires: missing });
  }
  return unmet;
}

export const SYSTEM_ROLE_KEYS = ['OWNER', 'ADMIN', 'EMPLOYEE', 'PAYROLL_STAFF'] as const;
export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[number];

export interface SystemRoleDefinition {
  readonly key: SystemRoleKey;
  readonly name: string;
  readonly description: string;
  /** Scopes this role may be granted at. */
  readonly grantableScopes: readonly ScopeType[];
  readonly permissions: readonly PermissionKey[];
}

/**
 * Built-in roles. Immutable through the API; changed only by a reviewed migration.
 * Organisations tailor access with custom roles.
 */
export const SYSTEM_ROLES: Readonly<Record<SystemRoleKey, SystemRoleDefinition>> = {
  OWNER: {
    key: 'OWNER',
    name: 'Owner',
    description:
      'Full organisational administration. Security rules still apply: no self-approval, no self-grants, the last active Owner is protected.',
    grantableScopes: ['ORGANIZATION'],
    // Every permission usable organisation-wide. SELF-only permissions (e.g. leave.request)
    // would be inert at ORGANIZATION scope; an Owner who is also an employee holds them
    // through an EMPLOYEE (SELF) grant like everyone else.
    permissions: PERMISSIONS.filter((p) =>
      (p.allowedScopes as readonly ScopeType[]).includes('ORGANIZATION'),
    ).map((p) => p.key),
  },
  ADMIN: {
    key: 'ADMIN',
    name: 'Administrator',
    description:
      'General administration without ownership, role definition, audit-log access, system settings, compensation or payroll.',
    grantableScopes: ['ORGANIZATION'],
    permissions: [
      'roles.read',
      'roles.assign',
      'grants.read',
      'users.read',
      'users.manage',
      'organization.read',
      'organization.manage',
      'settings.read',
      'workforce.read',
      'workforce.manage',
      'assignments.manage',
      // Decision P12c: non-restricted documents only (no verify, restricted, protected, minors).
      'documents.read',
      'documents.manage',
      'schedules.read',
      'schedules.manage',
      'schedules.publish',
      'schedules.approve_overlap',
      'schedules.read_coverage_terms',
      'attendance.read',
      'attendance.manage',
      'attendance.approve',
      // Batch 4.1 (PERMISSIONS-AND-SCOPES §2): not attendance.reopen (P4-D18).
      'attendance.manage_pins',
      'attendance.policies.manage',
      'kiosks.manage',
      'volunteers.read',
      'volunteers.manage',
      'volunteers.approve',
      'leave.read',
      'leave.approve',
      'reports.read',
    ],
  },
  EMPLOYEE: {
    key: 'EMPLOYEE',
    name: 'Employee',
    description: 'Self-service: one’s own account, record, schedule, attendance and leave.',
    grantableScopes: ['SELF'],
    permissions: [
      'grants.read',
      'users.read',
      'workforce.read',
      // Decision P12b: one's own protected details (effective from the Batch 2.5 account link).
      // Admins may still grant this role without holding it: the narrow built-in EMPLOYEE/SELF
      // delegation exception (apps/api/src/access/delegation.ts; DECISIONS.md, P12b).
      'workforce.read_protected',
      // Batch 2.10 (approved 2026-11-07): own documents of self-visible categories, read-only.
      'documents.read',
      'schedules.read',
      'attendance.read',
      'volunteers.read',
      'leave.request',
      'leave.read',
    ],
  },
  PAYROLL_STAFF: {
    key: 'PAYROLL_STAFF',
    name: 'Payroll Staff',
    description:
      'Least privilege for payroll preparation: read profiles and compensation, propose changes, prepare runs. Cannot approve compensation or payroll.',
    grantableScopes: ['ORGANIZATION'],
    permissions: ['workforce.read', 'compensation.read', 'compensation.propose', 'payroll.prepare'],
  },
};
