import type {
  PublicationProblem,
  PublicationWarning,
  ShiftOccurrence,
  TimetableSlot,
} from '@iok/contracts';

/**
 * Batch 3.6: pure helpers for the scheduling screens. Nothing here decides access, recurrence,
 * publication or overlap rules: the API does. These functions only shape dates for requests,
 * classify what the API returned for display, parse pasted text into explicit cells and compare
 * edits against the loaded server state.
 */

export const CALENDAR_VIEWS = ['week', 'day', 'month', 'agenda'] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

/** Agenda length (days) and the duty-loading cap (P36-3). */
export const AGENDA_DAYS = 14;
export const CALENDAR_PAGE_SIZE = 500;
export const CALENDAR_MAX_DUTIES = 2000;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isWallTime(value: string): boolean {
  return TIME.test(value);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday: 1 = Monday … 7 = Sunday. */
export function isoWeekday(date: string): number {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/** The Monday of the week containing `date`. */
export function weekStart(date: string): string {
  return addDays(date, 1 - isoWeekday(date));
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function datesFrom(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(from, i));
}

/** The date range a view loads (inclusive). Month: the 6-week grid around the month. */
export function rangeFor(view: CalendarView, date: string): { from: string; to: string } {
  switch (view) {
    case 'day':
      return { from: date, to: date };
    case 'week': {
      const from = weekStart(date);
      return { from, to: addDays(from, 6) };
    }
    case 'month': {
      const first = `${date.slice(0, 8)}01`;
      const from = weekStart(first);
      return { from, to: addDays(from, 41) };
    }
    case 'agenda':
      return { from: date, to: addDays(date, AGENDA_DAYS - 1) };
  }
}

/** Where "Previous" and "Next" go for a view. */
export function stepDate(view: CalendarView, date: string, direction: 1 | -1): string {
  switch (view) {
    case 'day':
      return addDays(date, direction);
    case 'week':
      return addDays(date, 7 * direction);
    case 'agenda':
      return addDays(date, AGENDA_DAYS * direction);
    case 'month': {
      const [y, m] = date.split('-').map(Number) as [number, number];
      const d = new Date(Date.UTC(y, m - 1 + direction, 1));
      return d.toISOString().slice(0, 10);
    }
  }
}

const UTC = 'UTC';

export function formatDayHeading(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-CA', {
    timeZone: UTC,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

export function formatLongDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-CA', {
    timeZone: UTC,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export function formatMonth(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-CA', {
    timeZone: UTC,
    month: 'long',
    year: 'numeric',
  });
}

/** The title of the visible period. */
export function periodTitle(view: CalendarView, date: string): string {
  const { from, to } = rangeFor(view, date);
  if (view === 'day') return formatLongDate(date);
  if (view === 'month') return formatMonth(date);
  const short = (d: string) =>
    new Date(`${d}T00:00:00Z`).toLocaleDateString('en-CA', {
      timeZone: UTC,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  return `${short(from)} – ${short(to)}`;
}

/** "09:00–12:00", with "(next day)" for overnight duties. */
export function timeRange(start: string, end: string, endDayOffset: number): string {
  return `${start}–${end}${endDayOffset === 1 ? ' (next day)' : ''}`;
}

// ---------------------------------------------------------------------------
// Duty state for display
// ---------------------------------------------------------------------------

export type DutyState = 'draft' | 'published' | 'pending' | 'cancelled';

/**
 * What the calendar shows for a duty, from what the API returned:
 * - `cancelled`: the copy shown is cancelled (a pending cancellation is `pending` for managers
 *   until it is published, then `cancelled`);
 * - `draft`: never published;
 * - `pending`: published, with a working change not yet published (managers only);
 * - `published`: what employees see.
 */
export function dutyState(o: ShiftOccurrence): DutyState {
  if (o.view === 'working' && o.publishedRevision !== null && o.pending) return 'pending';
  if (o.status === 'CANCELLED') return 'cancelled';
  if (o.publishedRevision === null) return 'draft';
  return 'published';
}

/** The badge text: a pending change that cancels the duty says so (still "pending"). */
export function dutyStateLabel(o: ShiftOccurrence): string {
  const state = dutyState(o);
  if (state === 'pending' && o.status === 'CANCELLED') return 'Pending cancellation';
  return DUTY_STATE[state].label;
}

export const DUTY_STATE: Record<
  DutyState,
  { label: string; tone: 'neutral' | 'success' | 'warning' | 'info'; description: string }
> = {
  published: {
    label: 'Published',
    tone: 'success',
    description: 'Employees see this duty.',
  },
  draft: {
    label: 'Draft',
    tone: 'neutral',
    description: 'Not published yet. Employees do not see it.',
  },
  pending: {
    label: 'Pending change',
    tone: 'warning',
    description:
      'Published, with a change that is not published yet. Employees see the old version.',
  },
  cancelled: {
    label: 'Cancelled',
    tone: 'info',
    description: 'Cancelled.',
  },
};

export const OCCURRENCE_ORIGIN_LABEL: Record<string, string> = {
  TEMPLATE: 'From a recurring template',
  ONE_OFF: 'One-off duty',
  SUCCESSION: 'Successor duty (workforce change)',
};

export const CHANGE_REASON_LABEL: Record<string, string> = {
  CREATED: 'Created',
  EDITED: 'Edited',
  TEMPLATE_CHANGED: 'Template changed',
  EXCEPTION: 'Exception',
  ASSIGNMENT_IMPACT: 'Workforce change',
  CANCELLED: 'Cancelled',
  DISCARDED: 'Pending change discarded',
  CORRECTION: 'Correction',
  REASSIGNED: 'Reassigned',
  PUBLISHED: 'Published',
};

export const CANCELLATION_CATEGORY_LABEL: Record<string, string> = {
  ILLNESS: 'Illness',
  ABSENCE: 'Absence',
  SCHEDULE_CHANGE: 'Schedule change',
  PROGRAM_CHANGE: 'Program change',
  ASSIGNMENT_ENDED: 'Assignment ended',
  ENTERED_IN_ERROR: 'Entered in error',
  OTHER: 'Other',
};

export const DST_FLAG_LABEL: Record<string, string> = {
  DST_SHIFTED: 'Time moved by the daylight-saving change',
  DST_AMBIGUOUS_RESOLVED: 'Repeated hour (fall back): the first occurrence is used',
  DST_DURATION_CHANGED: 'Length changed by the daylight-saving change',
};

export const TEMPLATE_STATUS_LABEL: Record<
  string,
  { label: string; tone: 'neutral' | 'success' | 'warning' | 'info' }
> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  ACTIVE: { label: 'Active', tone: 'success' },
  ENDED: { label: 'Ended', tone: 'info' },
  CANCELLED: { label: 'Cancelled', tone: 'info' },
};

export const WEEKDAY_LABEL: Record<number, { short: string; long: string }> = {
  1: { short: 'Mon', long: 'Monday' },
  2: { short: 'Tue', long: 'Tuesday' },
  3: { short: 'Wed', long: 'Wednesday' },
  4: { short: 'Thu', long: 'Thursday' },
  5: { short: 'Fri', long: 'Friday' },
  6: { short: 'Sat', long: 'Saturday' },
  7: { short: 'Sun', long: 'Sunday' },
};

/** "Every week on Mon, Wed" / "Every 2 weeks on Sat". */
export function recurrenceText(weekdays: readonly number[], intervalWeeks: number): string {
  const days = [...weekdays]
    .sort((a, b) => a - b)
    .map((d) => WEEKDAY_LABEL[d]?.short ?? String(d))
    .join(', ');
  return `${intervalWeeks === 1 ? 'Every week' : `Every ${intervalWeeks} weeks`} on ${days}`;
}

// ---------------------------------------------------------------------------
// Publication codes (actual contract codes, PUBLICATION_PROBLEM_CODES / WARNING_CODES)
// ---------------------------------------------------------------------------

export const PROBLEM_LABEL: Record<PublicationProblem['code'], { title: string; help: string }> = {
  SELF_INVOLVED: {
    title: 'Involves you',
    help: 'This change involves your own schedule. Another authorized publisher must publish it.',
  },
  PUBLISHED_OVERLAP: {
    title: 'Overlaps another published duty',
    help: 'Two duties of the same assignment would overlap once published. Change one of them.',
  },
  NOT_PENDING: {
    title: 'Nothing to publish',
    help: 'This duty has no pending change you may publish in this range.',
  },
  OVERLAP_UNAUTHORIZED: {
    title: 'Overlap not authorized',
    help: 'The person would be scheduled in two places at once without an approved overlap.',
  },
  SAFEGUARDING_REQUIREMENT_UNMET: {
    title: 'Safeguarding requirement not met',
    help: 'The person does not meet a required qualification. This cannot be overridden.',
  },
  REQUIREMENT_UNCLASSIFIED: {
    title: 'Requirement not classified',
    help: 'A requirement has not been classified yet and is treated as blocking.',
  },
  COVERAGE_REQUIREMENT_NOT_RELEASED: {
    title: 'Coverage request not released',
    help: 'Coverage cannot be confirmed before its request is released.',
  },
  NOT_ELIGIBLE_SUBSTITUTE: {
    title: 'Substitute no longer eligible',
    help: 'The substitute can no longer cover this duty.',
  },
};

export const WARNING_LABEL: Record<PublicationWarning['code'], { title: string; help: string }> = {
  SELF_PREPARED: {
    title: 'Prepared by the person it concerns',
    help: 'Someone prepared a change to their own schedule. You are confirming it as a different publisher.',
  },
  STARTED_DUTY_CHANGE: {
    title: 'Change to a duty that has started',
    help: 'This is an exception or correction to a duty already in progress.',
  },
  OVERLAP_DIFFERENT_LOCATIONS: {
    title: 'Authorized overlap at two locations',
    help: 'The overlap is authorized, but the duties are at different work locations.',
  },
  ELIGIBILITY_ADVISORY_UNMET: {
    title: 'Advisory requirement not met',
    help: 'An advisory (non-blocking) requirement is not met. A reason is required.',
  },
  QUALIFICATION_EXPIRING: {
    title: 'Qualification expiring soon',
    help: 'A qualification expires within 30 days of the duty. A reason is required.',
  },
  POSITION_DIFFERENT: {
    title: 'Substitute in a different position',
    help: 'A substitute holds a different position from the duty. A reason is required.',
  },
  UNDELIVERABLE_RECIPIENTS: {
    title: 'Some people cannot see the notice',
    help: 'They have no usable account. The in-app notice waits for them; tell them another way.',
  },
  ATTENDANCE_EVIDENCE_AFFECTED: {
    title: 'Attendance already recorded',
    help: 'Attendance was already recorded for this duty. It is kept, and the affected attendance days are recalculated after publishing.',
  },
};

/** Warnings whose acknowledgement needs `eligibilityAcknowledgementReason` (R3.2, P34A-16). */
export const REASON_WARNINGS: ReadonlySet<string> = new Set([
  'ELIGIBILITY_ADVISORY_UNMET',
  'QUALIFICATION_EXPIRING',
  'POSITION_DIFFERENT',
]);

// ---------------------------------------------------------------------------
// Timetable: paste parsing and the diff preview (R7.2, R13.5)
// ---------------------------------------------------------------------------

/** A timetable column: one series (and congregation). */
export interface TimetableColumn {
  readonly seriesKey: string;
  readonly congregationKey: string;
}

export function columnKey(c: TimetableColumn): string {
  return `${c.seriesKey}/${c.congregationKey}`;
}

export function cellKey(date: string, c: TimetableColumn): string {
  return `${date}|${columnKey(c)}`;
}

export interface PastedCell {
  readonly localDate: string;
  readonly column: TimetableColumn;
  readonly localStartTime: string;
}

export interface PasteError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/**
 * Parses spreadsheet text: one line per date, the date first, then one start time per grid
 * column, separated by tabs, commas or semicolons. An empty cell leaves that cell unchanged. A
 * header line (first cell not a date) is skipped only when it is the first line. Any malformed
 * cell rejects the whole paste (nothing is applied), with every error listed.
 */
export function parsePastedTimetable(
  text: string,
  columns: readonly TimetableColumn[],
  range: { from: string; to: string },
): { cells: PastedCell[]; errors: PasteError[] } {
  const cells: PastedCell[] = [];
  const errors: PasteError[] = [];
  const seen = new Set<string>();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    if (raw.trim() === '') return;
    const parts = raw.split(/\t|,|;/).map((p) => p.trim());
    const date = parts[0] ?? '';
    if (!isDate(date)) {
      if (index === 0 && !/^\d/.test(date)) return; // a header line
      errors.push({ line: lineNo, column: 1, message: `“${date}” is not a date (YYYY-MM-DD).` });
      return;
    }
    if (date < range.from || date > range.to) {
      errors.push({
        line: lineNo,
        column: 1,
        message: `${date} is outside the timetable range (${range.from} to ${range.to}).`,
      });
      return;
    }
    if (seen.has(date)) {
      errors.push({ line: lineNo, column: 1, message: `${date} appears more than once.` });
      return;
    }
    seen.add(date);
    if (parts.length - 1 > columns.length) {
      errors.push({
        line: lineNo,
        column: columns.length + 2,
        message: `The line has ${parts.length - 1} times, but the grid has ${columns.length} columns.`,
      });
      return;
    }
    parts.slice(1).forEach((value, i) => {
      const column = columns[i];
      if (!column || value === '') return;
      const time = /^\d:\d\d$/.test(value) ? `0${value}` : value;
      if (!isWallTime(time)) {
        errors.push({
          line: lineNo,
          column: i + 2,
          message: `“${value}” is not a 24-hour time (HH:MM).`,
        });
        return;
      }
      cells.push({ localDate: date, column, localStartTime: time });
    });
  });
  return { cells: errors.length > 0 ? [] : cells, errors };
}

