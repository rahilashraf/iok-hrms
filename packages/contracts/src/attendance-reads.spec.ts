import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_DAY_LIST_PAGE_LIMIT,
  ATTENDANCE_TIMESHEET_DAYS_MAX,
  ATTENDANCE_TIMESHEET_PAGE_LIMIT,
  attendanceDayListQuerySchema,
  attendanceTimesheetListQuerySchema,
  attendanceTimesheetQuerySchema,
  myAttendanceCorrectionListQuerySchema,
} from './attendance-reads.js';

/** Phase 4.8 A1: timesheet periods (P4-D23), list queries and the own-requests cursor. */
describe('attendance read contracts', () => {
  const MONDAY = '2027-03-01'; // a Monday
  const ok = (q: Record<string, string>) => attendanceTimesheetQuerySchema.safeParse(q);

  it('a week is a Monday and spans Monday to Sunday', () => {
    expect(ok({ week: MONDAY }).data).toEqual({
      from: MONDAY,
      to: '2027-03-07',
      period: 'WEEK',
    });
    for (const day of [
      '2027-03-02',
      '2027-03-03',
      '2027-03-04',
      '2027-03-05',
      '2027-03-06',
      '2027-03-07',
    ]) {
      expect(ok({ week: day }).success).toBe(false);
    }
    // A week across a month and a year boundary.
    expect(ok({ week: '2029-12-31' }).data).toMatchObject({ from: '2029-12-31', to: '2030-01-06' });
  });

  it('a custom range is 1 to 31 days inclusive, in order', () => {
    expect(ATTENDANCE_TIMESHEET_DAYS_MAX).toBe(31);
    expect(ok({ from: '2027-03-01', to: '2027-03-01' }).data).toEqual({
      from: '2027-03-01',
      to: '2027-03-01',
      period: 'CUSTOM',
    });
    expect(ok({ from: '2027-03-01', to: '2027-03-31' }).success).toBe(true);
    expect(ok({ from: '2027-03-01', to: '2027-04-01' }).success).toBe(false);
    // Across February in a non-leap and a leap year.
    expect(ok({ from: '2027-02-01', to: '2027-03-03' }).success).toBe(true);
    expect(ok({ from: '2027-02-01', to: '2027-03-04' }).success).toBe(false);
    expect(ok({ from: '2028-02-01', to: '2028-03-02' }).success).toBe(true);
    expect(ok({ from: '2028-02-01', to: '2028-03-03' }).success).toBe(false);
    expect(ok({ from: '2027-03-02', to: '2027-03-01' }).success).toBe(false);
  });

  it('never both forms, never neither, no half range, no unknown keys, real dates only', () => {
    expect(ok({ week: MONDAY, from: MONDAY, to: MONDAY }).success).toBe(false);
    expect(ok({ week: MONDAY, to: MONDAY }).success).toBe(false);
    expect(ok({}).success).toBe(false);
    expect(ok({ from: MONDAY }).success).toBe(false);
    expect(ok({ to: MONDAY }).success).toBe(false);
    expect(ok({ week: MONDAY, extra: '1' }).success).toBe(false);
    expect(ok({ from: '2027-02-30', to: '2027-03-01' }).success).toBe(false);
  });

  it('program timesheets need a program and keep the page bounds', () => {
    const programId = randomUUID();
    const q = attendanceTimesheetListQuerySchema.parse({ week: MONDAY, programId });
    expect(q).toEqual({
      from: MONDAY,
      to: '2027-03-07',
      period: 'WEEK',
      programId,
      limit: 10,
      cursor: undefined,
    });
    expect(attendanceTimesheetListQuerySchema.safeParse({ week: MONDAY }).success).toBe(false);
    expect(
      attendanceTimesheetListQuerySchema.safeParse({
        week: MONDAY,
        programId,
        limit: String(ATTENDANCE_TIMESHEET_PAGE_LIMIT + 1),
      }).success,
    ).toBe(false);
    expect(
      attendanceTimesheetListQuerySchema.safeParse({ week: MONDAY, programId, cursor: 'x' })
        .success,
    ).toBe(false);
    expect(
      attendanceTimesheetListQuerySchema.safeParse({
        from: '2027-03-01',
        to: '2027-04-01',
        programId,
      }).success,
    ).toBe(false);
  });

  it('the daily list: one date, an optional program, bounded pages', () => {
    expect(attendanceDayListQuerySchema.parse({ date: MONDAY })).toEqual({
      date: MONDAY,
      limit: 50,
    });
    const bad = [
      {},
      { date: 'today' },
      { date: MONDAY, programId: 'x' },
      { date: MONDAY, limit: '0' },
      { date: MONDAY, limit: String(ATTENDANCE_DAY_LIST_PAGE_LIMIT + 1) },
      { date: MONDAY, cursor: 'x' },
      { date: MONDAY, personId: randomUUID() },
    ];
    for (const q of bad) expect(attendanceDayListQuerySchema.safeParse(q).success).toBe(false);
  });

  it('own correction requests: a millisecond keyset cursor', () => {
    const id = randomUUID();
    expect(
      myAttendanceCorrectionListQuerySchema.parse({ cursor: `2027-03-01T10:00:00.123Z.${id}` }),
    ).toMatchObject({ limit: 20 });
    for (const cursor of [
      id,
      `2027-03-01T10:00:00Z.${id}`,
      `2027-13-01T10:00:00.123Z.${id}`,
      `2026-02-30T00:00:00.000Z.${id}`, // rolled over by Date.parse; rejected (never a 500)
      `2027-03-01T24:00:00.000Z.${id}`,
      `0000-01-01T00:00:00.000Z.${id}`,
      `1999-12-31T23:59:59.999Z.${id}`,
    ]) {
      expect(myAttendanceCorrectionListQuerySchema.safeParse({ cursor }).success).toBe(false);
    }
    expect(myAttendanceCorrectionListQuerySchema.safeParse({ personId: id }).success).toBe(false);
  });
});
