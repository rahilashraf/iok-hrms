import {
  ATTENDANCE_TIMESHEET_DAYS_MAX,
  type ATTENDANCE_DAY_STATUSES,
  type AttendanceDayListItem,
  type AttendanceTimesheet,
  type AttendanceTimesheetDay,
} from '@iok/contracts';
import { formatDuration, isCalendarDateParam } from './attendance';
import { APPROVAL_STATUS, DERIVATION_STATE } from './attendance-approvals';
import { rangeProblem } from './attendance-review';
import { formatCalendarDate, formatTime } from './format';

/**
 * Phase 4.8 F6-MVP: pure presentation helpers for the daily attendance list and timesheets.
 *
 * Nothing here decides access or computes attendance. The API decides which Persons and dates a
 * reader sees, and how much (FULL or CLIPPED); these functions only label what it returned.
 * They never classify a Person as absent or present from a missing record, never show a live
 * status the API did not send (CLIPPED rows have none), never add up figures the API did not
 * total, and never describe a figure as approved, payable or ready for payroll.
 */

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface Chip {
  readonly label: string;
  readonly tone: Tone;
}

// ---------------------------------------------------------------------------------------------
// Daily list rows
// ---------------------------------------------------------------------------------------------

/**
 * The live status of a FULL row, from the Person's own clock events. "Not clocked in" says only
 * that no clock-in is recorded: it is never "absent" (nothing here knows whether the Person was
 * expected, on leave or exempt).
 */
export const DAY_STATUS: Record<(typeof ATTENDANCE_DAY_STATUSES)[number], Chip> = {
  NOT_CLOCKED_IN: { label: 'No clock-in recorded', tone: 'neutral' },
  CLOCKED_IN: { label: 'Clocked in', tone: 'info' },
  ON_BREAK: { label: 'On break', tone: 'info' },
  CLOCKED_OUT: { label: 'Clocked out', tone: 'neutral' },
  UNRESOLVED: { label: 'Unresolved session', tone: 'warning' },
};

/** FULL rows only. A CLIPPED row has no status, and none is shown or implied. */
export function rowStatus(item: AttendanceDayListItem): Chip | null {
  if (item.visibility !== 'FULL' || item.status === null) return null;
  return DAY_STATUS[item.status];
}

export interface RowTimes {
  /** "First clock-in" (FULL) or a neutral label for a CLIPPED row's derived boundary. */
  readonly startTerm: string;
  readonly endTerm: string;
  readonly start: string;
  readonly end: string;
}

const FULL_TERMS = { startTerm: 'First clock-in', endTerm: 'Last clock-out' } as const;
/**
 * A CLIPPED row's times are the boundaries of clocked pieces inside the reader's covered duties
 * (the API's clipped sessions), not clock events, so they are never labelled as clock-in/out.
 */
const CLIPPED_TERMS = {
  startTerm: 'Earliest time within your duties',
  endTerm: 'Latest time within your duties',
} as const;

/**
 * The recorded first start and last end, as the API sent them. A missing end is described from
 * the row's own status only when the row is FULL; a CLIPPED row never says a session is open.
 */
export function rowTimes(item: AttendanceDayListItem): RowTimes {
  const terms = item.visibility === 'FULL' ? FULL_TERMS : CLIPPED_TERMS;
  const { count, firstStartAt, lastEndAt } = item.sessions;
  if (count === 0) return { ...terms, start: 'None recorded', end: 'None recorded' };
  const start = firstStartAt ? formatTime(firstStartAt) : 'Not recorded';
  if (lastEndAt) return { ...terms, start, end: formatTime(lastEndAt) };
  if (item.visibility === 'FULL') {
    if (item.status === 'CLOCKED_IN' || item.status === 'ON_BREAK') {
      return { ...terms, start, end: 'Still clocked in' };
    }
    if (item.status === 'UNRESOLVED') return { ...terms, start, end: 'Unresolved' };
  }
  return { ...terms, start, end: 'Not recorded' };
}

export interface Figure {
  readonly term: string;
  readonly value: string;
}

const NOT_CALCULATED = 'Not calculated';

/**
 * The worked-time figures the API supplied. FULL: unique net worked time and unique scheduled
 * time (each counted once across overlapping assignments), or "Not calculated" when the API has
 * no totals. CLIPPED: only clocked time inside the reader's covered duties.
 */
export function rowFigures(item: AttendanceDayListItem): readonly Figure[] {
  if (item.visibility === 'CLIPPED') {
    return [
      {
        term: 'Clocked within your duties',
        value: formatDuration(item.coveredSessionMs) ?? NOT_CALCULATED,
      },
    ];
  }
  return [
    { term: 'Worked', value: formatDuration(item.totals?.netUniqueMs) ?? NOT_CALCULATED },
    {
      term: 'Scheduled (not time worked)',
      value: formatDuration(item.totals?.uniqueScheduledMs) ?? NOT_CALCULATED,
    },
  ];
}