/** Adds minutes to a wall time, or null when the result leaves the day (never wraps). */
export function shiftWallTime(time: string, minutes: number): string | null {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const total = h * 60 + m + minutes;
  if (total < 0 || total > 23 * 60 + 59) return null;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Minutes between two wall times on the same day (end after start), else null. */
export function minutesBetween(start: string, end: string): number | null {
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number) as [number, number];
    return h * 60 + m;
  };
  const d = toMin(end) - toMin(start);
  return d > 0 ? d : null;
}

/** The edited value of one timetable cell (holders are assignment ids). */
export interface CellEdit {
  readonly localDate: string;
  readonly column: TimetableColumn;
  readonly localStartTime: string;
  readonly localEndTime: string;
  readonly holderMode: 'SINGLE' | 'JOINT';
  readonly holders: readonly string[];
  readonly cancelled: boolean;
}

export type CellChange = 'new' | 'time' | 'holders' | 'time-and-holders' | 'cancel' | 'unchanged';

/** The live holders of a loaded slot (cancelled holders do not count). */
export function liveHolders(slot: TimetableSlot): string[] {
  return slot.holders
    .filter((h) => h.status !== 'CANCELLED')
    .map((h) => h.assignmentId)
    .sort();
}

/**
 * Compares one edited cell with the loaded server slot (working copy). Display only: the
 * server computes and returns the authoritative diff when the timetable is saved.
 */
