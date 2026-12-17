import type {
  ATTENDANCE_ALLOCATION_ROLES,
  ATTENDANCE_ASSIGNMENT_DAY_STATES,
  ATTENDANCE_EXCEPTION_SEVERITIES,
  ATTENDANCE_EXCEPTION_STATUSES,
  ATTENDANCE_EXCEPTION_TYPES,
  ATTENDANCE_PRESENCE_FLAG_REASONS,
  ATTENDANCE_SESSION_STATUSES,
  AttendanceDayView,
} from '@iok/contracts';

/**
 * Phase 4.8 F1: pure helpers for the attendance day screens. Nothing here decides access or
 * computes attendance: the API derives every duration, state and exception, and decides what
 * each reader may see (FULL or CLIPPED). These functions only format what the API returned,
 * lay it out on a timeline and shape a correction request for the API to validate. They never
 * add, subtract or infer a value the API did not send (no hidden totals are reconstructed).
 */

export const ORGANIZATION_TIME_ZONE = 'America/Toronto';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------------------------

/**
 * A stored duration (integer milliseconds) as hours and minutes, rounded down to the minute so a
 * figure is never shown larger than the API's. `null` (the API has no value) stays `null`: the
 * caller shows "Not available", never a zero.
 */
export function formatDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms > 0 && ms < MINUTE) return 'under 1 min';
  const total = Math.floor(ms / MINUTE);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}

// ---------------------------------------------------------------------------------------------
// Labels (neutral wording, FRONTEND-AND-UX §3)
// ---------------------------------------------------------------------------------------------

type ExceptionType = (typeof ATTENDANCE_EXCEPTION_TYPES)[number];
type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export const EXCEPTION_LABELS: Record<ExceptionType, string> = {
  MISSING_CLOCK_IN: 'Clock-in not recorded',
  MISSING_CLOCK_OUT: 'Clock-out not recorded',
  DUPLICATE_ATTEMPT: 'Repeated punch attempt',
  UNSCHEDULED_ATTENDANCE: 'Time outside scheduled duties',
  LATE_START: 'Started after the scheduled time',
  EARLY_DEPARTURE: 'Finished before the scheduled time',
  LONG_SESSION: 'Unusually long session',
  REQUIRED_BREAK_NOT_TAKEN: 'Required break not recorded',
  BREAK_END_MISSING: 'Break end not recorded',
  PRESENCE_NOT_CONFIRMED: 'Presence not confirmed',
  PRESENCE_OUTSIDE_WINDOW: 'Presence confirmed outside its window',
  UNSCHEDULED_PRESENCE: 'Presence confirmed without a scheduled duty',
  AMBIGUOUS_ALLOCATION: 'Time could match more than one assignment',
  UNAUTHORIZED_OVERLAP: 'Overlapping duties without an authorization',
  SCHEDULE_CHANGED_AFTER_CAPTURE: 'Schedule changed after the time was recorded',
  LOCATION_MISMATCH: 'Recorded at an unexpected location',
  NETWORK_UNEXPECTED: 'Recorded from an unexpected network',
  INCONSISTENT_EVIDENCE: 'Records need review',
};

export const EXCEPTION_SEVERITY: Record<
  (typeof ATTENDANCE_EXCEPTION_SEVERITIES)[number],
  { label: string; tone: Tone }
> = {
  INFO: { label: 'For information', tone: 'info' },
  REVIEW: { label: 'Needs review', tone: 'warning' },
  BLOCKS_APPROVAL: { label: 'Must be resolved before approval', tone: 'danger' },
};

export const EXCEPTION_STATUS: Record<
  (typeof ATTENDANCE_EXCEPTION_STATUSES)[number],
  { label: string; tone: Tone }
> = {
  OPEN: { label: 'Open', tone: 'warning' },
  RESOLVED: { label: 'Resolved', tone: 'success' },
  DISMISSED: { label: 'Dismissed', tone: 'neutral' },
};

export const SESSION_STATUS: Record<
  (typeof ATTENDANCE_SESSION_STATUSES)[number],
  { label: string; tone: Tone }
