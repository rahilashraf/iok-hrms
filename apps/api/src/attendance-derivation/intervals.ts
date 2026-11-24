/**
 * Batch 4.5A: canonical interval arithmetic for the attendance derivation (ARCHITECTURE §5, §7).
 *
 * Every interval is half-open `[start, end)` over integer epoch milliseconds (the precision of
 * the stored instants, `timestamptz(3)`). Durations are differences of actual instants, so an
 * overnight or daylight-saving interval measures its real length; nothing here knows about local
 * time, and nothing is ever rounded. Totals are always the measure of a **set** (a union),
 * never a sum of possibly overlapping durations, so a physical instant is counted once.
 *
 * A normalized set is sorted, has no empty intervals, and merges intervals that overlap or touch
 * (adjacent `[a, b)` and `[b, c)` become `[a, c)`: the set is the same, only its representation
 * changes).
 */

export interface Interval {
  readonly start: number;
  readonly end: number;
}

/** An interval set in canonical form (see the module comment). */
export type IntervalSet = readonly Interval[];

export function interval(start: number, end: number): Interval {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new RangeError('interval bounds must be integer milliseconds');
  }
  return { start, end };
}

/** The canonical form of any list of intervals (empty ones dropped). */
export function normalize(items: readonly Interval[]): IntervalSet {
  const sorted = items
    .filter((i) => i.end > i.start)
    .map((i) => ({ start: i.start, end: i.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) {
      if (i.end > last.end) out[out.length - 1] = { start: last.start, end: i.end };
    } else {
      out.push(i);
    }
  }
  return out;
}

export function union(...sets: readonly (readonly Interval[])[]): IntervalSet {
  return normalize(sets.flat());
}

/** A ∩ B (both normalized or not; the result is normalized). */
export function intersect(a: readonly Interval[], b: readonly Interval[]): IntervalSet {
  const x = normalize(a);
  const y = normalize(b);
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    const p = x[i]!;
    const q = y[j]!;
    const start = Math.max(p.start, q.start);
    const end = Math.min(p.end, q.end);
    if (end > start) out.push({ start, end });
    if (p.end < q.end) i++;
    else j++;
  }
  return normalize(out);
}

/** A − B. */
export function subtract(a: readonly Interval[], b: readonly Interval[]): IntervalSet {
  const x = normalize(a);
  const y = normalize(b);
  const out: Interval[] = [];
  let j = 0;
  for (const p of x) {
    let cursor = p.start;
    while (j < y.length && y[j]!.end <= cursor) j++;
    let k = j;
    while (k < y.length && y[k]!.start < p.end) {
      const q = y[k]!;
      if (q.start > cursor) out.push({ start: cursor, end: Math.min(q.start, p.end) });
      cursor = Math.max(cursor, q.end);
      if (cursor >= p.end) break;
      k++;
    }
    if (cursor < p.end) out.push({ start: cursor, end: p.end });
  }
  return normalize(out);
}

/** The measure (total length in milliseconds) of the set: overlapping parts count once. */
export function measure(a: readonly Interval[]): number {
  return normalize(a).reduce((sum, i) => sum + (i.end - i.start), 0);
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Every distinct boundary of the intervals, ascending (for elementary decompositions). */
export function boundaries(items: readonly Interval[], extra: readonly number[] = []): number[] {
  return [...new Set([...items.flatMap((i) => [i.start, i.end]), ...extra])].sort((a, b) => a - b);
}

/**
 * Cut `i` at every boundary strictly inside it: the elementary pieces over which any property
 * that changes only at those boundaries is constant.
 */
export function cut(i: Interval, points: readonly number[]): Interval[] {
  const inner = [...new Set(points.filter((p) => p > i.start && p < i.end))].sort((a, b) => a - b);
  const edges = [i.start, ...inner, i.end];
  const out: Interval[] = [];
  for (let k = 0; k + 1 < edges.length; k++) out.push({ start: edges[k]!, end: edges[k + 1]! });
  return out;
}

/** Whole minutes of a millisecond measure, floored (for minute outputs derived from the union). */
export function wholeMinutes(ms: number): number {
  return Math.floor(ms / 60_000);
}
