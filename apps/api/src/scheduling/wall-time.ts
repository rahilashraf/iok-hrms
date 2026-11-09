/**
 * Wall-time conversion for scheduling (Phase 3, Batch 3.1A; ARCHITECTURE §3, decisions S4–S6).
 *
 * Pure functions built on the platform `Intl` time-zone database (approved choice P5): no
 * third-party time-zone library. Inputs are always a local date and a wall time in the
 * organization's zone (America/Toronto, P47); clients never supply offsets or instants.
 *
 * Rules (S5):
 * - a normal wall time maps to its unique instant;
 * - a NONEXISTENT wall time (spring forward, e.g. 02:30 on the March change) is moved forward by
 *   the gap: it is read with the offset in force before the change (02:30 → 03:30 EDT), flagged
 *   `DST_SHIFTED`;
 * - an AMBIGUOUS wall time (fall back, e.g. 01:30 on the November change) resolves to the FIRST
 *   instant (EDT, before the change), flagged `DST_AMBIGUOUS_RESOLVED`;
 * - durations are end instant − start instant; when that differs from the nominal wall-clock
 *   duration the duty is flagged `DST_DURATION_CHANGED`;
 * - attribution date = the local date of the start (S6); a duty lasts at most 24 hours (S4).
 */

export type DstFlag = 'DST_SHIFTED' | 'DST_AMBIGUOUS_RESOLVED' | 'DST_DURATION_CHANGED';

export const DST_FLAGS: readonly DstFlag[] = [
  'DST_SHIFTED',
  'DST_AMBIGUOUS_RESOLVED',
  'DST_DURATION_CHANGED',
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** S4: a single occurrence lasts at most 24 hours. */
export const MAX_DURATION_MS = DAY;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

interface WallFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const partFormatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = partFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partFormatters.set(timeZone, f);
  }
  return f;
}

/** The local wall fields of `instantMs` in `timeZone` (seconds ignored: inputs are minutes). */
function wallAt(instantMs: number, timeZone: string): WallFields {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? NaN);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
  };
}

/** The zone's UTC offset (ms, local − UTC) at `instantMs`. */
function offsetAt(instantMs: number, timeZone: string): number {
  const w = wallAt(instantMs, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  const truncated = instantMs - (((instantMs % MINUTE) + MINUTE) % MINUTE);
  return asUtc - truncated;
}

function parseDate(value: string): { year: number; month: number; day: number } {
  const m = DATE_RE.exec(value);
  if (!m) throw new RangeError(`Invalid local date: ${value}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid local date: ${value}`);
  }
  return { year, month, day };
}