export function cellChange(edit: CellEdit, slot: TimetableSlot | undefined): CellChange {
  if (!slot || slot.status === 'CANCELLED') return edit.cancelled ? 'unchanged' : 'new';
  if (edit.cancelled) return 'cancel';
  const time =
    slot.localStartTime !== edit.localStartTime || slot.localEndTime !== edit.localEndTime;
  const holders =
    liveHolders(slot).join(',') !== [...edit.holders].sort().join(',') ||
    slot.holderMode !== edit.holderMode;
  if (time && holders) return 'time-and-holders';
  if (time) return 'time';
  if (holders) return 'holders';
  return 'unchanged';
}

/**
 * Imam PRESENCE exception (D3): the work location sent for a timetable cell. Only a truly NEW
 * slot (none loaded) takes the chosen location. An existing slot's location is never sent, so it
 * is kept as it is (no reinterpretation of existing duties); that includes a cancelled slot that
 * is reinstated, which keeps its own location (review L6).
 * `location` empty: nothing is sent (a new slot has no location).
 */
export function cellLocation(
  edit: CellEdit,
  slot: TimetableSlot | undefined,
  location: string,
): { workLocationId?: string } {
  return location !== '' && slot === undefined && !edit.cancelled
    ? { workLocationId: location }
    : {};
}

