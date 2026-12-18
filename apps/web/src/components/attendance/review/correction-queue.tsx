'use client';

import {
  ATTENDANCE_CORRECTION_ROUTES,
  ATTENDANCE_CORRECTION_STATUSES,
  attendanceCorrectionAcceptResponseSchema,
  attendanceCorrectionListSchema,
  attendanceCorrectionRequestSchema,
  type AttendanceCorrectionRequest,
} from '@iok/contracts';
import Link from 'next/link';
import { type FormEvent, useMemo, useState } from 'react';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { apiRequest } from '@/lib/api-client';
import {
  acceptability,
  actorLabel,
  CORRECTION_KIND,
  CORRECTION_STATUS,
  proposalSummary,
} from '@/lib/attendance-review';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { CursorPager, ReasonDialog, ReviewError, useCursorStack } from './review-ui';
import { usePersonNames } from './use-person-names';

interface Filters {
  readonly status: (typeof ATTENDANCE_CORRECTION_STATUSES)[number];
  readonly programId: string;
  readonly from: string;
  readonly to: string;
}

type Decision = {
  readonly kind: 'ACCEPT' | 'REJECT';
  readonly request: AttendanceCorrectionRequest;
};

/**
 * Correction-request review (API-CONTRACTS §7, Batch 4.6-min B). Reviewers with
 * `attendance.manage` see the requests the API returns for their scope and accept or reject them
 * with a reason. Wrong-assignment and "something else" requests, and a missing break start, are
 * reject-only (the contract never accepts them); the reason is shown instead of an Accept button.
 * The API refuses the reviewer's own requests (`SELF_APPROVAL`) and a stale version.
 */