/**
 * State indicators: a pending recalculation, a calculation that is not final, and open or
 * blocking exceptions (only those the view shows the reader).
 */
export function derivationChips(
  derivation: AttendanceDayListItem['derivation'],
  exceptions: AttendanceDayListItem['exceptions'],
): readonly Chip[] {
  const chips: Chip[] = [];
  if (derivation.recomputePending) chips.push({ label: 'Recalculation pending', tone: 'info' });
  if (derivation.state !== 'FULL') chips.push(DERIVATION_STATE[derivation.state]);
  if (exceptions.blocking > 0) {
    chips.push({
      label: `${exceptions.blocking} blocking approval`,
      tone: 'danger',
    });
  }
  const other = exceptions.open - exceptions.blocking;
  if (other > 0) {
    chips.push({
      label: `${other} open ${other === 1 ? 'exception' : 'exceptions'}`,
      tone: 'warning',
    });
  }
  return chips;
}

/**
 * The stored decision and settlement for one assignment-day. Settled means approved against the
 * current calculation with nothing pending; it is still not a payroll figure.
 */
export function approvalChip(a: AttendanceDayListItem['assignments'][number]): Chip {
  if (a.approvalStatus === null) return { label: 'No approval record', tone: 'neutral' };
  if (a.approvalStatus === 'APPROVED') {
    return a.settled
      ? { label: 'Approved · settled', tone: 'success' }
      : { label: 'Approved · not settled', tone: 'warning' };
  }
  return APPROVAL_STATUS[a.approvalStatus];
}

// ---------------------------------------------------------------------------------------------
// Periods (Monday–Sunday weeks, or a custom range of at most 31 days; P4-D23)
// ---------------------------------------------------------------------------------------------

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The Monday on or before a calendar date. */
export function mondayOf(date: string): string {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(date, -weekday);
}

export type Period =
  | { readonly kind: 'WEEK'; readonly week: string }
  | { readonly kind: 'CUSTOM'; readonly from: string; readonly to: string };

export interface ParsedPeriod {
  readonly period: Period;
  /** Set when the URL asked for something invalid; the default week is shown instead. */
  readonly problem: string | null;
}

/**
 * The period from `?week=` (any date; snapped to its Monday) or `?from=&to=` (≤ 31 days). The
 * current week (in the organization's time zone) when neither is given or the request is invalid.
 */
export function parsePeriod(
  params: { week: string | null; from: string | null; to: string | null },
  today: string,
): ParsedPeriod {
  const fallback: Period = { kind: 'WEEK', week: mondayOf(today) };
  if (params.week !== null) {
    if (!isCalendarDateParam(params.week)) {
      return { period: fallback, problem: 'That week is not a valid date.' };
    }
    return { period: { kind: 'WEEK', week: mondayOf(params.week) }, problem: null };
  }
  if (params.from !== null || params.to !== null) {
    const problem = rangeProblem(params.from ?? '', params.to ?? '', ATTENDANCE_TIMESHEET_DAYS_MAX);
    if (problem) return { period: fallback, problem };
    return { period: { kind: 'CUSTOM', from: params.from!, to: params.to! }, problem: null };
  }
  return { period: fallback, problem: null };
}

/** The API query for a period (`week` must be a Monday; `from`/`to` at most 31 days). */
export function periodQuery(p: Period): Record<string, string> {
  return p.kind === 'WEEK' ? { week: p.week } : { from: p.from, to: p.to };
}

export function periodBounds(p: Period): { from: string; to: string } {
  return p.kind === 'WEEK' ? { from: p.week, to: addDays(p.week, 6) } : p;
}

export function periodLabel(p: Period): string {
  const { from, to } = periodBounds(p);
  const range = `${formatCalendarDate(from)} – ${formatCalendarDate(to)}`;
  return p.kind === 'WEEK' ? `Week of ${range}` : range;
}

/** The previous or next week, or a custom range moved by its own length. */
export function shiftPeriod(p: Period, direction: -1 | 1): Period {
  if (p.kind === 'WEEK') return { kind: 'WEEK', week: addDays(p.week, 7 * direction) };
  const days =
    (Date.parse(`${p.to}T00:00:00Z`) - Date.parse(`${p.from}T00:00:00Z`)) / 86_400_000 + 1;
  return {
    kind: 'CUSTOM',
    from: addDays(p.from, days * direction),
    to: addDays(p.to, days * direction),
  };
}

// ---------------------------------------------------------------------------------------------
// Timesheets
// ---------------------------------------------------------------------------------------------

