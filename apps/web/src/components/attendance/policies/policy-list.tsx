'use client';

import {
  ATTENDANCE_POLICY_STATUSES,
  ATTENDANCE_ROUTES,
  type AttendancePolicyStatus,
  attendancePolicyListResponseSchema,
} from '@iok/contracts';
import { History, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { CursorPager, useCursorStack } from '@/components/attendance/review/review-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { DATED_STATE, datedState, MODE_LABEL, POLICY_STATUS } from '@/lib/attendance-policies';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PolicyReadError } from './policy-ui';

const LINK =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';
const PRIMARY =
  'inline-flex min-h-11 items-center gap-2 rounded-control bg-brand-600 px-4 text-sm font-medium text-white hover:bg-brand-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

/**
 * Attendance policies (FRONTEND-AND-UX §2.7; API-CONTRACTS §10). Listed for organization-wide
 * attendance readers and policy managers; the API decides (a program reader is refused). The list
 * shows each policy's status and latest revision; creating policies is offered only to holders of
 * organization-wide `attendance.policies.manage` (the API re-checks it, with MFA).
 */
export function PolicyList({ canManage }: { canManage: boolean }) {
  const today = todayInToronto();
  const [draft, setDraft] = useState<'' | AttendancePolicyStatus>('ACTIVE');
  const [status, setStatus] = useState<'' | AttendancePolicyStatus>('ACTIVE');
  const pages = useCursorStack();
  const list = useApiQuery(
    `${ATTENDANCE_ROUTES.policies}${queryString({
      status: status || undefined,
      limit: 50,
      cursor: pages.cursor,
    })}`,
    attendancePolicyListResponseSchema,
  );
  const items = list.loading ? [] : (list.data?.items ?? []);
  const apply = (e: FormEvent) => {
    e.preventDefault();
    setStatus(draft);
    pages.reset();
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Attendance policies"
        description="Each policy states how attendance is recorded and reviewed. Revisions take effect on a date; bindings decide which policy applies to an assignment."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/attendance/policies/effective" className={LINK}>
              <Search aria-hidden className="size-4" />
              Effective policy
            </Link>
            <Link href="/attendance/recalculations" className={LINK}>
              <History aria-hidden className="size-4" />
              Recalculations
            </Link>
            {canManage ? (
              <Link href="/attendance/policies/new" className={PRIMARY}>
                <Plus aria-hidden className="size-4" />
                New policy
              </Link>
            ) : null}
          </div>
        }
      />
      {canManage ? null : (
        <Alert tone="info" title="Read only">
          You can view policies. Changing them needs organization-wide permission to manage
          attendance policies.
        </Alert>
      )}
      <Card>
        <CardHeader title="Filters" />
        <CardBody>
          <form onSubmit={apply} className="flex flex-wrap items-end gap-3" noValidate>
            <Select
              label="Status"
              value={draft}
              onChange={(e) => setDraft(e.target.value as typeof draft)}
              options={[
                { value: '', label: 'All' },
                ...ATTENDANCE_POLICY_STATUSES.map((s) => ({
                  value: s,
                  label: POLICY_STATUS[s].label,
                })),
              ]}
            />
            <Button type="submit">Show policies</Button>
          </form>
        </CardBody>
      </Card>
      {list.error && !list.loading ? (
        <PolicyReadError error={list.error} onRetry={list.reload} />
      ) : list.loading || !list.data ? (
        <Spinner label="Loading policies" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">No policies match these filters.</p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Policies">
                {items.map((p) => {
                  const latest = p.latestRevision;
                  const state = datedState(latest, today);
                  return (
                    <li key={p.id} className="space-y-1 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/attendance/policies/${p.id}`}
                          className="font-medium break-words text-brand-700 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                        >
                          {p.name}
                        </Link>
                        <StatusBadge tone={POLICY_STATUS[p.status].tone}>
                          {POLICY_STATUS[p.status].label}
                        </StatusBadge>
                        <StatusBadge>{MODE_LABEL[latest.mode].label}</StatusBadge>
                      </div>
                      <p className="text-sm text-ink-muted">
                        Latest revision {latest.revision}, from{' '}
                        {formatCalendarDate(latest.effectiveFrom)} (
                        {DATED_STATE[state].label.toLowerCase()})
                        {latest.rulesValid ? '' : ' · stored rules are invalid and never used'}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
            <CursorPager
              hasPrevious={pages.hasPrevious}
              nextCursor={list.data.nextCursor}
              shown={items.length}
              onPrevious={pages.previous}
              onNext={pages.next}
            />
          </CardBody>
        </Card>
      )}
    </div>
  );
}
