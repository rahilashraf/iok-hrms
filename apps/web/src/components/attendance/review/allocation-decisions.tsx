'use client';

import {
  ATTENDANCE_ALLOCATION_DECISION_ROUTES,
  ATTENDANCE_DAY_ROUTES,
  type AttendanceAllocationDecision,
  attendanceAllocationDecisionHistorySchema,
  attendanceAllocationDecisionResultSchema,
  type AttendanceDayView,
  attendanceDayViewSchema,
} from '@iok/contracts';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { apiRequest } from '@/lib/api-client';
import { derivationNotices, isCalendarDateParam } from '@/lib/attendance';
import {
  actorLabel,
  type AllocationCandidate,
  allocationBlocker,
  allocationCandidates,
} from '@/lib/attendance-review';
import { formatDateTime, formatTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { formatLongDate } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { DayNav } from '../day-nav';
import { ReasonDialog, ReviewError } from './review-ui';
import { usePersonNames } from './use-person-names';

type Pending =
  | { readonly kind: 'ALLOCATE'; readonly piece: AllocationCandidate }
  | { readonly kind: 'REPLACE'; readonly decision: AttendanceAllocationDecision }
  | { readonly kind: 'REVOKE'; readonly decision: AttendanceAllocationDecision };

/**
 * Allocation decisions (Batch 4.6B, AT85; organization only). An organization administrator
 * assigns unscheduled or ambiguous time of one owner date to one of the Person's assignments,
 * or replaces or revokes a current decision. Every decision names the derivation the reviewer
 * saw (version and Person-day hash from the FULL day view): if the day changed or a
 * recalculation is pending, the API refuses and the page asks to refresh. Nothing is retried.
 * The decision does not change any attendance record; the day is recalculated afterwards.
 */
export function AllocationDecisions({ personId }: { personId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms, csrfToken, userId } = useSession();
  const today = todayInToronto();
  const requested = params.get('date');
  const date = isCalendarDateParam(requested) ? requested : today;
  const canDecide = perms.hasOrg('attendance.manage');

  const day = useApiQuery(
    `${ATTENDANCE_DAY_ROUTES.personDay(personId)}${queryString({ date })}`,
    attendanceDayViewSchema,
  );
  const view =
    day.data && day.data.personId === personId && day.data.date === date && !day.loading
      ? day.data
      : null;
  const history = useApiQuery(
    `${ATTENDANCE_ALLOCATION_DECISION_ROUTES.history(personId)}${queryString({ from: date, to: date })}`,
    attendanceAllocationDecisionHistorySchema,
  );
  const decisions =
    history.data &&
    history.data.personId === personId &&
    history.data.from === date &&
    !history.loading
      ? history.data.items
      : null;

  const assignmentIds = view?.assignments.map((a) => a.assignmentId) ?? [];
  const names = useAssignmentNames(
    [
      ...assignmentIds,
      ...(decisions ?? []).flatMap((d) => (d.assignmentId ? [d.assignmentId] : [])),
    ],
    null,
  );
  const personName = usePersonNames([personId])(personId);
  const assignmentLabel = (id: string | null) => {
    if (id === null) return 'No assignment (revoked)';
    const n = names(id);
    return n ? `${n.positionTitle} · ${n.programName}` : 'Assignment';
  };

  const [pending, setPending] = useState<Pending | null>(null);
  const [target, setTarget] = useState('');
  const [targetError, setTargetError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const operation = useIdempotentOperation();

  const refresh = () => {
    day.reload();
    history.reload();
  };
  const go = (next: string) => {
    setDone(null);
    router.replace(`${pathname}${queryString({ date: next })}`);
  };

  const blocker = view ? allocationBlocker(view) : null;
  const candidates = view ? allocationCandidates(view, date) : [];
  const current = (decisions ?? []).filter((d) => d.current);
  const assignmentOptions = (view?.assignments ?? []).map((a) => ({
    value: a.assignmentId,
    label: assignmentLabel(a.assignmentId),
  }));

  const open = (p: Pending) => {
    setDone(null);
    setTarget('');
    setTargetError(null);
    setPending(p);
  };

  return (
    <div className="space-y-5">
      <Link
        href={`/attendance/people/${personId}${queryString({ date })}`}
        className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
      >
        <ArrowLeft aria-hidden className="size-4" /> Attendance for the day
      </Link>
      <PageHeading
        title="Allocation decisions"
        description={`${personName ?? 'Person'} · which assignment unscheduled or ambiguous time belongs to`}
      />
      <DayNav
        date={date}
        today={today}
        onDate={go}
        onRefresh={refresh}
        refreshing={day.loading || history.loading}
      />

      {done ? (
        <Alert tone="success" title={done}>
          This day is being recalculated. Figures and the list below update once it finishes;
          refresh in a moment.
        </Alert>
      ) : null}

      {day.error && !day.loading ? (
        <ReviewError read error={day.error} onRefresh={refresh} />
      ) : !view ? (
        <Spinner label="Loading the day" />
      ) : (
        <>
          {derivationNotices(view.derivation).map((n) => (
            <Alert key={n.title} tone={n.tone} title={n.title}>
              {n.body}
            </Alert>
          ))}
          <Card>
            <CardHeader
              title={`Time to allocate · ${formatLongDate(date)}`}
              description="Pieces of this day’s sessions that are unscheduled or match more than one duty."
              action={
                <Button variant="secondary" onClick={refresh}>
                  Refresh
                </Button>
              }
            />
            <CardBody className="space-y-3">
              {blocker ? (
                <Alert tone="info">{blocker}</Alert>
              ) : candidates.length === 0 ? (
                <p className="text-sm text-ink-muted">Nothing on this day needs a decision.</p>
              ) : (
                <ul className="divide-y divide-line" aria-label="Time to allocate">
                  {candidates.map((c) => (
                    <li
                      key={c.key}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-ink">
                          {formatTime(c.startAt)}–{formatTime(c.endAt)}
                        </p>
                        <p className="text-sm text-ink-muted">
                          {c.reason === 'AMBIGUOUS' ? 'Matches more than one duty' : 'Unscheduled'}
                        </p>
                      </div>
                      {canDecide ? (
                        <Button onClick={() => open({ kind: 'ALLOCATE', piece: c })}>
                          Allocate…
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        </>
      )}

      <Card>
        <CardHeader
          title="Decisions for this date"
          description="Every decision is kept, including replaced and revoked ones."
        />
        <CardBody>
          {history.error && !history.loading ? (
            <ReviewError read error={history.error} onRefresh={refresh} />
          ) : decisions === null ? (
            <Spinner label="Loading decisions" />
          ) : decisions.length === 0 ? (
            <p className="text-sm text-ink-muted">No decisions recorded for this date.</p>
          ) : (
            <ul className="divide-y divide-line" aria-label="Decisions">
              {decisions.map((d) => (
                <li key={d.id} className="space-y-1 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-medium text-ink">
                      {formatTime(d.startAt)}–{formatTime(d.endAt)} ·{' '}
                      {assignmentLabel(d.assignmentId)}
                    </p>
                    {d.current ? (
                      <StatusBadge tone="success">Current</StatusBadge>
                    ) : (
                      <StatusBadge>Replaced</StatusBadge>
                    )}
                  </div>
                  <p className="text-sm break-words text-ink-muted">
                    {actorLabel(d.decidedById, userId)} · {formatDateTime(d.decidedAt)} · {d.reason}
                  </p>
                  {canDecide && d.current && !blocker && view ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        variant="secondary"
                        onClick={() => open({ kind: 'REPLACE', decision: d })}
                      >
                        Change assignment…
                      </Button>
                      {d.assignmentId !== null ? (
                        <Button
                          variant="secondary"
                          onClick={() => open({ kind: 'REVOKE', decision: d })}
                        >
                          Revoke…
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {current.length > 0 && blocker && canDecide ? (
            <p className="mt-2 text-sm text-ink-muted">{blocker}</p>
          ) : null}
        </CardBody>
      </Card>

      {pending && view ? (
        <ReasonDialog
          open
          title={
            pending.kind === 'ALLOCATE'
              ? 'Allocate time'
              : pending.kind === 'REPLACE'
                ? 'Change the assignment'
                : 'Revoke this decision'
          }
          tone={pending.kind === 'REVOKE' ? 'danger' : 'primary'}
          description={describe(pending)}
          submitLabel={pending.kind === 'REVOKE' ? 'Revoke' : 'Record decision'}
          extraProblem={
            pending.kind === 'REVOKE'
              ? undefined
              : () => {
                  const problem = target ? null : 'Choose an assignment.';
                  setTargetError(problem);
                  return problem !== null;
                }
          }
          onClose={(outcomeUnknown) => {
            setPending(null);
            if (!outcomeUnknown) operation.reset();
          }}
          onRefresh={refresh}
          onSubmit={async (reason, run) => {
            const body = decisionBody(view, personId, date, pending, target, reason);
            if (!body) return false;
            const res = await run(() =>
              apiRequest(ATTENDANCE_ALLOCATION_DECISION_ROUTES.record, {
                method: 'POST',
                csrfToken,
                body,
                idempotencyKey: operation.keyFor(body),
                schema: attendanceAllocationDecisionResultSchema,
              }),
            );
            if (!res) return false;
            operation.reset();
            setDone(
              res.replayed ? 'This decision had already been recorded.' : 'Decision recorded.',
            );
            refresh();
            return true;
          }}
        >
          {pending.kind === 'REVOKE' ? null : (
            <Select
              label="Assignment"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              error={targetError}
              options={[
                { value: '', label: 'Choose…' },
                ...assignmentOptions.filter(
                  (o) => pending.kind !== 'REPLACE' || o.value !== pending.decision.assignmentId,
                ),
              ]}
            />
          )}
        </ReasonDialog>
      ) : null}
    </div>
  );
}

function describe(p: Pending): string {
  const span =
    p.kind === 'ALLOCATE'
      ? `${formatTime(p.piece.startAt)}–${formatTime(p.piece.endAt)}`
      : `${formatTime(p.decision.startAt)}–${formatTime(p.decision.endAt)}`;
  if (p.kind === 'REVOKE') {
    return `The decision for ${span} stops applying; the time is allocated by the usual rules again.`;
  }
  return `All of ${span} is allocated to the assignment you choose, if it is eligible. No attendance record changes.`;
}

function decisionBody(
  view: AttendanceDayView,
  personId: string,
  date: string,
  p: Pending,
  target: string,
  reason: string,
) {
  const { version, personDayHash } = view.derivation;
  if (version === null || personDayHash === null) return null;
  const item =
    p.kind === 'ALLOCATE'
      ? { startAt: p.piece.startAt, endAt: p.piece.endAt, assignmentId: target }
      : {
          startAt: p.decision.startAt,
          endAt: p.decision.endAt,
          assignmentId: p.kind === 'REVOKE' ? null : target,
          supersedesDecisionId: p.decision.id,
        };
  return {
    personId,
    ownerDate: date,
    derivationVersion: version,
    derivationHash: personDayHash,
    items: [item],
    reason,
  };
}
