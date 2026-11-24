import { describe, expect, it } from 'vitest';
import { canonicalJson, derivationHash } from './canonical-hash.js';
import {
  type Interval,
  boundaries,
  cut,
  intersect,
  measure,
  normalize,
  subtract,
  union,
  wholeMinutes,
} from './intervals.js';

const i = (start: number, end: number): Interval => ({ start, end });

/** A tiny deterministic generator (no Math.random: reproducible property runs). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function randomSet(r: () => number, n = 6): Interval[] {
  const out: Interval[] = [];
  for (let k = 0; k < n; k++) {
    const a = Math.floor(r() * 100);
    out.push(i(a, a + Math.floor(r() * 30)));
  }
  return out;
}
/** Reference measure by sampling every unit point (the half-open definition). */
function covered(set: readonly Interval[], t: number) {
  return set.some((x) => x.start <= t && t < x.end);
}
function brute(f: (t: number) => boolean) {
  let n = 0;
  for (let t = -5; t < 200; t++) if (f(t)) n++;
  return n;
}

describe('canonical half-open interval arithmetic (Batch 4.5A)', () => {
  it('normalizes: sorted, empty dropped, overlapping and adjacent merged', () => {
    expect(normalize([i(5, 7), i(0, 2), i(2, 3), i(9, 9), i(6, 8)])).toEqual([i(0, 3), i(5, 8)]);
  });

  it('adjacent half-open intervals do not overlap (no double counting at the boundary)', () => {
    expect(measure(intersect([i(0, 10)], [i(10, 20)]))).toBe(0);
    expect(measure(union([i(0, 10)], [i(10, 20)]))).toBe(20);
  });

  it('the canonical School/Hifdh arithmetic: union 7 h, sum 9 h, intersection 2 h', () => {
    const h = 3_600_000;
    const school = i(8.5 * h, 15.5 * h);
    const hifdh = i(11 * h, 13 * h);
    expect(measure([school, hifdh])).toBe(7 * h);
    expect(measure([school]) + measure([hifdh])).toBe(9 * h);
    expect(measure(intersect([school], [hifdh]))).toBe(2 * h);
    // An unpaid break 12:00–12:30 subtracted once from the union, and once from each attribution.
    const brk = [i(12 * h, 12.5 * h)];
    expect(measure(subtract([school, hifdh], brk))).toBe(6.5 * h);
    expect(measure(subtract([school], brk))).toBe(6.5 * h);
    expect(measure(subtract([hifdh], brk))).toBe(1.5 * h);
  });

  it('multiple breaks, partial releases and boundary-spanning pieces subtract exactly', () => {
    expect(subtract([i(0, 100)], [i(10, 20), i(15, 30), i(90, 120), i(-5, 2)])).toEqual([
      i(2, 10),
      i(30, 90),
    ]);
    expect(subtract([i(0, 10), i(20, 30)], [i(5, 25)])).toEqual([i(0, 5), i(25, 30)]);
    expect(subtract([i(0, 10)], [])).toEqual([i(0, 10)]);
    expect(subtract([], [i(0, 10)])).toEqual([]);
  });

  it('property: measure, union, intersection and subtraction agree with point sampling (500 random cases)', () => {
    const r = rng(45);
    for (let n = 0; n < 500; n++) {
      const a = randomSet(r);
      const b = randomSet(r);
      expect(measure(a)).toBe(brute((t) => covered(a, t)));
      expect(measure(union(a, b))).toBe(brute((t) => covered(a, t) || covered(b, t)));
      expect(measure(intersect(a, b))).toBe(brute((t) => covered(a, t) && covered(b, t)));
      expect(measure(subtract(a, b))).toBe(brute((t) => covered(a, t) && !covered(b, t)));
      // Inclusion–exclusion: |A ∪ B| = |A| + |B| − |A ∩ B|.
      expect(measure(union(a, b))).toBe(measure(a) + measure(b) - measure(intersect(a, b)));
      // Results are canonical.
      for (const s of [union(a, b), intersect(a, b), subtract(a, b)])
        expect(normalize(s)).toEqual(s);
    }
  });

  it('cut splits only at interior boundaries; boundaries are distinct and sorted', () => {
    expect(cut(i(0, 10), [0, 3, 3, 10, 12, 7])).toEqual([i(0, 3), i(3, 7), i(7, 10)]);
    expect(boundaries([i(5, 9), i(0, 5)], [7, 5])).toEqual([0, 5, 7, 9]);
  });

  it('rejects non-integer bounds and never rounds: minutes come from the union measure', () => {
    expect(wholeMinutes(119_999)).toBe(1);
    // Two 90-second pieces are 3 minutes together, never 1 + 1.
    expect(wholeMinutes(measure([i(0, 90_000), i(200_000, 290_000)]))).toBe(3);
  });
});

describe('canonical derivation hash (IOK-ATT-DERIV-1)', () => {
  it('sorts object keys, keeps array order, refuses non-integer numbers', () => {
    expect(canonicalJson({ b: 1, a: [2, 1], c: null })).toBe('{"a":[2,1],"b":1,"c":null}');
    expect(() => canonicalJson({ x: 1.5 })).toThrow(/safe integers/);
    expect(derivationHash({ b: 1, a: 2 }).equals(derivationHash({ a: 2, b: 1 }))).toBe(true);
    expect(derivationHash({ a: 2 }).equals(derivationHash({ a: 3 }))).toBe(false);
    expect(derivationHash({ a: [1, 2] }).equals(derivationHash({ a: [2, 1] }))).toBe(false);
  });
});
