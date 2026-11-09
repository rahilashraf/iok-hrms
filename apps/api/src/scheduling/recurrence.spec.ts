import { describe, expect, it } from 'vitest';
import {
  expandRule,
  matchesPattern,
  ruleProblems,
  weekStart,
  type WeeklyRule,
} from './recurrence.js';
import { addDays, isoWeekday } from './wall-time.js';

const rule = (over: Partial<WeeklyRule> = {}): WeeklyRule => ({
  weekdays: [1, 2, 3, 4, 5],
  intervalWeeks: 1,
  anchorDate: '2026-11-02',
  startDate: '2026-11-02',
  endDate: null,
  ...over,
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('weekly recurrence (S2)', () => {
  it('SA1: Monday–Friday produces exactly the weekdays between start and the horizon', () => {
    const dates = expandRule(rule(), '2026-11-02', '2026-11-15');
    expect(dates).toEqual([
      '2026-11-02',
      '2026-11-03',
      '2026-11-04',
      '2026-11-05',
      '2026-11-06',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
    ]);
  });

  it('SA2: every second Saturday counts from the anchor week', () => {
    const r = rule({
      weekdays: [6],
      intervalWeeks: 2,
      anchorDate: '2026-11-07',
      startDate: '2026-11-01',
    });
    expect(expandRule(r, '2026-11-01', '2026-12-31')).toEqual([
      '2026-11-07',
      '2026-11-21',
      '2026-12-05',
      '2026-12-19',
    ]);
    // Moving the anchor one week shifts the series.
    const shifted = { ...r, anchorDate: '2026-11-14' };
    expect(expandRule(shifted, '2026-11-01', '2026-12-31')).toEqual([
      '2026-11-14',
      '2026-11-28',
      '2026-12-12',
      '2026-12-26',
    ]);
  });

  it('clips to the start and end dates and handles empty ranges', () => {
    const r = rule({ startDate: '2026-11-04', endDate: '2026-11-10' });
    expect(expandRule(r, '2026-11-01', '2026-11-30')).toEqual([
      '2026-11-04',
      '2026-11-05',
      '2026-11-06',
      '2026-11-09',
      '2026-11-10',
    ]);
    expect(expandRule(r, '2026-12-01', '2026-12-31')).toEqual([]);
    expect(expandRule(r, '2026-11-10', '2026-11-09')).toEqual([]);
  });

  it('crosses year ends, leap days and daylight-saving changes as plain calendar dates', () => {
    const r = rule({ weekdays: [7], startDate: '2027-12-20', anchorDate: '2027-12-20' });
    expect(expandRule(r, '2027-12-20', '2028-01-10')).toEqual([
      '2027-12-26',
      '2028-01-02',
      '2028-01-09',
    ]);
    const leap = rule({ weekdays: [2], startDate: '2028-02-01', anchorDate: '2028-02-01' });
    expect(expandRule(leap, '2028-02-27', '2028-03-01')).toContain('2028-02-29');
    // The spring change (Sunday 2026-03-08) is just a date.
    expect(
      expandRule(
        rule({ weekdays: [7], startDate: '2026-03-01', anchorDate: '2026-03-01' }),
        '2026-03-01',
        '2026-03-15',
      ),
    ).toEqual(['2026-03-01', '2026-03-08', '2026-03-15']);
  });

  it('anchors before or after the start work alike (modulo, including negative weeks)', () => {
    const before = rule({
      weekdays: [3],
      intervalWeeks: 3,
      anchorDate: '2026-01-07',
      startDate: '2026-11-01',
    });
    const dates = expandRule(before, '2026-11-01', '2027-01-31');
    for (const d of dates) {
      const weeks = Math.round(
        (Date.parse(weekStart(d)) - Date.parse(weekStart('2026-01-07'))) / (7 * 86_400_000),
      );
      expect(weeks % 3).toBe(0);
    }
    const after = rule({
      weekdays: [3],
      intervalWeeks: 2,
      anchorDate: '2027-01-06',
      startDate: '2026-11-01',
    });
    expect(matchesPattern(after, '2026-12-23')).toBe(true);
    expect(matchesPattern(after, '2026-12-30')).toBe(false);
  });

  it('property: output is ascending, unique, within bounds and matches weekday and interval', () => {
    const next = rng(7);
    for (let i = 0; i < 400; i++) {
      const weekdays = [
        ...new Set(
          Array.from({ length: 1 + Math.floor(next() * 7) }, () => 1 + Math.floor(next() * 7)),
        ),
      ];
      const intervalWeeks = 1 + Math.floor(next() * 4);
      const startDate = addDays('2026-01-01', Math.floor(next() * 1500));
      const endDate = next() < 0.5 ? null : addDays(startDate, Math.floor(next() * 200));
      const anchorDate = addDays(startDate, Math.floor(next() * 60) - 30);
      const r: WeeklyRule = { weekdays, intervalWeeks, anchorDate, startDate, endDate };
      const from = addDays(startDate, Math.floor(next() * 40) - 20);
      const to = addDays(from, Math.floor(next() * 120));
      const out = expandRule(r, from, to);
      expect([...out].sort()).toEqual(out);
      expect(new Set(out).size).toBe(out.length);
      for (const d of out) {
        expect(d >= startDate && d >= from && d <= to).toBe(true);
        if (endDate) expect(d <= endDate).toBe(true);
        expect(weekdays).toContain(isoWeekday(d));
        expect(matchesPattern(r, d)).toBe(true);
      }
      // Completeness: every day in range that matches is present.
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const inRule = d >= startDate && (endDate === null || d <= endDate);
        expect(out.includes(d)).toBe(inRule && matchesPattern(r, d));
      }
    }
  });

  it('reports malformed rules', () => {
    expect(ruleProblems(rule({ weekdays: [] }))).toContain('weekdays must not be empty');
    expect(ruleProblems(rule({ weekdays: [1, 1] }))).toContain('weekdays repeat');
    expect(ruleProblems(rule({ weekdays: [8] }))).toContain('weekdays must be 1–7');
    expect(ruleProblems(rule({ intervalWeeks: 5 }))).toContain('intervalWeeks must be 1–4');
    expect(ruleProblems(rule({ endDate: '2026-11-01' }))).toContain(
      'endDate must not be before startDate',
    );
    expect(ruleProblems(rule())).toEqual([]);
  });
});
