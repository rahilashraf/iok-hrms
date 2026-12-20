'use client';

import type { AttendanceTimesheet } from '@iok/contracts';
import Link from 'next/link';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/feedback';
import { formatDuration } from '@/lib/attendance';
import {
  assignmentPeriodFigures,
  assignmentPeriodNote,
  type Chip,
  dayFigures,
  derivationChips,
  type Figure,
  timesheetSummary,
} from '@/lib/attendance-lists';
import { formatLongDate } from '@/lib/scheduling';

export type AssignmentLabel = (assignmentId: string) => string | null;

const LINK =
  'font-medium text-brand-700 hover:underline focus-visible:outline-2 focus-visible:outline-focus';

export function Figures({ figures, label }: { figures: readonly Figure[]; label?: string }) {
  return (
    <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3" aria-label={label}>
      {figures.map((f) => (
        <div key={f.term} className="flex justify-between gap-3 border-b border-line py-1">
          <dt className="text-ink-muted">{f.term}</dt>
          <dd className="font-medium whitespace-nowrap text-ink">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Chips({ chips }: { chips: readonly Chip[] }) {
  if (chips.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Status">
      {chips.map((c) => (
        <li key={c.label}>
          <StatusBadge tone={c.tone} wrap>
            {c.label}
          </StatusBadge>
        </li>
      ))}
    </ul>
  );
}

/** The period summary: the API's sums of calculated days, with every caveat stated. */
export function TimesheetSummary({ sheet }: { sheet: AttendanceTimesheet }) {
  const summary = timesheetSummary(sheet);
  return (
    <div className="space-y-3">
      {summary.figures.length > 0 ? (
        <Figures figures={summary.figures} label="Period totals" />
      ) : null}
      <ul className="list-disc space-y-1 pl-5 text-sm text-ink-muted">
        {summary.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  );
}

/** The days of a timesheet: one row per listed date, with links to the day detail. */
export function TimesheetDays({
  sheet,
  dayHref,
  assignmentLabel,
}: {
  sheet: AttendanceTimesheet;
  dayHref: (date: string) => string;
  assignmentLabel: AssignmentLabel;
}) {
  if (sheet.days.length === 0) {
    return (
      <p className="text-sm text-ink-muted">
        No dates in this period are within your access for this person.
      </p>
    );
  }
  const name = (id: string, index: number) => assignmentLabel(id) ?? `Assignment ${index + 1}`;
  const order = new Map(sheet.assignments.map((a, i) => [a.assignmentId, i]));
  return (
    <ul className="divide-y divide-line" aria-label="Days">
      {sheet.days.map((day) => {
        const chips = derivationChips(day.derivation, day.exceptions);
        const presence =
          sheet.visibility === 'FULL' && day.totals && day.totals.presence.expected > 0
            ? `${day.totals.presence.confirmed} of ${day.totals.presence.expected} confirmed`
            : null;
        return (
          <li key={day.date} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link href={dayHref(day.date)} className={LINK}>
                {formatLongDate(day.date)}
              </Link>
              <Chips chips={chips} />
            </div>
            <Figures figures={dayFigures(day, sheet.visibility)} />
            {presence ? <p className="text-sm text-ink-muted">Presence: {presence}</p> : null}
            {day.assignments.length > 0 ? (
              <ul className="space-y-0.5 text-sm" aria-label="By assignment">
                {day.assignments.map((a) => (
                  <li key={a.assignmentId} className="flex flex-wrap justify-between gap-x-3">
                    <span className="text-ink-muted [overflow-wrap:anywhere]">
                      {name(a.assignmentId, order.get(a.assignmentId) ?? 0)}
                    </span>
                    <span className="font-medium text-ink">
                      {formatDuration(a.attributedMs) ?? 'Not calculated'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Per-assignment sums over the listed days (the API's figures; days without values named). */
export function TimesheetAssignments({
  sheet,
  assignmentLabel,
}: {
  sheet: AttendanceTimesheet;
  assignmentLabel: AssignmentLabel;
}) {
  if (sheet.assignments.length === 0) {
    return <p className="text-sm text-ink-muted">No assignment figures in this period.</p>;
  }
  return (
    <ul className="space-y-3" aria-label="By assignment">
      {sheet.assignments.map((a, index) => {
        const note = assignmentPeriodNote(a);
        return (
          <li key={a.assignmentId} className="rounded-control border border-line p-3">
            <p className="text-sm font-medium text-ink [overflow-wrap:anywhere]">
              {assignmentLabel(a.assignmentId) ?? `Assignment ${index + 1}`}
            </p>
            <div className="mt-2">
              <Figures figures={assignmentPeriodFigures(a)} />
            </div>
            {note ? <p className="mt-2 text-sm text-ink-muted">{note}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** One Person's timesheet: summary, per-assignment sums and the days. */
export function TimesheetView({
  sheet,
  dayHref,
  assignmentLabel,
}: {
  sheet: AttendanceTimesheet;
  dayHref: (date: string) => string;
  assignmentLabel: AssignmentLabel;
}) {
  return (
    <div className="space-y-5">
      {sheet.visibility === 'CLIPPED' ? (
        <Alert tone="info" title="Limited view">
          Only dates and duties within your access are listed. Time outside them is not shown or
          counted.
        </Alert>
      ) : null}
      <Card>
        <CardHeader title="Period summary" />
        <CardBody>
          <TimesheetSummary sheet={sheet} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="By assignment" />
        <CardBody>
          <TimesheetAssignments sheet={sheet} assignmentLabel={assignmentLabel} />
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Days"
          description="Open a day for its clock events, breaks, exceptions and approvals."
        />
        <CardBody>
          <TimesheetDays sheet={sheet} dayHref={dayHref} assignmentLabel={assignmentLabel} />
        </CardBody>
      </Card>
    </div>
  );
}
