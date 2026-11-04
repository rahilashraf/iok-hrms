import type { EffectiveAccessResponse } from '@iok/contracts';
import {
  BarChart3,
  CalendarDays,
  Clock,
  HandHeart,
  LayoutDashboard,
  MailPlus,
  UserCog,
  type LucideIcon,
  Palmtree,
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

  anyWithPrefix(prefix: string): boolean {
    return [...this.scopes.keys()].some((k) => k.startsWith(prefix));
  }
}

export interface NavItem {
  readonly key: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** Present only for implemented pages. */
  readonly href?: string;
  /** For modules not built yet: when they arrive. Shown disabled, never as a link. */
  readonly arrives?: string;
  /** `admin`: listed under "Administration". */
  readonly section?: 'admin';
  /** Shown only to people whose permissions cover the module (the API still decides). */
  readonly visible: (perms: PermissionSet) => boolean;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, href: '/', visible: () => true },
  {
    key: 'workforce',
    label: 'Workforce',
    icon: Users,
    arrives: 'Phase 2',
    visible: (p) => p.has('workforce.read'),
  },
  {
    key: 'scheduling',
    label: 'Scheduling',
    icon: CalendarDays,
    arrives: 'Phase 3',
    visible: (p) => p.has('schedules.read'),
  },
  {
    key: 'attendance',
    label: 'Attendance',
    icon: Clock,
    arrives: 'Phase 4',
    visible: (p) => p.has('attendance.read'),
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
export function crumbsFor(pathname: string): readonly Crumb[] {
  if (pathname === '/') return [{ label: 'Dashboard' }];
  if (pathname === '/users') return [{ label: 'Users' }];
  if (pathname.startsWith('/users/')) {
    return [{ label: 'Users', href: '/users' }, { label: 'User details' }];
  }
  if (pathname === '/invitations') return [{ label: 'Invitations' }];
  if (pathname === '/roles') return [{ label: 'Roles & Permissions' }];
  if (pathname === '/audit') return [{ label: 'Audit log' }];
  if (pathname === '/roles/new') {
    return [{ label: 'Roles & Permissions', href: '/roles' }, { label: 'New role' }];
  }
  if (pathname.startsWith('/roles/')) {
    return [{ label: 'Roles & Permissions', href: '/roles' }, { label: 'Role' }];
  }
  return [{ label: 'IOK HRMS' }];
}

/** Whether a nav item is the current section (exact for the dashboard, prefix otherwise). */
export function isActive(href: string, pathname: string): boolean {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}
