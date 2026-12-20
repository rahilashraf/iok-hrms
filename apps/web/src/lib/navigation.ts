import type { EffectiveAccessResponse } from '@iok/contracts';
import {
  AlertTriangle,
  BarChart3,
  Award,
  Bell,
  Briefcase,
  CalendarCheck,
  CheckCircle2,
  GitMerge,
  LifeBuoy,
  CalendarClock,
  Building2,
  CalendarDays,
  ClipboardList,
  FilePen,
  FileText,
  FolderCog,
  History,
  Clock,
  HandHeart,
  IdCard,
  Landmark,
  LayoutDashboard,
  Layers,
  ListChecks,
  SlidersHorizontal,
  KeyRound,
  Tablet,
  MailPlus,
  MapPin,
  UserCog,
  UsersRound,
  type LucideIcon,
  Palmtree,
  Repeat,
  Send,
  Table2,
  Timer,
  ScrollText,
  Settings,
  ShieldCheck,
  Users,
  Wallet,
} from 'lucide-react';

/** The caller's effective permissions (key → scopes), from `GET /access/me`. */
export class PermissionSet {
  private readonly scopes: ReadonlyMap<string, readonly string[]>;

  constructor(access: EffectiveAccessResponse | null) {
    this.scopes = new Map((access?.permissions ?? []).map((p) => [p.key, p.scopes]));
  }

  has(key: string): boolean {
    return this.scopes.has(key);
  }

  /** Held organisation-wide (not only for one's own data). */
  hasOrg(key: string): boolean {
    return this.scopes.get(key)?.includes('ORGANIZATION') ?? false;
  }

  /**
   * Held at a scope that reaches other people's records (Batch 2.8): organisation-wide, a
   * program, or the people one supervises. SELF never counts (it reaches only `/me/*`).
   */
  hasUnit(key: string): boolean {
    return (this.scopes.get(key) ?? []).some(
      (s) => s === 'ORGANIZATION' || s === 'PROGRAM' || s === 'ASSIGNED_PEOPLE',
    );
  }

  /** Held at a program or supervisor scope (whether or not also organisation-wide). */
  hasScoped(key: string): boolean {
    return (this.scopes.get(key) ?? []).some((s) => s === 'PROGRAM' || s === 'ASSIGNED_PEOPLE');
  }

  /** Held at a program scope (whether or not also organisation-wide). */
  hasProgram(key: string): boolean {
    return (this.scopes.get(key) ?? []).includes('PROGRAM');
  }

  /** Held only at unit scopes (PROGRAM or ASSIGNED_PEOPLE), not organisation-wide. */
  hasUnitOnly(key: string): boolean {
    return this.hasUnit(key) && !this.hasOrg(key);
  }

  anyWithPrefix(prefix: string): boolean {
    return [...this.scopes.keys()].some((k) => k.startsWith(prefix));
  }
}

/**
 * Program timesheets (`GET /attendance/timesheets`) are for organization-wide or program
 * attendance readers; supervision alone never lists a program. Usability only: the API decides.
 */
export function programTimesheetsVisible(p: PermissionSet): boolean {
  return p.hasOrg('attendance.read') || p.hasProgram('attendance.read');
}