> = {
  OPEN: { label: 'Open (still clocked in)', tone: 'info' },
  CLOSED: { label: 'Closed', tone: 'neutral' },
  UNRESOLVED: { label: 'Unresolved', tone: 'warning' },
};

export const ASSIGNMENT_DAY_STATE: Record<
  (typeof ATTENDANCE_ASSIGNMENT_DAY_STATES)[number],
  { label: string; tone: Tone }
> = {
  PHYSICAL_ONLY: { label: 'Clocked time only', tone: 'neutral' },
  PROVISIONAL: { label: 'Provisional', tone: 'info' },
  FULL: { label: 'Calculated', tone: 'success' },
  UNDERIVABLE: { label: 'Could not be calculated', tone: 'warning' },
};

export const ALLOCATION_ROLE: Record<(typeof ATTENDANCE_ALLOCATION_ROLES)[number], string> = {
  ORIGINAL: 'Own duty',
  COVERAGE: 'Covering a duty',
  UNSCHEDULED: 'Unscheduled time',
  DECIDED: 'Allocated by a decision',
};

export const PRESENCE_FLAG_REASON: Record<
  (typeof ATTENDANCE_PRESENCE_FLAG_REASONS)[number],
  string
> = {
  OUTSIDE_WINDOW: 'outside the confirmation window',
  UNSCHEDULED: 'no matching scheduled duty',
};

// ---------------------------------------------------------------------------------------------
// Derivation state
// ---------------------------------------------------------------------------------------------

export interface DerivationNotice {
  readonly tone: 'info' | 'warning';
  readonly title: string;
  readonly body: string;
}

/**
 * What the reader needs to know about how settled the figures are. Only the fields the API sent
 * are used (`underivableCode` is FULL-only and `null` otherwise). Never an approval or payroll
 * status: `current` means only that no recalculation is pending.
 */
export function derivationNotices(
  derivation: AttendanceDayView['derivation'],
): readonly DerivationNotice[] {
  const notices: DerivationNotice[] = [];
  if (derivation.recomputePending) {
    notices.push(
      derivation.retrying
        ? {
            tone: 'warning',
            title: 'Recalculation is being retried',
            body: 'A recent change has not been processed yet. The figures below are from the last completed calculation and may change. Refresh later.',
          }
        : {
            tone: 'info',
            title: 'Recalculating',
            body: 'A recent change is still being processed. The figures below are from the last completed calculation and may change. Refresh in a moment.',
          },
    );
  }
  switch (derivation.state) {
    case 'UNDERIVABLE':
      notices.push({
        tone: 'warning',
        title: 'This day could not be calculated',
        body: derivation.underivableCode
          ? `The attendance records for this day could not be matched to duties (reason code ${derivation.underivableCode}). Clocked time is shown as recorded.`
          : 'The attendance records for this day could not be matched to duties. Clocked time is shown as recorded.',
      });
      break;
    case 'PHYSICAL_ONLY':
      notices.push({
        tone: 'info',
        title: 'Clocked time only',
        body: 'Clocked time has been recorded, but it has not been matched to duties yet.',
      });
      break;
    case 'PROVISIONAL':
      notices.push({
        tone: 'info',
        title: 'Provisional figures',
        body: 'This day is not complete yet (for example, it is today or a session is still open). Figures may change.',
      });
      break;
    default:
      break;
  }
  return notices;
}

// ---------------------------------------------------------------------------------------------
// Current status ("Clocked in since 08:31")
// ---------------------------------------------------------------------------------------------

export type CurrentStatus =
  | { readonly kind: 'ON_BREAK'; readonly since: string }
  | { readonly kind: 'CLOCKED_IN'; readonly since: string }
  | { readonly kind: 'CLOCKED_OUT'; readonly at: string }
  | { readonly kind: 'NOT_CLOCKED_IN' };

