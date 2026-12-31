import { CalendarDays, Clock, HandHeart, Palmtree, ShieldCheck, Users, Wallet } from 'lucide-react';
import type { Metadata } from 'next';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, StatusBadge } from '@/components/ui/feedback';
import { formatDateTime } from '@/lib/format';
import { effectiveAccess, mfaStatus, sessionState } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Dashboard' };

/**
 * Modules in operation now (Phases 1-4 are in production) and modules planned for later
 * phases. What a person can open depends on their roles: the navigation shows only those.
 */
const AVAILABLE_MODULES = [
  { icon: Users, name: 'Workforce', text: 'People, programs and assignments', phase: 'Phase 2' },
  {
    icon: CalendarDays,
    name: 'Scheduling',
    text: 'Schedules and supply coverage',
    phase: 'Phase 3',
  },
  {
    icon: Clock,
    name: 'Attendance',
    text: 'Kiosks, timed and presence attendance, review and approvals',
    phase: 'Phase 4 (some features still in development)',
  },
] as const;

const LATER_MODULES = [
  {
    icon: HandHeart,
    name: 'Volunteers',
    text: 'Volunteer service and approvals',
    phase: 'Phase 5',
  },
  { icon: Wallet, name: 'Compensation & Payroll', text: 'Payroll preparation', phase: 'Phase 6' },
  { icon: Palmtree, name: 'Leave', text: 'Leave requests and approvals', phase: 'Phase 8' },
] as const;

type Module = (typeof AVAILABLE_MODULES)[number] | (typeof LATER_MODULES)[number];

function ModuleList({ label, modules }: { label: string; modules: readonly Module[] }) {
  return (
    <ul aria-label={label} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {modules.map(({ icon: Icon, name, text, phase }) => (
        <li
          key={name}
          className="flex items-start gap-3 rounded-control border border-line bg-surface-muted p-3"
        >
          <Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-ink-subtle" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-ink">{name}</p>
            <p className="text-xs text-ink-muted">{text}</p>
            <p className="mt-1 text-xs text-ink-subtle">{phase}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * Dashboard. Shows only real data from the API: the account, its roles and its security
 * status, plus an accurate list of which modules are in operation and which are planned.
 * Operational dashboards are planned for Phase 9.
 */
export default async function DashboardPage() {
  const state = await sessionState();
  if (state.kind !== 'signed-in') return null; // the layout already redirected
  const { session } = state;
  const [access, mfa] = await Promise.all([effectiveAccess(), mfaStatus()]);
  const firstName = session.user.displayName.split(/\s+/)[0] ?? session.user.displayName;
  const roles = access?.roles ?? [];

  return (
    <div className="space-y-8">
      <PageHeading
        title={`Welcome, ${firstName}`}
        description="IOK HRMS brings IOK Foundation's people, schedules, attendance, volunteers and payroll preparation together in one place."
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Your account"
            description="Who you are signed in as and what you can access."
          />
          <CardBody>
            <dl className="divide-y divide-line text-sm">
              <div className="grid gap-1 py-3 first:pt-0 sm:grid-cols-3">
                <dt className="text-ink-muted">Name</dt>
                <dd className="font-medium text-ink sm:col-span-2">{session.user.displayName}</dd>
              </div>
              <div className="grid gap-1 py-3 sm:grid-cols-3">
                <dt className="text-ink-muted">Email</dt>
                <dd className="break-all text-ink sm:col-span-2">{session.user.email}</dd>
              </div>
              <div className="grid gap-1 py-3 last:pb-0 sm:grid-cols-3">
                <dt className="text-ink-muted">Roles</dt>
                <dd className="flex flex-wrap gap-1.5 sm:col-span-2">
                  {roles.length > 0 ? (
                    roles.map((role) => (
                      <StatusBadge key={`${role.roleId}-${role.scopeType}`} tone="info">
                        {role.name}
                        {role.scopeType === 'SELF' ? ' (own records)' : ''}
                      </StatusBadge>
                    ))
                  ) : (
                    <span className="text-ink-muted">No roles assigned yet</span>
                  )}
                </dd>
              </div>
            </dl>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Security"
            action={<ShieldCheck aria-hidden className="size-5 text-brand-600" />}
          />
          <CardBody>
            <dl className="space-y-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-muted">Two-step verification</dt>
                <dd>
                  {mfa === null ? (
                    <StatusBadge>Status unavailable</StatusBadge>
                  ) : mfa.enrolled ? (
                    <StatusBadge tone="success">On</StatusBadge>
                  ) : mfa.required ? (
                    <StatusBadge tone="warning">Required</StatusBadge>
                  ) : (
                    <StatusBadge>Off (optional)</StatusBadge>
                  )}
                </dd>
              </div>
              {mfa?.enrolled ? (
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-ink-muted">Recovery codes left</dt>
                  <dd>
                    <StatusBadge tone={mfa.recoveryCodesRemaining <= 3 ? 'warning' : 'neutral'}>
                      {mfa.recoveryCodesRemaining} of 10
                    </StatusBadge>
                  </dd>
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-muted">Signed in</dt>
                <dd className="text-right text-ink">{formatDateTime(session.session.createdAt)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-muted">Session ends by</dt>
                <dd className="text-right text-ink">
                  {formatDateTime(session.session.absoluteExpiresAt)}
                </dd>
              </div>
            </dl>
            <p className="mt-4 text-xs text-ink-subtle">
              Sessions end after 30 minutes without activity. Security settings will be available
              from your account in a later release.
            </p>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Available now"
          description="These modules are in use. What you can open depends on your roles; the menu shows only what you have access to."
        />
        <CardBody>
          <ModuleList label="Available now" modules={AVAILABLE_MODULES} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Coming in later phases"
          description="These modules are planned and not yet available."
        />
        <CardBody>
          <ModuleList label="Coming in later phases" modules={LATER_MODULES} />
        </CardBody>
      </Card>
    </div>
  );
}
