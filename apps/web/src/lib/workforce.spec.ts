import { describe, expect, it } from 'vitest';
import { ApiError } from './api-client';
import {
  addCalendarDays,
  fieldErrorsOf,
  formatPeriod,
  isCalendarDate,
  queryString,
} from './workforce';

describe('workforce calendar dates (D5)', () => {
  it('validates real calendar dates only', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2026-02-29')).toBe(false);
    expect(isCalendarDate('2026-2-1')).toBe(false);
    expect(isCalendarDate('')).toBe(false);
  });

  it('adds days without any time-zone shift, across month, year and DST boundaries', () => {
    expect(addCalendarDays('2026-03-07', 1)).toBe('2026-03-08');
    expect(addCalendarDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addCalendarDays('2026-11-01', 1)).toBe('2026-11-02');
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCalendarDays('2028-03-01', -1)).toBe('2028-02-29');
  });

  it('formats inclusive and open-ended periods from the calendar date as given', () => {
    expect(formatPeriod('2026-01-01', null)).toMatch(/^From .*2026/);
    expect(formatPeriod('2026-01-01', '2026-01-31')).toContain('–');
    // The day shown is the stored day, never shifted by the browser's zone.
    expect(formatPeriod('2026-01-01', null)).toContain('1');
  });
});

describe('workforce request helpers', () => {
  it('builds query strings without empty or undefined filters', () => {
    expect(queryString({ q: 'amina', programId: '', page: 1, hasAccount: undefined })).toBe(
      '?q=amina&page=1',
    );
    expect(queryString({})).toBe('');
  });

  it('maps API field errors onto known fields only', () => {
    const error = new ApiError(
      400,
      'VALIDATION_FAILED',
      'Invalid',
      [
        { path: 'startDate', message: 'bad date', code: 'custom' },
        { path: 'other', message: 'x', code: 'custom' },
      ],
      null,
      null,
    );
    expect(fieldErrorsOf(error, ['startDate', 'endDate'])).toEqual({ startDate: 'bad date' });
    expect(fieldErrorsOf(null, ['startDate'])).toEqual({});
  });
});
