'use client';

import type { AttendanceDayView } from '@iok/contracts';
import type { ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/feedback';
import {
  ASSIGNMENT_DAY_STATE,
  derivationNotices,
  EXCEPTION_LABELS,
  EXCEPTION_SEVERITY,
  EXCEPTION_STATUS,
  formatDuration,
} from '@/lib/attendance';
import { formatDateTime, formatTime } from '@/lib/format';
import { AttendanceTimeline, type ExpectedItem } from './timeline';

const NOT_AVAILABLE = 'Not available';
const duration = (value: number | null | undefined) => formatDuration(value) ?? NOT_AVAILABLE;

/** Display name of an assignment, or `null` when this reader cannot see one. */
export type AssignmentLabel = (assignmentId: string) => string | null;

function Figure({ term, value, note }: { term: string; value: string; note?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-control border border-line bg-surface px-3 py-2">
      <dt className="text-sm text-ink-muted">{term}</dt>
      <dd className="mt-0.5 text-lg font-semibold text-ink">{value}</dd>
      {note ? <dd className="text-xs text-ink-subtle">{note}</dd> : null}
    </div>
  );
}

/**
 * AttendanceTotals (FRONTEND-AND-UX §2.3, §5; SA24, P4-D33). Worked and scheduled time are
 * separate, labelled figures ("scheduled" is never time worked). FULL readers see the API's
 * Person-level totals. CLIPPED readers see only the two clipped figures the API sends: nothing
 * is summed, subtracted or inferred here, so no hidden total can be reconstructed.
 */
export function AttendanceTotals({ view }: { view: AttendanceDayView }) {
  if (view.visibility === 'CLIPPED') {
    return (
      <dl className="grid gap-3 sm:grid-cols-2" aria-label="Totals within your access">
        <Figure
          term="Clocked time within duties you can see"
          value={duration(view.coveredSessionMs)}
          note="Breaks included. Time outside these duties is not shown to you."
        />
        {view.otherAssignmentsMs !== null ? (
          <Figure
            term="Scheduled in other assignments"
            value={duration(view.otherAssignmentsMs)}
            note="Scheduled time, not time worked. No details are shown."
          />
        ) : null}
      </dl>
    );
  }
  const t = view.totals;
  if (!t) {
    return (
      <p className="text-sm text-ink-muted">
        Totals are not available for this day
        {view.physical
          ? `. Clocked time recorded: ${duration(view.physical.physicalMinutes * 60_000)}.`
          : '.'}
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Day totals">
        <Figure
          term="Worked"
          value={duration(t.netUniqueMs)}
          note="Net of unpaid breaks; overlapping time counted once."
        />
        <Figure
          term="Scheduled"
          value={duration(t.uniqueScheduledMs)}
          note="Scheduled time, not time worked (timed duties only)."
        />
        <Figure term="Clocked in" value={duration(t.physicalMs)} note="Including breaks." />
        <Figure
          term="Presence confirmations"
          value={`${t.presence.confirmed} of ${t.presence.expected}`}
          note={t.presence.flagged > 0 ? `${t.presence.flagged} flagged` : 'Counted, not hours.'}
        />
      </dl>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <Row term="Unscheduled time" value={duration(t.unscheduledMs)} />
        <Row
          term="Time that could match more than one assignment"
          value={duration(t.ambiguousMs)}
        />
        <Row term="Paid breaks" value={duration(t.breaks.paidMs)} />
        <Row term="Unpaid breaks" value={duration(t.breaks.unpaidMs)} />
        {t.breaks.mixedMs > 0 ? (
          <Row term="Mixed breaks" value={duration(t.breaks.mixedMs)} />
        ) : null}
        {t.breaks.unclassifiedMs > 0 ? (
          <Row term="Breaks not yet classified" value={duration(t.breaks.unclassifiedMs)} />
        ) : null}
      </dl>
    </div>
  );
}

function Row({ term, value }: { term: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 border-b border-line py-1">
      <dt className="text-ink-muted">{term}</dt>
      <dd className="font-medium whitespace-nowrap text-ink">{value}</dd>
    </div>
  );
}

/** Per-assignment figures, exactly as returned (CLIPPED: covered assignments only). */
export function AssignmentTable({
  view,
  label,
}: {
  view: AttendanceDayView;
  label: AssignmentLabel;
}) {
  if (view.assignments.length === 0) {
    return <p className="text-sm text-ink-muted">No assignment figures for this day.</p>;
  }
  return (
    <>
      {/* Phones and narrow tablets: one stacked card per assignment (no horizontal scrolling). */}
      <ul className="space-y-3 md:hidden" aria-label="Time by assignment">
        {view.assignments.map((a, index) => (
          <li key={a.assignmentId} className="rounded-control border border-line p-3 text-sm">
            <p className="font-medium text-ink [overflow-wrap:anywhere]">
              {label(a.assignmentId) ?? `Assignment ${index + 1}`}
            </p>
            <div className="mt-1">
              <StatusBadge tone={ASSIGNMENT_DAY_STATE[a.state].tone}>
                {ASSIGNMENT_DAY_STATE[a.state].label}
              </StatusBadge>
            </div>
            <dl className="mt-2 space-y-1">
              <Row term="Worked" value={duration(a.attributedMs)} />
              <Row term="Scheduled (not time worked)" value={duration(a.attributedScheduledMs)} />
              <Row term="Breaks (paid / unpaid)" value={breaksText(a)} />
              <Row term="Presence" value={presenceText(a)} />
            </dl>
          </li>
        ))}
      </ul>
      <table className="hidden w-full text-left text-sm md:table">
        <caption className="sr-only">Time by assignment</caption>
        <thead className="border-b border-line text-ink-muted">
          <tr>
            <th scope="col" className="py-2 pr-3 font-medium">
              Assignment
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Status
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Worked
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Scheduled <span className="font-normal">(not time worked)</span>
            </th>
            <th scope="col" className="py-2 pr-3 font-medium">
              Breaks (paid / unpaid)
            </th>
            <th scope="col" className="py-2 font-medium">
              Presence
            </th>
          </tr>
        </thead>
        <tbody>
          {view.assignments.map((a, index) => (
            <tr key={a.assignmentId} className="border-b border-line last:border-0">
              <th scope="row" className="py-2 pr-3 font-medium text-ink [overflow-wrap:anywhere]">
                {label(a.assignmentId) ?? `Assignment ${index + 1}`}
              </th>
              <td className="py-2 pr-3">
                <StatusBadge tone={ASSIGNMENT_DAY_STATE[a.state].tone}>
                  {ASSIGNMENT_DAY_STATE[a.state].label}
                </StatusBadge>
              </td>
              <td className="py-2 pr-3">{duration(a.attributedMs)}</td>
              <td className="py-2 pr-3">{duration(a.attributedScheduledMs)}</td>
              <td className="py-2 pr-3">{breaksText(a)}</td>
              <td className="py-2">{presenceText(a)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

type AssignmentFigures = AttendanceDayView['assignments'][number];

function breaksText(a: AssignmentFigures): string {
  return a.paidBreakMs === null && a.unpaidBreakMs === null
    ? NOT_AVAILABLE
    : `${duration(a.paidBreakMs)} / ${duration(a.unpaidBreakMs)}`;
}

function presenceText(a: AssignmentFigures): string {
  return a.presence
    ? `${a.presence.confirmed} of ${a.presence.expected}${
        a.presence.flagged > 0 ? ` (${a.presence.flagged} flagged)` : ''
      }`
    : NOT_AVAILABLE;
}

/** ExceptionList: neutral wording, severity and status; only what the API returned. */
export function ExceptionList({ exceptions }: { exceptions: AttendanceDayView['exceptions'] }) {
  if (exceptions.length === 0) {
    return <p className="text-sm text-ink-muted">Nothing needs attention for this day.</p>;
  }
  return (
    <ul className="space-y-2">
      {exceptions.map((e, index) => (
        <li
          // The view carries no exception ids; type, interval and occurrence identify an item.
          key={`${e.type}-${e.startAt ?? ''}-${e.occurrenceId ?? ''}-${index}`}
          className="rounded-control border border-line p-3"
        >
          <p className="font-medium text-ink">{EXCEPTION_LABELS[e.type]}</p>
          {e.startAt ? (
            <p className="text-sm text-ink-muted">
              {formatTime(e.startAt)}
              {e.endAt && e.endAt !== e.startAt ? ` to ${formatTime(e.endAt)}` : ''}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap gap-1">
            <StatusBadge tone={EXCEPTION_SEVERITY[e.severity].tone} wrap>
              {EXCEPTION_SEVERITY[e.severity].label}
            </StatusBadge>
            <StatusBadge tone={EXCEPTION_STATUS[e.status].tone}>
              {EXCEPTION_STATUS[e.status].label}
            </StatusBadge>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The whole day detail, shared by the Person-day page and My Attendance. `view` must already be
 * the response for the requested Person and date (callers never show another day's data while
 * loading).
 */
export function AttendanceDayDetail({
  view,
  expected,
  expectedAvailable,
  label,
  loadedAt,
  showExceptions = true,
}: {
  view: AttendanceDayView;
  expected: readonly ExpectedItem[];
  expectedAvailable: boolean;
  label: AssignmentLabel;
  loadedAt: number;
  showExceptions?: boolean;
}) {
  const notices = derivationNotices(view.derivation);
  const nothing =
    view.derivation.state === 'NONE' &&
    view.sessions.length === 0 &&
    view.presence.length === 0 &&
    view.presenceCoverage.length === 0 &&
    view.assignments.length === 0;
  return (
    <div className="space-y-5">
      {view.visibility === 'CLIPPED' ? (
        <Alert tone="info" title="Partial view">
          You see only the duties within your access. Time, totals and exceptions for other duties
          are not shown.
        </Alert>
      ) : null}
      {notices.map((n) => (
        <Alert key={n.title} tone={n.tone} title={n.title}>
          {n.body}
        </Alert>
      ))}
      <p className="text-xs text-ink-subtle">
        Attendance figures are not approval or payroll status.
        {view.derivation.derivedAt
          ? ` Last calculated ${formatDateTime(view.derivation.derivedAt)}.`
          : ''}{' '}
        Loaded {formatTime(new Date(loadedAt).toISOString())}.
      </p>
      {nothing ? (
        <Card>
          <CardBody>
            <p className="text-sm text-ink-muted">No attendance has been recorded for this day.</p>
          </CardBody>
        </Card>
      ) : null}
      <Card>
        <CardHeader title="Totals" />
        <CardBody>
          <AttendanceTotals view={view} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Timeline"
          description="Published duties, clocked time with breaks, and presence confirmations."
        />
        <CardBody>
          <AttendanceTimeline
            sessions={view.sessions}
            presence={view.presence}
            coverage={view.presenceCoverage}
            expected={expected}
            expectedAvailable={expectedAvailable}
            nowMs={loadedAt}
          />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Time by assignment" />
        <CardBody>
          <AssignmentTable view={view} label={label} />
        </CardBody>
      </Card>
      {showExceptions ? (
        <Card>
          <CardHeader
            title="Needs attention"
            description={
              view.visibility === 'CLIPPED'
                ? 'Only items for duties within your access.'
                : undefined
            }
          />
          <CardBody>
            <ExceptionList exceptions={view.exceptions} />
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
