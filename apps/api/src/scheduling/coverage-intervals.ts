import { addDays, resolveWallTime } from './wall-time.js';

/**
 * Batch 3.4B: pure interval arithmetic and local-time placement for coverage (R12.3; P34B-1).
 * Intervals are half-open `[start, end)` instants in milliseconds. Unit-tested in
 * `coverage-intervals.spec.ts`.
 */
export interface Interval {
  readonly start: number;
  readonly end: number;
}

/** Sorted, merged union (touching intervals merge). */
export function union(items: readonly Interval[]): Interval[] {
  const sorted = items.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) {
      out[out.length - 1] = { start: last.start, end: Math.max(last.end, i.end) };
    } else {
      out.push({ start: i.start, end: i.end });
    }
  }
  return out;
}

/** `base − ⋃ minus`, as sorted disjoint intervals. */
export function subtract(base: readonly Interval[], minus: readonly Interval[]): Interval[] {
  const cut = union(minus);
  const out: Interval[] = [];
  for (const b of union(base)) {
    let cursor = b.start;
    for (const m of cut) {
      if (m.end <= cursor || m.start >= b.end) continue;
      if (m.start > cursor) out.push({ start: cursor, end: m.start });
      cursor = Math.max(cursor, m.end);
      if (cursor >= b.end) break;
    }
    if (cursor < b.end) out.push({ start: cursor, end: b.end });
  }
  return out;
}

/** R12.2 fill status of a released interval given the confirmed coverage. */
export function fillStatus(
  released: readonly Interval[],
  confirmed: readonly Interval[],
): 'OPEN' | 'PARTIALLY_COVERED' | 'COVERED' {
  const remaining = subtract(released, confirmed);
  const total = union(released).reduce((n, i) => n + (i.end - i.start), 0);
  const left = remaining.reduce((n, i) => n + (i.end - i.start), 0);
  if (left === 0) return 'COVERED';
  return left === total ? 'OPEN' : 'PARTIALLY_COVERED';
}

/**
 * Places a local wall-time sub-interval inside a duty: the start is the first instant at
 * `startTime` (on the duty's date or the next one) within `[dutyStart, dutyEnd)`, the end the
 * first instant at `endTime` after the start and at most `dutyEnd`. `null` when it does not fit.
 * (DST: wall times resolve by the S5 rules, so a fold uses its first instance.)
 */
export function placeWithinDuty(
  duty: { localDate: string; startAt: Date; endAt: Date },
  startTime: string,
  endTime: string,
  timeZone: string,
): Interval | null {
  const dates = [duty.localDate, addDays(duty.localDate, 1)];
  const ds = duty.startAt.getTime();
  const de = duty.endAt.getTime();
  const starts = dates
    .map((d) => resolveWallTime(d, startTime, timeZone).instant)
    .filter((t) => t >= ds && t < de)
    .sort((a, b) => a - b);
  const start = starts[0];
  if (start === undefined) return null;
  const ends = dates
    .map((d) => resolveWallTime(d, endTime, timeZone).instant)
    .filter((t) => t > start && t <= de)
    .sort((a, b) => a - b);
  const end = ends[0];
  if (end === undefined) return null;
  return { start, end };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The local wall time (`HH:MM`) of an instant in `timeZone`. */
export function localTimeOf(instant: Date | number, timeZone: string): string {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(typeof instant === 'number' ? instant : instant.getTime());
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hour}:${minute}`;
}