export interface NavItem {
  readonly key: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** Present only for implemented pages. */
  readonly href?: string;
  /** For modules not built yet: when they arrive. Shown disabled, never as a link. */
  readonly arrives?: string;
  /** `admin`: listed under "Administration"; `workforce`: under "Workforce". */
  readonly section?: 'admin' | 'workforce' | 'scheduling' | 'attendance';
  /** Active only on exactly `href` (an overview whose sub-pages have their own items). */
  readonly exact?: boolean;
  /** With `exact`: further path prefixes that also make the item current (its detail pages). */
  readonly alsoActive?: readonly string[];
  /** Shown only to people whose permissions cover the module (the API still decides). */
  readonly visible: (perms: PermissionSet) => boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, href: '/', visible: () => true },
  // Workforce (Phase 2, Batch 2.6). The directory and assignment list need workforce.read at
  // a non-SELF scope; only ORGANIZATION is evaluable until Batch 2.8 (PROGRAM and
  // ASSIGNED_PEOPLE are not simulated here). My record reads the caller's own linked Person
  // through /me/* and is offered to anyone holding workforce.read (it explains when no Person
  // is linked). The API decides every request.
  {
    key: 'workforce-directory',
    label: 'Directory',
    icon: Users,
    href: '/workforce',
    section: 'workforce',
    exact: true,
    visible: (p) => p.hasOrg('workforce.read'),
  },
  {
    key: 'workforce-assignments',
    label: 'Engagements & Assignments',
    icon: ClipboardList,
    href: '/workforce/assignments',
    section: 'workforce',
    visible: (p) => p.hasOrg('workforce.read'),
  },
  // Batch 2.9: the people a program manager or supervisor may see (SQL-filtered by the API
  // for the caller's grants). Only for holders of a program or supervisor grant: an
  // organisation-wide reader (e.g. Payroll Staff) uses the directory instead.
  {
    key: 'my-team',
    label: 'My Team',
    icon: UsersRound,
    href: '/team',
    section: 'workforce',
    visible: (p) => p.hasScoped('workforce.read'),
  },
  {
    key: 'my-record',
    label: 'My Record',
    icon: IdCard,
    href: '/my-record',
    section: 'workforce',
    visible: (p) => p.has('workforce.read'),
  },
  // Batch 3.7 (P37-1): the employee's own published schedule (/me/schedule, SELF included) and
  // in-app notifications. Visibility is usability only; the API decides.
  {
    key: 'my-schedule',
    label: 'My Schedule',
    icon: CalendarCheck,
    href: '/my-schedule',
    section: 'workforce',
    visible: (p) => p.has('schedules.read'),
  },
  {
    key: 'my-attendance',
    label: 'My Attendance',
    icon: Timer,
    href: '/my-attendance',
    section: 'workforce',
    visible: (p) => p.has('attendance.read'),
  },
  {
    key: 'notifications',
    label: 'Notifications',
    icon: Bell,
    href: '/notifications',
    section: 'workforce',
    // Schedule notifications; the header bell is shown to any account with a linked Person.
    visible: (p) => p.has('schedules.read'),
  },
  // Batch 2.11: documents. My Documents reads /me/documents (own records in self-visible
  // categories); the expiring report lists what the caller's document access covers.
  {
    key: 'my-documents',
    label: 'My Documents',
    icon: FileText,
    href: '/my-documents',
    section: 'workforce',
    visible: (p) => p.has('documents.read'),
  },
  {
    key: 'expiring-documents',
    label: 'Expiring Documents',
    icon: CalendarClock,
    href: '/documents/expiring',
    section: 'workforce',
    visible: (p) => p.hasUnit('documents.read'),
  },
  // Phase 3, Batch 3.6 (ARCHITECTURE §11.1, P36-1): administrative scheduling. SELF-only
  // schedule readers see none of these (their own schedule is My schedule, Batch 3.7).
  {
    key: 'schedule-calendar',
    label: 'Calendar',
    icon: CalendarDays,
    href: '/scheduling/calendar',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.read'),
  },
  {
    key: 'schedule-templates',
    label: 'Schedule Templates',
    icon: Repeat,
    href: '/scheduling/templates',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.manage'),
  },
  {
    key: 'schedule-timetables',
    label: 'Timetables',
    icon: Table2,
    href: '/scheduling/timetables',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.read'),
  },
  {
    key: 'schedule-coverage',
    label: 'Coverage Board',
    icon: LifeBuoy,
    href: '/scheduling/coverage',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.read'),
  },
  {
    key: 'schedule-overlaps',
    label: 'Overlaps',
    icon: GitMerge,
    href: '/scheduling/overlaps',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.read'),
  },
  {
    key: 'schedule-publication',
    label: 'Publication Centre',
    icon: Send,
    href: '/scheduling/publication',
    section: 'scheduling',
    visible: (p) => p.hasUnit('schedules.publish'),
  },
  // Phase 4.8 F1: attendance. My Attendance reads the caller's own day (SELF included); the
  // Attendance area is for readers of other people's attendance (ORGANIZATION, PROGRAM or
  // supervisor scope). The API decides every request and what each reader sees (FULL/CLIPPED).
  {
    key: 'attendance',
    label: 'Attendance',
    icon: Clock,
    href: '/attendance',
    section: 'attendance',
    exact: true,
    alsoActive: ['/attendance/people/'],
    visible: (p) => p.hasUnit('attendance.read'),
  },
  // Phase 4.8 F6-MVP: the daily list (any non-SELF reader; the API decides who is listed and
  // how much) and program timesheets (organization-wide or program readers only: supervision
  // alone never lists a program). Usability only: the API authorizes every request.
  {
    key: 'attendance-daily',
    label: 'Daily attendance',
    icon: ListChecks,
    href: '/attendance/daily',
    section: 'attendance',
    visible: (p) => p.hasUnit('attendance.read'),
  },
  {
    key: 'attendance-timesheets',
    label: 'Timesheets',
    icon: Table2,
    href: '/attendance/timesheets',
    section: 'attendance',
    visible: (p) => programTimesheetsVisible(p),
  },
  // Phase 4.8 F2: review queues. Exceptions are listed for any non-SELF attendance reader (the
  // API decides which and how much each reader sees); correction requests are for reviewers
  // holding attendance.manage. Usability only: the API authorizes every request.
  {
    key: 'attendance-exceptions',
    label: 'Exceptions',
    icon: AlertTriangle,
    href: '/attendance/exceptions',
    section: 'attendance',
    visible: (p) => p.hasUnit('attendance.read'),
  },
  {
    key: 'attendance-corrections',
    label: 'Correction requests',
    icon: FilePen,
    href: '/attendance/correction-requests',
    section: 'attendance',
    visible: (p) => p.hasUnit('attendance.manage'),
  },
  // Phase 4.8 F3: approvals. Listed for any non-SELF attendance reader (the list shows decision
  // and settlement state); decisions need attendance.approve. Usability only: the API decides.
  {
    key: 'attendance-approvals',
    label: 'Approvals',
    icon: CheckCircle2,
    href: '/attendance/approvals',
    section: 'attendance',
    visible: (p) => p.hasUnit('attendance.read'),
  },
  // Phase 4.8 F4: policy administration. Policies and recalculations are readable by
  // organization-wide attendance readers and policy managers (the API decides; changes need
  // organization-wide attendance.policies.manage with MFA). Usability only.
  {
    key: 'attendance-policies',
    label: 'Policies',
    icon: SlidersHorizontal,
    href: '/attendance/policies',
    section: 'attendance',
    visible: (p) => p.hasOrg('attendance.read') || p.hasOrg('attendance.policies.manage'),
  },
  {
    key: 'attendance-recalculations',
    label: 'Recalculations',
    icon: History,
    href: '/attendance/recalculations',
    section: 'attendance',
    visible: (p) => p.hasOrg('attendance.read') || p.hasOrg('attendance.policies.manage'),
  },
  // Phase 4.8 F5: kiosk devices (organization-wide kiosks.manage with MFA) and kiosk PINs
  // (attendance.manage_pins; the API decides each Person). Usability only.
  {
    key: 'attendance-kiosks',
    label: 'Kiosks',
    icon: Tablet,
    href: '/attendance/kiosks',
    section: 'attendance',
    visible: (p) => p.hasOrg('kiosks.manage'),
  },
  {
    key: 'attendance-pins',
    label: 'Kiosk PINs',
    icon: KeyRound,
    href: '/attendance/pins',
    section: 'attendance',
    visible: (p) => p.hasUnit('attendance.manage_pins'),
  },
  {
    key: 'volunteers',
    label: 'Volunteers',
    icon: HandHeart,
    arrives: 'Phase 5',
    visible: (p) => p.has('volunteers.read'),
  },
  {
    key: 'payroll',
    label: 'Compensation & Payroll',
    icon: Wallet,
    arrives: 'Phase 6',
    visible: (p) => p.anyWithPrefix('compensation.') || p.anyWithPrefix('payroll.'),
  },
  {
    key: 'leave',
    label: 'Leave',
    icon: Palmtree,
    arrives: 'Phase 8',
    visible: (p) => p.has('leave.read') || p.has('leave.request'),
  },
  {
    key: 'reports',
    label: 'Reports',
    icon: BarChart3,
    arrives: 'Phase 9',
    visible: (p) => p.has('reports.read'),
  },
  // Organization (Phase 2, Batch 2.1/2.2): organisation-wide `organization.read`.
  {
    key: 'organization',
    label: 'Organization',
    icon: Building2,
    href: '/organization',
    section: 'admin',
    exact: true,
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'programs',
    label: 'Programs',
    icon: Layers,
    href: '/organization/programs',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'positions',
    label: 'Positions',
    icon: Briefcase,
    href: '/organization/positions',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'work-locations',
    label: 'Work Locations',
    icon: MapPin,
    href: '/organization/work-locations',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'legal-employer',
    label: 'Legal Employer',
    icon: Landmark,
    href: '/organization/legal-employer',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  // Batch 2.11: document and qualification configuration (organisation-wide).
  {
    key: 'document-categories',
    label: 'Document Categories',
    icon: FolderCog,
    href: '/organization/document-categories',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'qualification-types',
    label: 'Qualification Types',
    icon: Award,
    href: '/organization/qualification-types',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'eligibility-requirements',
    label: 'Eligibility Requirements',
    icon: ListChecks,
    href: '/organization/eligibility-requirements',
    section: 'admin',
    visible: (p) => p.hasOrg('organization.read'),
  },
  {
    key: 'users',
    label: 'Users',
    icon: UserCog,
    href: '/users',
    section: 'admin',
    // Organisation-wide only: SELF-scoped users.read (Employees) reads one's own account.
    visible: (p) => p.hasOrg('users.read'),
  },
  {
    key: 'invitations',
    label: 'Invitations',
    icon: MailPlus,
    href: '/invitations',
    section: 'admin',
    visible: (p) => p.hasOrg('users.manage'),
  },
  {
    key: 'roles',
    label: 'Roles & Permissions',
    icon: ShieldCheck,
    href: '/roles',
    section: 'admin',
    visible: (p) => p.hasOrg('roles.read'),
  },
  {
    key: 'audit',
    label: 'Audit Log',
    icon: ScrollText,
    href: '/audit',
    section: 'admin',
    // Its own permission (decision Q3): Owners hold it, Admins do not.
    visible: (p) => p.hasOrg('audit.read'),
  },
  {
    key: 'settings',
    label: 'Settings',
    icon: Settings,
    arrives: 'a later phase',
    visible: (p) => p.has('settings.read'),
  },
];

