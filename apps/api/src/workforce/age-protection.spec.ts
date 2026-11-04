import { describe, expect, it } from 'vitest';
import { localDate } from '../common/local-date.js';
import { hasAgeConflict, isAgeProtected, majorityThreshold } from './age-protection.js';

const TORONTO = 'America/Toronto';

describe('effective age protection (P7, P39)', () => {
  it('protects KNOWN_MINOR and UNKNOWN whatever the date of birth says', () => {
    for (const dob of [null, '1980-01-01', '2015-06-01']) {
      expect(isAgeProtected('KNOWN_MINOR', dob, '2026-11-06')).toBe(true);
      expect(isAgeProtected('UNKNOWN', dob, '2026-11-06')).toBe(true);
    }
  });

  it('a missing date of birth never makes anyone an adult except an explicit KNOWN_ADULT', () => {
    expect(isAgeProtected('KNOWN_ADULT', null, '2026-11-06')).toBe(false);
    expect(isAgeProtected(null, null, '2026-11-06')).toBe(true);
  });

  it('resolves a contradiction protectively and flags it', () => {
    expect(isAgeProtected('KNOWN_ADULT', '2012-03-04', '2026-11-06')).toBe(true);
    expect(hasAgeConflict('KNOWN_ADULT', '2012-03-04', '2026-11-06')).toBe(true);
    expect(hasAgeConflict('KNOWN_MINOR', '1990-01-01', '2026-11-06')).toBe(true);
    expect(hasAgeConflict('KNOWN_ADULT', '1990-01-01', '2026-11-06')).toBe(false);
    expect(hasAgeConflict('UNKNOWN', '1990-01-01', '2026-11-06')).toBe(false);
  });

  it('turns 18 on the 18th birthday, not a day earlier', () => {
    expect(isAgeProtected('KNOWN_ADULT', '2008-11-06', '2026-11-05')).toBe(true);
    expect(isAgeProtected('KNOWN_ADULT', '2008-11-06', '2026-11-06')).toBe(false);
  });

  it('a 29 February birth becomes adult on 1 March in a common year (the later date)', () => {
    expect(majorityThreshold('2026-02-28')).toBe('2008-02-28');
    expect(isAgeProtected('KNOWN_ADULT', '2008-02-29', '2026-02-28')).toBe(true);
    expect(isAgeProtected('KNOWN_ADULT', '2008-02-29', '2026-03-01')).toBe(false);
    expect(majorityThreshold('2028-02-29')).toBe('2010-02-28');
  });

  it('uses the Toronto calendar date at midnight and across DST changes', () => {
    // 04:59 UTC on 6 Nov 2026 is still 5 Nov (23:59 EST) in Toronto; 05:00 UTC is 6 Nov.
    const before = localDate(new Date('2026-11-06T04:59:59Z'), TORONTO);
    const after = localDate(new Date('2026-11-06T05:00:00Z'), TORONTO);
    expect([before, after]).toEqual(['2026-11-05', '2026-11-06']);
    expect(isAgeProtected('KNOWN_ADULT', '2008-11-06', before)).toBe(true);
    expect(isAgeProtected('KNOWN_ADULT', '2008-11-06', after)).toBe(false);
    // Spring forward (8 Mar 2026, 02:00 EST → 03:00 EDT) and fall back (1 Nov 2026).
    expect(localDate(new Date('2026-03-08T04:59:59Z'), TORONTO)).toBe('2026-03-07');
    expect(localDate(new Date('2026-03-08T05:00:00Z'), TORONTO)).toBe('2026-03-08');
    expect(localDate(new Date('2026-03-09T03:59:59Z'), TORONTO)).toBe('2026-03-08');
    expect(localDate(new Date('2026-03-09T04:00:00Z'), TORONTO)).toBe('2026-03-09');
    expect(localDate(new Date('2026-11-01T03:59:59Z'), TORONTO)).toBe('2026-10-31');
    expect(localDate(new Date('2026-11-02T04:59:59Z'), TORONTO)).toBe('2026-11-01');
    expect(localDate(new Date('2026-11-02T05:00:00Z'), TORONTO)).toBe('2026-11-02');
  });
});