export function CorrectionQueue() {
  const { csrfToken, userId } = useSession();
  const { programs, loading: programsLoading } = useProgramOptions();
  const initial: Filters = { status: 'SUBMITTED', programId: '', from: '', to: '' };
  const [draft, setDraft] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>(initial);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const pages = useCursorStack();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const acceptOp = useIdempotentOperation();

  const list = useApiQuery(
    `${ATTENDANCE_CORRECTION_ROUTES.list}${queryString({
      status: applied.status,
      programId: applied.programId || undefined,
      from: applied.from || undefined,
      to: applied.to || undefined,
      cursor: pages.cursor,
    })}`,
    attendanceCorrectionListSchema,
  );
  const items = useMemo(
    () => (list.loading ? [] : (list.data?.items ?? [])),
    [list.data, list.loading],
  );
  const names = usePersonNames(items.map((i) => i.personId));

  const apply = (e: FormEvent) => {
    e.preventDefault();
    if (draft.from && draft.to && draft.from > draft.to) {
      setRangeError('The start date must not be after the end date.');
      return;
    }
    setRangeError(null);
    setApplied(draft);
    pages.reset();
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Correction requests"
        description="Requests from staff and volunteers to fix their attendance records. Each decision needs a reason, which the requester can see."
      />
      <Card>
        <CardHeader title="Filters" />
        <CardBody>
          <form onSubmit={apply} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" noValidate>
            <Select
              label="Status"
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value as Filters['status'] })}
              options={ATTENDANCE_CORRECTION_STATUSES.map((s) => ({
                value: s,
                label: CORRECTION_STATUS[s].label,
              }))}
            />
            <Select
              label="Program"
              value={draft.programId}
              disabled={programsLoading}
              onChange={(e) => setDraft({ ...draft, programId: e.target.value })}
              options={[
                { value: '', label: 'All programs you review' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <Field
              label="From (optional)"
              type="date"
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            />
            <Field
              label="To (optional)"
              type="date"
              value={draft.to}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
              error={rangeError ?? undefined}
            />
            <div className="sm:col-span-2 lg:col-span-4">
              <Button type="submit">Show requests</Button>
            </div>
          </form>
        </CardBody>
      </Card>

      {done ? (
        <Alert tone="success" title={done}>
          The decision and its reason are recorded. Attendance for the day is recalculated shortly.
        </Alert>
      ) : null}

      {list.error && !list.loading ? (
        <ReviewError read error={list.error} onRefresh={list.reload} />
      ) : list.loading || !list.data ? (
        <Spinner label="Loading correction requests" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">No requests match these filters.</p>
            ) : (
              <ul className="divide-y divide-line" aria-label="Correction requests">
                {items.map((r) => (
                  <RequestRow
                    key={r.id}
                    request={r}
                    name={names(r.personId)}
                    me={userId}
                    onDecide={(kind) => {
                      setDone(null);
                      setDecision({ kind, request: r });
                    }}
                  />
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

      <ReasonDialog
        open={decision !== null}
        title={decision?.kind === 'ACCEPT' ? 'Accept this request' : 'Reject this request'}
        tone={decision?.kind === 'REJECT' ? 'danger' : 'primary'}
        description={
          decision ? (
            <>
              {CORRECTION_KIND[decision.request.kind]}: {proposalSummary(decision.request)}.{' '}
              {decision.kind === 'ACCEPT'
                ? 'Accepting records the change as new evidence; the original record is kept.'
                : 'Rejecting changes no attendance record.'}
            </>
          ) : undefined
        }
        reasonHint="At least 5 characters. The requester can see this reason. Do not include unnecessary personal information."
        submitLabel={decision?.kind === 'ACCEPT' ? 'Accept' : 'Reject'}
        onClose={() => setDecision(null)}
        onRefresh={list.reload}
        onSubmit={async (reason, run) => {
          if (!decision) return false;
          const { request, kind } = decision;
          const body = { version: request.version, reason };
          const res =
            kind === 'ACCEPT'
              ? await run(() =>
                  apiRequest(ATTENDANCE_CORRECTION_ROUTES.accept(request.id), {
                    method: 'POST',
                    csrfToken,
                    body,
                    idempotencyKey: acceptOp.keyFor({ id: request.id, ...body }),
                    schema: attendanceCorrectionAcceptResponseSchema,
                  }),
                )
              : await run(() =>
                  apiRequest(ATTENDANCE_CORRECTION_ROUTES.reject(request.id), {
                    method: 'POST',
                    csrfToken,
                    body,
                    schema: attendanceCorrectionRequestSchema,
                  }),
                );
          if (!res) return false;
          if (kind === 'ACCEPT') acceptOp.reset();
          setDone(
            kind === 'ACCEPT'
              ? res.replayed
                ? 'This request had already been accepted.'
                : 'Request accepted.'
              : 'Request rejected.',
          );
          list.reload();
          return true;
        }}
      />
    </div>
  );
}

function RequestRow({
  request,
  name,
  me,
  onDecide,
}: {
  request: AttendanceCorrectionRequest;
  name: string | null;
  me: string;
  onDecide: (kind: 'ACCEPT' | 'REJECT') => void;
}) {
  const status = CORRECTION_STATUS[request.status];
  const accept = acceptability(request);
  const decidedBy = actorLabel(request.decidedByUserId, me);
  const pending = request.status === 'SUBMITTED';
  const headingId = `request-${request.id}`;
  return (
    <li className="space-y-2 py-4" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={headingId} className="font-medium text-ink [overflow-wrap:anywhere]">
          {CORRECTION_KIND[request.kind]} · {name ?? 'Person'} ·{' '}
          {formatCalendarDate(request.localDate)}
        </h2>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
      </div>
      <p className="text-sm text-ink">{proposalSummary(request)}</p>
      <p className="text-sm break-words text-ink-muted">
        <span className="font-medium text-ink">Their reason:</span> {request.reason}
      </p>
      <p className="text-xs text-ink-muted">Submitted {formatDateTime(request.submittedAt)}</p>
      {request.decidedAt ? (
        <p className="text-sm break-words text-ink-muted">
          {status.label} {formatDateTime(request.decidedAt)}
          {decidedBy ? ` by ${decidedBy === 'You' ? 'you' : 'another reviewer'}` : ''}
          {request.decisionReason ? `: ${request.decisionReason}` : ''}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {pending && accept.acceptable ? (
          <Button onClick={() => onDecide('ACCEPT')}>Accept</Button>
        ) : null}
        {pending ? (
          <Button variant="secondary" onClick={() => onDecide('REJECT')}>
            Reject
          </Button>
        ) : null}
        <Link
          href={`/attendance/people/${request.personId}/events${queryString({ from: request.localDate, to: request.localDate })}`}
          className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700 hover:underline"
        >
          View records for the day
        </Link>
      </div>
      {pending && !accept.acceptable ? (
        <p className="text-sm text-ink-muted">{accept.why}</p>
      ) : null}
    </li>
  );
}
