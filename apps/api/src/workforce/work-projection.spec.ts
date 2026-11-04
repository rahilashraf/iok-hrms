import { describe, expect, it } from 'vitest';
import { localDate } from '../common/local-date.js';
import { phaseOf } from './work-projection.js';

const TORONTO = 'America/Toronto';

describe('derived phase (D5: Toronto calendar dates, inclusive end)', () => {
  it('derives UPCOMING, CURRENT and ENDED, with an inclusive end date', () => {
    expect(phaseOf('ACTIVE', '2026-11-07', null, '2026-11-06')).toBe('UPCOMING');
    expect(phaseOf('ACTIVE', '2026-11-06', null, '2026-11-06')).toBe('CURRENT');
    expect(phaseOf('ACTIVE', '2026-01-01', '2026-11-06', '2026-11-06')).toBe('CURRENT');
    expect(phaseOf('ACTIVE', '2026-01-01', '2026-11-05', '2026-11-06')).toBe('ENDED');
    expect(phaseOf('ACTIVE', '2026-11-06', '2026-11-06', '2026-11-06')).toBe('CURRENT');
  });

  it('never reports a cancelled record as current', () => {
    expect(phaseOf('CANCELLED', '2026-01-01', null, '2026-11-06')).toBeNull();
  });

  it('handles leap days', () => {
    expect(phaseOf('ACTIVE', '2028-02-29', '2028-02-29', '2028-02-29')).toBe('CURRENT');
    expect(phaseOf('ACTIVE', '2028-02-29', '2028-02-29', '2028-03-01')).toBe('ENDED');
    expect(phaseOf('ACTIVE', '2028-03-01', null, '2028-02-29')).toBe('UPCOMING');
  });

  it('uses the Toronto date around midnight and both daylight-saving changes', () => {
    const at = (iso: string) => localDate(new Date(iso), TORONTO);
    // 23:59:59 EST on 5 Nov is still the 5th; one second later it is the 6th.
    expect(phaseOf('ACTIVE', '2026-11-06', null, at('2026-11-06T04:59:59Z'))).toBe('UPCOMING');
    expect(phaseOf('ACTIVE', '2026-11-06', null, at('2026-11-06T05:00:00Z'))).toBe('CURRENT');
    // Spring forward (8 Mar 2026): the local day is 23 hours long; the end date still counts whole.
    expect(phaseOf('ACTIVE', '2026-03-01', '2026-03-08', at('2026-03-09T03:59:59Z'))).toBe(
      'CURRENT',
    );
    expect(phaseOf('ACTIVE', '2026-03-01', '2026-03-08', at('2026-03-09T04:00:00Z'))).toBe('ENDED');
    // Fall back (1 Nov 2026): a 25-hour local day.
    expect(phaseOf('ACTIVE', '2026-10-01', '2026-11-01', at('2026-11-02T04:59:59Z'))).toBe(
      'CURRENT',
    );
    expect(phaseOf('ACTIVE', '2026-10-01', '2026-11-01', at('2026-11-02T05:00:00Z'))).toBe('ENDED');
  });
});