function parseTime(value: string): { hour: number; minute: number } {
  const m = TIME_RE.exec(value);
  if (!m) throw new RangeError(`Invalid wall time: ${value}`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** `YYYY-MM-DD` plus `days` (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  const { year, month, day } = parseDate(date);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** ISO weekday (1 = Monday … 7 = Sunday) of a local date. */
export function isoWeekday(date: string): number {
  const { year, month, day } = parseDate(date);
  const js = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return js === 0 ? 7 : js;
}

/** Whole days from `a` to `b` (b − a). */
export function daysBetween(a: string, b: string): number {
  const pa = parseDate(a);
  const pb = parseDate(b);
  return Math.round(
    (Date.UTC(pb.year, pb.month - 1, pb.day) - Date.UTC(pa.year, pa.month - 1, pa.day)) / DAY,
  );
}

export interface ResolvedInstant {
  /** The instant (UTC milliseconds). */
  readonly instant: number;
  /** Set when the wall time did not exist or was ambiguous. */
  readonly flag: 'DST_SHIFTED' | 'DST_AMBIGUOUS_RESOLVED' | null;
}

/**
 * The instant of a local wall time in `timeZone`, by the S5 rules. Every candidate offset in
 * force within a day of the wall time is tried; matches are the instants whose local fields
 * equal the input (two in a fold, none in a gap).
 */
export function resolveWallTime(date: string, time: string, timeZone: string): ResolvedInstant {
  const d = parseDate(date);
  const t = parseTime(time);
  const naive = Date.UTC(d.year, d.month - 1, d.day, t.hour, t.minute);
  const offsets = [
    ...new Set([
      offsetAt(naive - DAY, timeZone),
      offsetAt(naive, timeZone),
      offsetAt(naive + DAY, timeZone),
    ]),
  ];
  const matches = offsets
    .map((o) => naive - o)
    .filter((candidate) => {
      const w = wallAt(candidate, timeZone);
      return (
        w.year === d.year &&
        w.month === d.month &&
        w.day === d.day &&
        w.hour === t.hour &&
        w.minute === t.minute
      );
    })
    .sort((a, b) => a - b);
  const unique = [...new Set(matches)];
  if (unique.length === 1) return { instant: unique[0] as number, flag: null };
  if (unique.length > 1) return { instant: unique[0] as number, flag: 'DST_AMBIGUOUS_RESOLVED' };
  // Gap: read the wall time with the offset in force BEFORE the change (moves it forward).
  const before = offsetAt(naive - DAY, timeZone);
  return { instant: naive - before, flag: 'DST_SHIFTED' };
}

export interface DutyInput {
  /** The local date the duty starts on (its attribution date, S6). */
  readonly localDate: string;
  readonly localStartTime: string;
  readonly localEndTime: string;
  /** 0: ends the same local day; 1: ends the next local day (overnight). */
  readonly endDayOffset: 0 | 1;
}

export interface ResolvedDuty {
  readonly startAt: Date;
  readonly endAt: Date;
  /** = the input local date (attribution, S6). */
  readonly localDate: string;
  readonly dstFlags: DstFlag[];
  readonly durationMs: number;
}

export type DutyProblem =
  'END_NOT_AFTER_START' | 'LONGER_THAN_24_HOURS' | 'OVERNIGHT_REQUIRED' | 'INVALID_INPUT';

export class DutyTimeError extends Error {
  constructor(readonly problem: DutyProblem) {
    super(problem);
    this.name = 'DutyTimeError';
  }
}

/** Nominal (wall-clock) duration in minutes. */
function wallMinutes(start: string, end: string, endDayOffset: 0 | 1): number {
  const s = parseTime(start);
  const e = parseTime(end);
  return e.hour * 60 + e.minute + endDayOffset * 1440 - (s.hour * 60 + s.minute);
}

/**
 * Converts one duty's local fields to instants (S4–S6). Throws {@link DutyTimeError} when the
 * duty is not a valid interval of at most 24 hours. Same-day duties need end > start on the
 * wall clock; an end at or before the start needs `endDayOffset = 1` (overnight).
 */
export function resolveDuty(input: DutyInput, timeZone: string): ResolvedDuty {
  let nominal: number;
  try {
    parseDate(input.localDate);
    nominal = wallMinutes(input.localStartTime, input.localEndTime, input.endDayOffset);
  } catch {
    throw new DutyTimeError('INVALID_INPUT');
  }
  if (input.endDayOffset === 0 && nominal <= 0) throw new DutyTimeError('OVERNIGHT_REQUIRED');
  const start = resolveWallTime(input.localDate, input.localStartTime, timeZone);
  const endDate = input.endDayOffset === 1 ? addDays(input.localDate, 1) : input.localDate;
  const end = resolveWallTime(endDate, input.localEndTime, timeZone);
  const durationMs = end.instant - start.instant;
  if (durationMs <= 0) throw new DutyTimeError('END_NOT_AFTER_START');
  if (durationMs > MAX_DURATION_MS) throw new DutyTimeError('LONGER_THAN_24_HOURS');
  const flags = new Set<DstFlag>();
  if (start.flag) flags.add(start.flag);
  if (end.flag) flags.add(end.flag);
  if (durationMs !== nominal * MINUTE) flags.add('DST_DURATION_CHANGED');
  return {
    startAt: new Date(start.instant),
    endAt: new Date(end.instant),
    localDate: input.localDate,
    dstFlags: DST_FLAGS.filter((f) => flags.has(f)),
    durationMs,
  };
}
