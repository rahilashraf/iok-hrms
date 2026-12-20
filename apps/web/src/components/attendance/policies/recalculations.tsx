'use client';

import {
  ATTENDANCE_RECALCULATION_ROUTES,
  ATTENDANCE_ROUTES,
  type AttendanceRecalculation,
  attendanceJobsStatusSchema,
  attendancePolicyListResponseSchema,
  attendanceRecalculationListSchema,
  attendanceRecalculationSchema,
} from '@iok/contracts';
import { RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { CursorPager, useCursorStack } from '@/components/attendance/review/review-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { countLines, recalculationProgress } from '@/lib/attendance-policies';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PolicyReadError } from './policy-ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Policy names for the history (organization-wide readers only, like the history itself). */
function usePolicyNames(): (id: string) => string {
  const list = useApiQuery(
    `${ATTENDANCE_ROUTES.policies}?limit=200`,
    attendancePolicyListResponseSchema,
  );
  return (id) => list.data?.items.find((p) => p.id === id)?.name ?? 'Policy';
}

function Progress({ r }: { r: AttendanceRecalculation }) {
  const p = recalculationProgress(r);
  return <StatusBadge tone={p.tone}>{p.label}</StatusBadge>;
}

/**
 * Committed recalculations, newest first (`GET /attendance/recalculations`, organization-wide
 * attendance readers and policy managers). Counts only: no Person, date or name is listed.
 * `?policyId=` narrows the list to one policy.
 */
export function RecalculationList() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const policyParam = params.get('policyId');
  const policyId = policyParam && UUID.test(policyParam) ? policyParam.toLowerCase() : null;
  const pages = useCursorStack();
  const list = useApiQuery(
    `${ATTENDANCE_RECALCULATION_ROUTES.list}${queryString({
      policyId: policyId ?? undefined,
      limit: 50,
      cursor: pages.cursor,
    })}`,
    attendanceRecalculationListSchema,
  );
  const name = usePolicyNames();
  const items = list.loading ? [] : (list.data?.items ?? []);
  return (
    <div className="space-y-5">
      <PageHeading
        title="Recalculations"
        description="Policy changes applied to past days. Each one created a new policy revision and asked for the affected attendance to be recalculated."
      />
      {policyId ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            Showing one policy: <strong>{name(policyId)}</strong>
          </span>
          <Button
            variant="ghost"
            onClick={() => {
              pages.reset();
              router.replace(pathname);
            }}
          >
            Show all policies
          </Button>
        </div>
      ) : null}
      {list.error && !list.loading ? (
        <PolicyReadError error={list.error} onRetry={list.reload} />
      ) : list.loading || !list.data ? (
        <Spinner label="Loading recalculations" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">No recalculations yet.</p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Recalculations">
                {items.map((r) => (
                  <li key={r.id} className="space-y-1 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/attendance/recalculations/${r.id}`}
                        className="font-medium break-words text-brand-700 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        {name(r.policyId)}: revision {r.revision}
                      </Link>
                      <Progress r={r} />
                    </div>
                    <p className="text-sm text-ink-muted">
                      From {formatCalendarDate(r.effectiveFrom)} · committed{' '}
                      {formatCalendarDate(r.committedOn)} · {r.requestedPersonDays} Person-days
                      requested
                      {r.pendingPersonDays > 0 ? `, ${r.pendingPersonDays} waiting` : ''}
                    </p>
                  </li>
                ))}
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

/**
 * One recalculation: what was committed, the estimates the actor reviewed, and how many of the
 * requested Person-days are still waiting. Progress is read again on request (no polling).
 * Background job totals are shown to policy managers only (an aggregate, no Person data).
 */
export function RecalculationDetail({ id }: { id: string }) {
  const { perms, userId } = useSession();
  const params = useSearchParams();
  const rec = useApiQuery(
    ATTENDANCE_RECALCULATION_ROUTES.get.replace(':id', id),
    attendanceRecalculationSchema,
  );
  const canManage = perms.hasOrg('attendance.policies.manage');
  const jobs = useApiQuery(
    canManage ? '/attendance/jobs/status' : null,
    attendanceJobsStatusSchema,
  );
  const name = usePolicyNames();
  const committedParam = params.get('committed');
  const committed =
    committedParam === 'new' || committedParam === 'replayed' ? committedParam : null;
  const [dismissed, setDismissed] = useState(false);
  const r = rec.data;

  if (rec.error && !rec.loading) {
    return (
      <div className="space-y-5">
        <PageHeading title="Recalculation" />
        <PolicyReadError error={rec.error} onRetry={rec.reload} />
      </div>
    );
  }
  if (!r) return <Spinner label="Loading the recalculation" />;
  const progress = recalculationProgress(r);
  const reload = () => {
    rec.reload();
    if (canManage) jobs.reload();
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title={`Recalculation: ${name(r.policyId)}`}
        description={`Revision ${r.revision}, effective from ${formatCalendarDate(r.effectiveFrom)}.`}
      />
      {committed && !dismissed ? (
        <Alert tone="success" title={committed === 'replayed' ? 'Already committed' : 'Committed'}>
          <p>
            {committed === 'replayed'
              ? 'This recalculation had already been committed; this is the existing result. Nothing was changed twice.'
              : 'The new revision is saved and the affected attendance is being recalculated.'}
          </p>
          <Button variant="secondary" className="mt-2" onClick={() => setDismissed(true)}>
            Close
          </Button>
        </Alert>
      ) : null}
      <Card>
        <CardHeader title="Progress" />
        <CardBody className="space-y-3">
          <div className="flex flex-wrap items-center gap-2" aria-live="polite">
            <StatusBadge tone={progress.tone}>{progress.label}</StatusBadge>
            <span className="text-sm">{progress.detail}</span>
          </div>
          <p className="text-sm text-ink-muted">
            Recalculated attendance is not approved, settled or ready for payroll by itself. Check
            the approvals queue for days that need a decision.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              icon={<RefreshCw aria-hidden className="size-4" />}
              onClick={reload}
              loading={rec.loading}
            >
              Check progress
            </Button>
            <Link
              href="/attendance/approvals"
              className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
            >
              Attendance approvals
            </Link>
          </div>
          {canManage && jobs.data ? (
            <p className="text-sm text-ink-muted">
              Background recalculation across the organization:{' '}
              {jobs.data.derivationBacklog.pending} Person-days waiting
              {jobs.data.derivationBacklog.retrying > 0
                ? `, ${jobs.data.derivationBacklog.retrying} being retried`
                : ''}
              {jobs.data.leadership.schedulerEnabled ? '' : '. Background jobs are switched off.'}
            </p>
          ) : null}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Details" />
        <CardBody>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-ink-muted">Policy</dt>
              <dd className="mt-0.5">
                <Link
                  href={`/attendance/policies/${r.policyId}`}
                  className="font-medium text-brand-700 underline-offset-2 hover:underline"
                >
                  {name(r.policyId)}
                </Link>
              </dd>
            </div>
            <div>
              <dt className="text-ink-muted">Committed</dt>
              <dd className="mt-0.5">
                {formatDateTime(r.createdAt)} by{' '}
                {r.createdById === userId ? 'you' : 'another administrator'}
              </dd>
            </div>
            <div>
              <dt className="text-ink-muted">Person-days requested</dt>
              <dd className="mt-0.5">{r.requestedPersonDays}</dd>
            </div>
            <div>
              <dt className="text-ink-muted">Still waiting</dt>
              <dd className="mt-0.5">{r.pendingPersonDays}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-ink-muted">Reason</dt>
              <dd className="mt-0.5 break-words">{r.reason}</dd>
            </div>
          </dl>
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Estimates reviewed at preview"
          description="What the dry run estimated when the recalculation was committed. The recalculation itself decided the actual results."
        />
        <CardBody>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            {countLines(r.previewed).map((line) => (
              <div key={line.term}>
                <dt className="text-ink-muted">{line.term}</dt>
                <dd className="mt-0.5 font-semibold">{line.value}</dd>
              </div>
            ))}
          </dl>
        </CardBody>
      </Card>
    </div>
  );
}
