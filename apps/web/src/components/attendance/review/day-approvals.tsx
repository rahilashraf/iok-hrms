'use client';

import {
  ATTENDANCE_APPROVAL_ROUTES,
  ATTENDANCE_DAY_ROUTES,
  attendanceApprovalListSchema,
  attendanceDayViewSchema,
  type AttendanceApprovalResultItem,
} from '@iok/contracts';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { derivationNotices, EXCEPTION_LABELS, isCalendarDateParam } from '@/lib/attendance';
import { DERIVATION_STATE, itemKey } from '@/lib/attendance-approvals';
import { formatDateTime, todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { DayNav } from '../day-nav';
import { type ApprovalPending, ApprovalDialogs, ResultsSummary } from './approval-actions';
import { ApprovalItem } from './approval-item';
import { ReviewError } from './review-ui';
import { usePersonNames } from './use-person-names';

/**
 * One Person-day's approvals (API-CONTRACTS §9; FRONTEND-AND-UX §2.3 "approval per assignment").
 * The calculation comes from `GET /attendance/people/:id/day` (FULL or CLIPPED for the reader) and
 * the decisions from `GET /attendance/approvals?personId&from&to`, both scoped by the API: an
 * assignment-day the reader does not cover is simply absent. The exceptions shown are those the
 * day view returned; hidden ones are never inferred or counted. Only the current decision record
 * is shown (no decision history API exists): its last action, the decider as "You" or "Another
 * reviewer", the time, the reason and any automatic return to awaiting decision.
 */
export function DayApprovals({ personId }: { personId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms, userId } = useSession();
  const today = todayInToronto();
  const requested = params.get('date');
  const date = isCalendarDateParam(requested) ? requested : today;
  const canApprove = perms.hasUnit('attendance.approve');
  const orgApprover = perms.hasOrg('attendance.approve');
  const canReopen = perms.hasOrg('attendance.reopen');

  const day = useApiQuery(
    `${ATTENDANCE_DAY_ROUTES.personDay(personId)}${queryString({ date })}`,
    attendanceDayViewSchema,
  );
  const list = useApiQuery(
    `${ATTENDANCE_APPROVAL_ROUTES.list}${queryString({ personId, from: date, to: date, limit: 100 })}`,
    attendanceApprovalListSchema,
  );
  const view =
    day.data && day.data.personId === personId && day.data.date === date && !day.loading
      ? day.data
      : null;
  const items =
    list.data && !list.loading
      ? list.data.items.filter((i) => i.personId === personId && i.date === date)
      : null;
  const personName = usePersonNames([personId])(personId) ?? 'Person';
  const names = useAssignmentNames(
    [
      ...(view?.assignments.map((a) => a.assignmentId) ?? []),
      ...(items ?? []).map((i) => i.assignmentId),
    ],
    null,
  );
  const assignment = (id: string) => {
    const n = names(id);
    return n ? `${n.positionTitle} · ${n.programName}` : 'Assignment';
  };

  const [pending, setPending] = useState<ApprovalPending | null>(null);
  const [results, setResults] = useState<
    ReadonlyMap<string, { result: AttendanceApprovalResultItem; hash: string | undefined }>
  >(new Map());
  const [batch, setBatch] = useState<{
    results: readonly AttendanceApprovalResultItem[];
    replayed: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () => {
    day.reload();
    list.reload();
  };
  const go = (next: string) => {
    setResults(new Map());
    setBatch(null);
    setNotice(null);
    router.replace(`${pathname}${queryString({ date: next })}`, { scroll: false });
  };

  const blocking = (view?.exceptions ?? []).filter(
    (e) => e.severity === 'BLOCKS_APPROVAL' && e.status === 'OPEN',
  );
  const notices = view ? derivationNotices(view.derivation) : [];
  const state = view ? DERIVATION_STATE[view.derivation.state] : null;
  const refused =
    !day.loading && (day.error?.code === 'NOT_FOUND' || day.error?.code === 'FORBIDDEN');

  return (
    <div className="space-y-5">
      <Link
        href="/attendance/approvals"
        className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700 hover:underline"
      >
        Back to approvals
      </Link>
      <PageHeading
        title={<span className="break-words">Approvals: {personName}</span>}
        description="Decide this person’s attendance for each assignment on one day. Each decision is checked against the figures shown here."
      />
      <nav aria-label="Related pages" className="flex flex-wrap gap-x-4 text-sm">
        <Link
          href={`/attendance/people/${personId}${queryString({ date })}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          Day detail
        </Link>
        <Link
          href={`/attendance/people/${personId}/events${queryString({ from: date, to: date })}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          Attendance records and corrections
        </Link>
        {perms.hasUnit('attendance.read') ? (
          <Link
            href="/attendance/exceptions"
            className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
          >
            Exceptions
          </Link>
        ) : null}
      </nav>
      <DayNav
        date={date}
        today={today}
        onDate={go}
        onRefresh={refresh}
        refreshing={day.loading || list.loading}
      />

      {notice ? (
        <Alert tone="success" title={notice}>
          <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
            Close
          </Button>
        </Alert>
      ) : null}
      {batch ? <ResultsSummary results={batch.results} replayed={batch.replayed} /> : null}

      {refused ? (
        <Alert tone="info" title="This attendance is not available">
          The person does not exist, or their attendance on this date is not visible with your
          access.
        </Alert>
      ) : day.error && !day.loading ? (
        <ReviewError read error={day.error} onRefresh={refresh} />
      ) : !view ? (
        <Spinner label="Loading attendance" />
      ) : (
        <>
          <Card>
            <CardHeader title="Calculation" />
            <CardBody className="space-y-3">
              <dl className="grid gap-2 text-sm sm:grid-cols-3">
                <div>
                  <dt className="text-ink-muted">State</dt>
                  <dd>
                    {state ? <StatusBadge tone={state.tone}>{state.label}</StatusBadge> : null}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Calculation version</dt>
                  <dd>{view.derivation.version ?? 'None yet'}</dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Calculated</dt>
                  <dd>
                    {view.derivation.derivedAt
                      ? formatDateTime(view.derivation.derivedAt)
                      : 'Not yet'}
                  </dd>
                </div>
              </dl>
              {view.derivation.state === 'FULL' && view.derivation.current ? (
                <p className="text-sm text-ink-muted">
                  Completely calculated, and nothing is waiting to be recalculated.
                </p>
              ) : null}
              {notices.map((n) => (
                <Alert key={n.title} tone={n.tone} title={n.title}>
                  {n.body}
                </Alert>
              ))}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Exceptions that block approval" />
            <CardBody>
              {blocking.length === 0 ? (
                <p className="text-sm text-ink-muted">
                  None shown. Exceptions you cannot see may still block approval; the result of a
                  decision will say so.
                </p>
              ) : (
                <ul className="list-disc space-y-1 pl-5 text-sm" aria-label="Blocking exceptions">
                  {blocking.map((e, n) => (
                    <li key={`${e.type}-${e.startAt ?? n}-${e.occurrenceId ?? ''}`}>
                      {EXCEPTION_LABELS[e.type]}
                      {e.startAt ? ` · ${formatDateTime(e.startAt)}` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        </>
      )}

      {refused ? null : (
        <Card>
          <CardHeader title="Decisions by assignment" />
          <CardBody>
            {list.error && !list.loading ? (
              <ReviewError read error={list.error} onRefresh={refresh} />
            ) : items === null ? (
              <Spinner label="Loading decisions" />
            ) : items.length === 0 ? (
              <p className="text-sm text-ink-muted">
                No assignment-days to decide on this date with your access.
              </p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Decisions">
                {items.map((item) => {
                  const key = itemKey(item);
                  return (
                    <ApprovalItem
                      key={key}
                      item={item}
                      me={userId}
                      title={assignment(item.assignmentId)}
                      result={results.get(key)?.result}
                      resultHash={results.get(key)?.hash}
                      canDecide={canApprove}
                      canReopen={canReopen}
                      orgApprover={orgApprover}
                      showDayLink={false}
                      onDecide={(kind) => setPending({ kind, items: [item] })}
                      onReopen={() => setPending({ kind: 'REOPEN', item })}
                      onOverride={() => setPending({ kind: 'OVERRIDE', item })}
                    />
                  );
                })}
              </ul>
            )}
          </CardBody>
        </Card>
      )}

      <ApprovalDialogs
        pending={pending}
        onClose={() => setPending(null)}
        onRefresh={refresh}
        onResults={(res, replayed, sentHashes) => {
          setResults((prev) => {
            const next = new Map(prev);
            for (const r of res) {
              const k = itemKey(r);
              next.set(k, { result: r, hash: sentHashes.get(k) });
            }
            return next;
          });
          setBatch({ results: res, replayed });
          setNotice(null);
          refresh();
        }}
        onReopened={() => {
          setNotice('Decision reopened. The day is awaiting a new decision.');
          setResults(new Map());
          setBatch(null);
          refresh();
        }}
      />
    </div>
  );
}