export const CELL_CHANGE_LABEL: Record<CellChange, string> = {
  new: 'New slot',
  time: 'Time changed',
  holders: 'Responsible person changed',
  'time-and-holders': 'Time and responsible person changed',
  cancel: 'Slot cancelled',
  unchanged: 'Unchanged',
};

/** A friendly label for a series key such as `salah:dhuhr` → "Dhuhr". */
export function seriesLabel(seriesKey: string, congregationKey = 'main'): string {
  const name = seriesKey.includes(':') ? seriesKey.split(':').slice(1).join(':') : seriesKey;
  const title = name
    .split(/[_-]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
  return congregationKey === 'main' ? title : `${title} (${congregationKey})`;
}

const SERIES = /^[a-z0-9][a-z0-9:_-]{0,59}$/;
const CONGREGATION = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** "salah:jumuah/2" → series `salah:jumuah`, congregation `2` (the timetable's column list). */
export function parseColumns(text: string): { columns: TimetableColumn[]; error: string | null } {
  const columns: TimetableColumn[] = [];
  for (const raw of text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [seriesKey = '', congregationKey = 'main'] = raw.split('/');
    if (!SERIES.test(seriesKey) || !CONGREGATION.test(congregationKey)) {
      return {
        columns: [],
        error: `“${raw}” is not a valid series key (for example salah:dhuhr or salah:jumuah/2).`,
      };
    }
    if (!columns.some((c) => columnKey(c) === `${seriesKey}/${congregationKey}`)) {
      columns.push({ seriesKey, congregationKey });
    }
  }
  if (columns.length === 0) return { columns, error: 'Enter at least one series key.' };
  return { columns, error: null };
}