export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** Breadcrumb trail for the header (the last item is the current page). */
export function crumbsFor(pathname: string, perms?: PermissionSet): readonly Crumb[] {
  // Batch 2.9: program and supervisor-scoped readers reach profiles from My Team, not the
  // organisation-wide directory they cannot open.
  if (pathname.startsWith('/workforce/people/') && perms && !perms.hasOrg('workforce.read')) {
    return [{ label: 'My team', href: '/team' }, { label: 'Person' }];
  }
  if (pathname === '/') return [{ label: 'Dashboard' }];
  if (pathname.startsWith('/scheduling/')) {
    const page: Record<string, string> = {
      '/scheduling/calendar': 'Calendar',
      '/scheduling/templates': 'Schedule templates',
      '/scheduling/timetables': 'Timetables',
      '/scheduling/publication': 'Publication Centre',
      '/scheduling/coverage': 'Coverage Board',
      '/scheduling/overlaps': 'Overlaps',
    };
    return [{ label: 'Scheduling' }, { label: page[pathname] ?? 'Scheduling' }];
  }
  if (pathname === '/attendance') return [{ label: 'Attendance' }];
  if (pathname === '/attendance/daily') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Daily attendance' }];
  }
  if (pathname === '/attendance/timesheets') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Timesheets' }];
  }
  if (/^\/attendance\/people\/[^/]+\/timesheet$/.test(pathname)) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Daily attendance', href: '/attendance/daily' },
      { label: 'Timesheet' },
    ];
  }
  if (pathname === '/attendance/exceptions')
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Exceptions' }];
  if (pathname.startsWith('/attendance/exceptions/')) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Exceptions', href: '/attendance/exceptions' },
      { label: 'Exception' },
    ];
  }
  if (pathname === '/attendance/correction-requests') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Correction requests' }];
  }
  if (/^\/attendance\/people\/[^/]+\/events$/.test(pathname)) {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Attendance records' }];
  }
  if (pathname === '/attendance/approvals') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Approvals' }];
  }
  if (/^\/attendance\/people\/[^/]+\/approvals$/.test(pathname)) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Approvals', href: '/attendance/approvals' },
      { label: 'Day approvals' },
    ];
  }
  if (pathname === '/attendance/policies') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Policies' }];
  }
  if (pathname.startsWith('/attendance/policies/')) {
    const policies = { label: 'Policies', href: '/attendance/policies' };
    const last = pathname.endsWith('/revise')
      ? 'New revision'
      : pathname.endsWith('/recalculate')
        ? 'Recalculate'
        : pathname === '/attendance/policies/new'
          ? 'New policy'
          : pathname === '/attendance/policies/effective'
            ? 'Effective policy'
            : 'Policy';
    return [{ label: 'Attendance', href: '/attendance' }, policies, { label: last }];
  }
  if (pathname === '/attendance/recalculations') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Recalculations' }];
  }
  if (pathname.startsWith('/attendance/recalculations/')) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Recalculations', href: '/attendance/recalculations' },
      { label: 'Recalculation' },
    ];
  }
  if (pathname === '/attendance/kiosks') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Kiosks' }];
  }
  if (pathname.startsWith('/attendance/kiosks/')) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Kiosks', href: '/attendance/kiosks' },
      { label: pathname === '/attendance/kiosks/networks' ? 'Location networks' : 'Device' },
    ];
  }
  if (pathname === '/attendance/pins') {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Kiosk PINs' }];
  }
  if (pathname.startsWith('/attendance/pins/')) {
    return [
      { label: 'Attendance', href: '/attendance' },
      { label: 'Kiosk PINs', href: '/attendance/pins' },
      { label: 'Person' },
    ];
  }
  if (/^\/attendance\/people\/[^/]+\/allocations$/.test(pathname)) {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Allocation decisions' }];
  }
  if (pathname.startsWith('/attendance/people/')) {
    return [{ label: 'Attendance', href: '/attendance' }, { label: 'Person day' }];
  }
  if (pathname === '/my-attendance') return [{ label: 'My attendance' }];
  if (pathname === '/my-attendance/timesheet') {
    return [{ label: 'My attendance', href: '/my-attendance' }, { label: 'My timesheet' }];
  }
  if (pathname === '/my-attendance/pin') {
    return [{ label: 'My attendance', href: '/my-attendance' }, { label: 'Kiosk PIN' }];
  }
  if (pathname === '/workforce') return [{ label: 'Workforce directory' }];
  if (pathname === '/workforce/new') {
    return [{ label: 'Workforce directory', href: '/workforce' }, { label: 'Add person' }];
  }
  if (pathname.startsWith('/workforce/people/')) {
    return [{ label: 'Workforce directory', href: '/workforce' }, { label: 'Person' }];
  }
  if (pathname === '/workforce/assignments') return [{ label: 'Engagements & assignments' }];
  if (pathname === '/my-record') return [{ label: 'My record' }];
  if (pathname === '/my-documents') return [{ label: 'My documents' }];
  if (pathname === '/my-schedule') return [{ label: 'My schedule' }];
  if (pathname === '/notifications') return [{ label: 'Notifications' }];
  if (pathname === '/documents/expiring') return [{ label: 'Expiring documents' }];
  if (pathname === '/organization/document-categories') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Document categories' }];
  }
  if (pathname === '/organization/qualification-types') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Qualification types' }];
  }
  if (pathname === '/organization/eligibility-requirements') {
    return [
      { label: 'Organization', href: '/organization' },
      { label: 'Eligibility requirements' },
    ];
  }
  if (pathname === '/team') return [{ label: 'My team' }];
  if (pathname === '/users') return [{ label: 'Users' }];
  if (pathname.startsWith('/users/')) {
    return [{ label: 'Users', href: '/users' }, { label: 'User details' }];
  }
  if (pathname === '/invitations') return [{ label: 'Invitations' }];
  if (pathname === '/roles') return [{ label: 'Roles & Permissions' }];
  if (pathname === '/audit') return [{ label: 'Audit log' }];
  if (pathname === '/organization') return [{ label: 'Organization' }];
  if (pathname === '/organization/programs') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Programs' }];
  }
  if (pathname.startsWith('/organization/programs/')) {
    return [
      { label: 'Organization', href: '/organization' },
      { label: 'Programs', href: '/organization/programs' },
      { label: 'Program' },
    ];
  }
  if (pathname === '/organization/positions') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Positions' }];
  }
  if (pathname === '/organization/work-locations') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Work locations' }];
  }
  if (pathname === '/organization/legal-employer') {
    return [{ label: 'Organization', href: '/organization' }, { label: 'Legal employer' }];
  }
  if (pathname === '/roles/new') {
    return [{ label: 'Roles & Permissions', href: '/roles' }, { label: 'New role' }];
  }
  if (pathname.startsWith('/roles/')) {
    return [{ label: 'Roles & Permissions', href: '/roles' }, { label: 'Role' }];
  }
  return [{ label: 'IOK HRMS' }];
}

/**
 * Whether a nav item is the current section: exact for the dashboard and for items marked
 * `exact` (an overview whose sub-pages have their own items), by prefix otherwise.
 */
export function isActive(href: string, pathname: string, exact = false): boolean {
  if (href === '/' || exact) return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}
