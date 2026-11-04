import { describe, expect, it } from 'vitest';
import { effectivePhase, fromDbDate, localDate, toDbDate } from './local-date.js';

const TORONTO = 'America/Toronto';

describe('localDate (organization time zone)', () => {
  it('uses the Toronto calendar day, not the UTC day, around midnight', () => {
    // 03:59 UTC on 5 Nov is still 4 Nov (22:59 EST) in Toronto; 05:00 UTC is 5 Nov.
    expect(localDate(new Date('2026-11-05T03:59:00Z'), TORONTO)).toBe('2026-11-04');
    expect(localDate(new Date('2026-11-05T05:00:00Z'), TORONTO)).toBe('2026-11-05');
  });

  it('is unaffected by daylight-saving transitions (23- and 25-hour days)', () => {
    // Spring forward: 8 Mar 2026 02:00 local. Fall back: 1 Nov 2026 02:00 local.
    expect(localDate(new Date('2026-03-08T04:59:00Z'), TORONTO)).toBe('2026-03-07');
    expect(localDate(new Date('2026-03-08T05:00:00Z'), TORONTO)).toBe('2026-03-08');
    expect(localDate(new Date('2026-03-09T03:59:00Z'), TORONTO)).toBe('2026-03-08');
    expect(localDate(new Date('2026-11-01T03:59:00Z'), TORONTO)).toBe('2026-10-31');
    expect(localDate(new Date('2026-11-01T04:00:00Z'), TORONTO)).toBe('2026-11-01');
    expect(localDate(new Date('2026-11-02T04:59:00Z'), TORONTO)).toBe('2026-11-01');
    expect(localDate(new Date('2026-11-02T05:00:00Z'), TORONTO)).toBe('2026-11-02');
  });

  it('round-trips database dates', () => {
    expect(fromDbDate(toDbDate('2026-02-28'))).toBe('2026-02-28');
  });
});

describe('effectivePhase (inclusive end)', () => {
  it('derives upcoming, current and ended from the dates', () => {
    expect(effectivePhase('2026-12-01', null, '2026-11-04')).toBe('UPCOMING');
    expect(effectivePhase('2026-11-04', null, '2026-11-04')).toBe('CURRENT');
    expect(effectivePhase('2026-01-01', '2026-11-04', '2026-11-04')).toBe('CURRENT');
    expect(effectivePhase('2026-01-01', '2026-11-03', '2026-11-04')).toBe('ENDED');
  });
});