/** A day whose figures may still change: provisional, clocked time only, or recalculating. */
export function dayNotFinal(day: Pick<AttendanceTimesheetDay, 'derivation'>): boolean {
  return (
    day.derivation.recomputePending ||
    day.derivation.state === 'PROVISIONAL' ||
    day.derivation.state === 'PHYSICAL_ONLY'
  );
}

/** One day of a timesheet: the figures the API supplied, or "Not calculated". */
export function dayFigures(
  day: AttendanceTimesheetDay,
  visibility: AttendanceTimesheet['visibility'],
): readonly Figure[] {
  if (visibility === 'CLIPPED') {
    return [
      {
        term: 'Clocked within your duties',
        value: formatDuration(day.coveredSessionMs) ?? NOT_CALCULATED,
      },
    ];
  }
  return [
    { term: 'Worked', value: formatDuration(day.totals?.netUniqueMs) ?? NOT_CALCULATED },
    {
      term: 'Scheduled (not time worked)',
      value: formatDuration(day.totals?.uniqueScheduledMs) ?? NOT_CALCULATED,
    },
    { term: 'Clocked', value: formatDuration(day.totals?.physicalMs) ?? NOT_CALCULATED },
  ];
}

export interface TimesheetSummary {
  /** The period figures the API supplied, labelled as sums of calculated days only. */
  readonly figures: readonly Figure[];
  /** Plain-language caveats; never empty, because a timesheet is never approved or settled. */
  readonly notes: readonly string[];
  /** True when any listed day lacks figures, is not final, or could not be calculated. */
  readonly incomplete: boolean;
}

/**
 * The period summary. The API's sums cover only the days it calculated; days without figures
 * are counted and named, never treated as zero. Timesheets carry no approval or settlement, so
 * the summary always says the figures are not approved and not for payroll.
 */
export function timesheetSummary(sheet: AttendanceTimesheet): TimesheetSummary {
  const notes: string[] = [];
  const notFinal = sheet.days.filter(dayNotFinal).length;
  const underivable = sheet.days.filter((d) => d.derivation.state === 'UNDERIVABLE').length;
  let figures: Figure[];
  let missing = 0;
  if (sheet.visibility === 'FULL' && sheet.totals) {
    missing = sheet.totals.daysWithoutTotals;
    figures = [
      { term: 'Worked', value: formatDuration(sheet.totals.netUniqueMs) ?? NOT_CALCULATED },
      {
        term: 'Scheduled (not time worked)',
        value: formatDuration(sheet.totals.uniqueScheduledMs) ?? NOT_CALCULATED,
      },
      { term: 'Clocked', value: formatDuration(sheet.totals.physicalMs) ?? NOT_CALCULATED },
    ];
  } else if (sheet.visibility === 'CLIPPED') {
    figures = [
      {
        term: 'Clocked within your duties',
        value: formatDuration(sheet.coveredSessionMs) ?? NOT_CALCULATED,
      },
    ];
    notes.push(
      'Limited view: only dates and duties within your access are listed. Other time this person worked is not shown or counted.',
    );
  } else {
    figures = [];
  }
  if (missing > 0) {
    notes.push(
      `${missing} ${missing === 1 ? 'day has' : 'days have'} no calculated figures and ${
        missing === 1 ? 'is' : 'are'
      } not included in these sums.`,
    );
  }
  if (notFinal > 0) {
    notes.push(
      `${notFinal} ${notFinal === 1 ? 'day is' : 'days are'} not final (provisional, clocked time only, or awaiting recalculation). Figures may change.`,
    );
  }
  if (underivable > 0) {
    notes.push(
      `${underivable} ${underivable === 1 ? 'day' : 'days'} could not be calculated. Open the day to see why.`,
    );
  }
  notes.push(
    'These are calculated figures, not approved figures and not payroll figures. Approval and settlement are decided for each day on the approvals screens.',
  );
  return { figures, notes, incomplete: missing > 0 || notFinal > 0 || underivable > 0 };
}

/** The per-assignment period figures (the API's sums of the listed days). */
export function assignmentPeriodFigures(
  a: AttendanceTimesheet['assignments'][number],
): readonly Figure[] {
  return [
    { term: 'Worked', value: formatDuration(a.attributedMs) ?? NOT_CALCULATED },
    {
      term: 'Scheduled (not time worked)',
      value: formatDuration(a.attributedScheduledMs) ?? NOT_CALCULATED,
    },
    { term: 'Presence confirmed', value: String(a.presenceConfirmed) },
  ];
}

export function assignmentPeriodNote(a: AttendanceTimesheet['assignments'][number]): string | null {
  if (a.daysWithoutValues === 0) return null;
  return `${a.daysWithoutValues} ${
    a.daysWithoutValues === 1 ? 'day has' : 'days have'
  } no calculated value for this assignment and ${
    a.daysWithoutValues === 1 ? 'is' : 'are'
  } not included.`;
}