/** The status shown on My Attendance → Today, from the sessions the API returned. */
export function currentStatus(sessions: AttendanceDayView['sessions']): CurrentStatus {
  const open = sessions.filter((s) => s.status === 'OPEN' && s.endAt === null);
  const latestOpen = [...open].sort((a, b) => b.startAt.localeCompare(a.startAt))[0];
  if (latestOpen) {
    const openBreak = latestOpen.breaks
      .filter((b) => b.endAt === null)
      .sort((a, b) => b.startAt.localeCompare(a.startAt))[0];
    return openBreak
      ? { kind: 'ON_BREAK', since: openBreak.startAt }
      : { kind: 'CLOCKED_IN', since: latestOpen.startAt };
  }
  const ended = sessions
    .filter((s): s is typeof s & { endAt: string } => s.endAt !== null)
    .sort((a, b) => b.endAt.localeCompare(a.endAt))[0];
  return ended ? { kind: 'CLOCKED_OUT', at: ended.endAt } : { kind: 'NOT_CLOCKED_IN' };
}

// ---------------------------------------------------------------------------------------------
// Timeline layout
// ---------------------------------------------------------------------------------------------

export interface TimelineRange {
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * The visible window: the earliest start to the latest end of everything shown, widened to whole
 * hours (at least one hour). `null` when there is nothing to place.
 */
export function timelineRange(
  intervals: readonly { readonly startMs: number; readonly endMs: number }[],
): TimelineRange | null {
  const valid = intervals.filter(
    (i) => Number.isFinite(i.startMs) && Number.isFinite(i.endMs) && i.endMs >= i.startMs,
  );
  if (valid.length === 0) return null;
  const start = Math.min(...valid.map((i) => i.startMs));
  const end = Math.max(...valid.map((i) => i.endMs));
  const startMs = Math.floor(start / HOUR) * HOUR;
  let endMs = Math.ceil(end / HOUR) * HOUR;
  if (endMs - startMs < HOUR) endMs = startMs + HOUR;
  return { startMs, endMs };
}

/** Left offset and width (percent of the range), clamped to the range; markers get a minimum. */
export function placeInterval(
  range: TimelineRange,
  startMs: number,
  endMs: number,
  minWidthPct = 0.75,
): { readonly leftPct: number; readonly widthPct: number } {
  const span = range.endMs - range.startMs;
  const clamp = (v: number) => Math.min(Math.max(v, range.startMs), range.endMs);
  const left = ((clamp(startMs) - range.startMs) / span) * 100;
  const right = ((clamp(Math.max(endMs, startMs)) - range.startMs) / span) * 100;
  const width = Math.max(right - left, minWidthPct);
  const leftPct = Math.min(left, 100 - width);
  return { leftPct: round2(Math.max(leftPct, 0)), widthPct: round2(Math.min(width, 100)) };
}

/** Whole-hour tick marks across the range (at most `max`, evenly stepped). */
export function hourTicks(range: TimelineRange, max = 9): readonly number[] {
  const hours = Math.round((range.endMs - range.startMs) / HOUR);
  const step = Math.max(1, Math.ceil(hours / (max - 1)));
  const ticks: number[] = [];
  for (let h = 0; h <= hours; h += step) ticks.push(range.startMs + h * HOUR);
  return ticks;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// ---------------------------------------------------------------------------------------------
// Dates and local times
// ---------------------------------------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WALL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isCalendarDateParam(value: string | null | undefined): value is string {
  if (!value || !DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The UTC offset (minutes) of `timeZone` at an instant. */
export function offsetMinutesAt(instantMs: number, timeZone = ORGANIZATION_TIME_ZONE): number {
  const part = new Intl.DateTimeFormat('en-CA', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(instantMs))
    .find((p) => p.type === 'timeZoneName')?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(part ?? '');
  if (!match) throw new Error('Unsupported time-zone offset format');
  if (!match[1]) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

export type LocalInstant =
  | { readonly ok: true; readonly iso: string }
  | { readonly ok: false; readonly reason: 'INVALID' | 'NONEXISTENT' | 'AMBIGUOUS' };

/**
 * A wall-clock time on a date in the organization's time zone, as an instant with an explicit
 * offset (the API refuses local times). A time skipped by a daylight-saving change does not
 * exist; a time repeated by one is ambiguous. Neither is guessed: the caller asks the person to
 * describe it instead.
 */
export function localInstant(
  date: string,
  time: string,
  timeZone = ORGANIZATION_TIME_ZONE,
): LocalInstant {
  const t = WALL_TIME.exec(time);
  if (!isCalendarDateParam(date) || !t) return { ok: false, reason: 'INVALID' };
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, mo - 1, d, Number(t[1]), Number(t[2]));
  const offsets = new Set([
    offsetMinutesAt(wall - 36 * HOUR, timeZone),
    offsetMinutesAt(wall, timeZone),
    offsetMinutesAt(wall + 36 * HOUR, timeZone),
  ]);
  const matches = [...offsets]
    .map((offset) => ({ offset, instant: wall - offset * MINUTE }))
    .filter(({ offset, instant }) => offsetMinutesAt(instant, timeZone) === offset);
  if (matches.length === 0) return { ok: false, reason: 'NONEXISTENT' };
  if (matches.length > 1) return { ok: false, reason: 'AMBIGUOUS' };
  const { offset } = matches[0]!;
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return { ok: true, iso: `${date}T${t[1]}:${t[2]}:00${sign}${hh}:${mm}` };
}

// ---------------------------------------------------------------------------------------------
// Correction request (employee form)
// ---------------------------------------------------------------------------------------------

/**
 * The kinds an employee can submit from the web. `WRONG_TIME` needs the id of the recorded event,
 * which no self-service read returns (backend dependency), and `WRONG_ASSIGNMENT` is never
 * acceptable (C5), so neither is offered.
 */
export const SELF_CORRECTION_KINDS = ['MISSING_PUNCH', 'OTHER'] as const;
export type SelfCorrectionKind = (typeof SELF_CORRECTION_KINDS)[number];

export const PUNCH_TYPE_LABELS = {
  CLOCK_IN: 'Clock in',
  CLOCK_OUT: 'Clock out',
  BREAK_START: 'Break start',
  BREAK_END: 'Break end',
} as const;
export type PunchType = keyof typeof PUNCH_TYPE_LABELS;

export interface CorrectionInput {
  readonly kind: SelfCorrectionKind;
  readonly punchType: PunchType | '';
  readonly time: string;
  readonly reason: string;
}

export type CorrectionBody =
  | {
      readonly kind: 'MISSING_PUNCH';
      readonly localDate: string;
      readonly reason: string;
      readonly proposed: { readonly type: PunchType; readonly occurredAt: string };
    }
  | {
      readonly kind: 'OTHER';
      readonly localDate: string;
      readonly reason: string;
      readonly proposed: Record<string, never>;
    };

export const REASON_MIN = 5;
export const REASON_MAX = 500;

/**
 * Client-side checks for a helpful message before sending (the API validates again and decides).
 * Returns the request body, or field messages keyed by form field.
 */
export function buildCorrectionRequest(
  localDate: string,
  input: CorrectionInput,
):
  | { readonly ok: true; readonly body: CorrectionBody }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> } {
  const errors: Record<string, string> = {};
  const reason = input.reason.trim();
  if (reason.length < REASON_MIN) {
    errors.reason = `Describe what is wrong in at least ${REASON_MIN} characters.`;
  } else if (reason.length > REASON_MAX) {
    errors.reason = `Use at most ${REASON_MAX} characters.`;
  }
  if (input.kind === 'OTHER') {
    return Object.keys(errors).length > 0
      ? { ok: false, errors }
      : { ok: true, body: { kind: 'OTHER', localDate, reason, proposed: {} } };
  }
  if (!input.punchType) errors.punchType = 'Choose which punch is missing.';
  let occurredAt: string | null = null;
  if (!input.time) {
    errors.time = 'Enter the time of the missing punch.';
  } else {
    const instant = localInstant(localDate, input.time);
    if (instant.ok) occurredAt = instant.iso;
    else if (instant.reason === 'NONEXISTENT') {
      errors.time =
        'This time does not exist on this date because of the clock change. Choose "Something else" and describe it.';
    } else if (instant.reason === 'AMBIGUOUS') {
      errors.time =
        'This time happens twice on this date because of the clock change. Choose "Something else" and describe it.';
    } else errors.time = 'Enter a time as hours and minutes.';
  }
  if (Object.keys(errors).length > 0 || !occurredAt || !input.punchType) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    body: {
      kind: 'MISSING_PUNCH',
      localDate,
      reason,
      proposed: { type: input.punchType, occurredAt },
    },
  };
}
