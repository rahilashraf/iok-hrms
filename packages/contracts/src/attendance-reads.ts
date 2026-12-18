import { z } from 'zod';
import {
  ATTENDANCE_ASSIGNMENT_DAY_STATES,
  ATTENDANCE_DAY_STATES,
  ATTENDANCE_DAY_VISIBILITIES,
} from './attendance-day.js';
import { ATTENDANCE_APPROVAL_STATUSES } from './attendance-approvals.js';
import {
  ATTENDANCE_CORRECTION_PAGE_LIMIT,
  ATTENDANCE_CORRECTION_STATUSES,
  attendanceCorrectionRequestSchema,
} from './attendance-corrections.js';
import { calendarDateSchema } from './organization.js';

/**
 * Phase 4.8 A1: attendance read APIs (API-CONTRACTS §6, §8, §9; OPEN-DECISIONS §0ad G1–G3; P4-D23).
 *
 * Every value here is built from the same per-day view as `GET /attendance/people/:id/day`
 * (Batch 4.5B-2), for the same reader, so the FULL and CLIPPED rules are identical:
 *
 * - `FULL` (SELF and ORGANIZATION readers): Person-level totals and the live status.
 * - `CLIPPED` (every PROGRAM or ASSIGNED_PEOPLE reader): only covered assignments and the clocked
 *   time inside covered duties; never Person-level totals, open sessions, a live status, other
 *   assignments' time or programs the reader does not hold. Counts are of what the view shows.
 * - Durations are integer milliseconds from the stored derivation; `null` where it has none.
 * - Nothing here is approval, settlement or payroll status unless named so: `approvalStatus` is
 *   the stored decision and `settled` is separate (§0aa decision 5).
 */
export const ATTENDANCE_READ_ROUTES = {
  programDay: '/attendance/day',
  personTimesheet: (personId: string) => `/attendance/people/${personId}/timesheet`,
  timesheets: '/attendance/timesheets',
  myTimesheet: '/me/attendance/timesheet',
  myCorrectionRequests: '/me/attendance/correction-requests',
} as const;

/** P4-D23: a Monday–Sunday week, or a custom range of at most 31 days (inclusive). */
export const ATTENDANCE_TIMESHEET_DAYS_MAX = 31;
export const ATTENDANCE_DAY_LIST_PAGE_LIMIT = 100;
export const ATTENDANCE_TIMESHEET_PAGE_LIMIT = 10;

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0);
const instant = z.iso.datetime({ offset: true });
const personCursorSchema = z.uuid();

const dayIndex = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** 0 = Monday … 6 = Sunday. */
const weekday = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7;

const periodFields = {
  /** A Monday: the period is that Monday to the following Sunday. */
  week: calendarDateSchema.optional(),
  from: calendarDateSchema.optional(),
  to: calendarDateSchema.optional(),
};

type PeriodInput = { week?: string; from?: string; to?: string };
export type AttendancePeriod = { from: string; to: string; period: 'WEEK' | 'CUSTOM' };

function checkPeriod(q: PeriodInput, ctx: z.RefinementCtx): void {
  if (q.week !== undefined) {
    if (q.from !== undefined || q.to !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'give either week or from and to', path: ['week'] });
    } else if (weekday(q.week) !== 0) {
      ctx.addIssue({ code: 'custom', message: 'week must be a Monday', path: ['week'] });
    }
    return;
  }
  if (q.from === undefined || q.to === undefined) {
    ctx.addIssue({ code: 'custom', message: 'give either week or from and to', path: ['from'] });
    return;
  }
  if (q.from > q.to) {
    ctx.addIssue({ code: 'custom', message: 'from must not be after to', path: ['to'] });
  } else if (dayIndex(q.to) - dayIndex(q.from) >= ATTENDANCE_TIMESHEET_DAYS_MAX) {
    ctx.addIssue({
      code: 'custom',
      message: `the range is at most ${ATTENDANCE_TIMESHEET_DAYS_MAX} days`,
      path: ['to'],
    });
  }
}

function toPeriod(q: PeriodInput): AttendancePeriod {
  return q.week !== undefined
    ? { from: q.week, to: addDays(q.week, 6), period: 'WEEK' }
    : { from: q.from!, to: q.to!, period: 'CUSTOM' };
}

/** `GET /attendance/people/:id/timesheet` and `GET /me/attendance/timesheet`. */
export const attendanceTimesheetQuerySchema = z
  .strictObject(periodFields)
  .superRefine(checkPeriod)
  .transform(toPeriod);
export type AttendanceTimesheetQuery = z.output<typeof attendanceTimesheetQuerySchema>;

/** `GET /attendance/timesheets`: one program, a period, keyset-paged by Person. */
export const attendanceTimesheetListQuerySchema = z
  .strictObject({
    ...periodFields,
    programId: z.uuid(),
    limit: z.coerce.number().int().min(1).max(ATTENDANCE_TIMESHEET_PAGE_LIMIT).default(10),
    cursor: personCursorSchema.optional(),
  })
  .superRefine(checkPeriod)
  .transform((q) => ({
    ...toPeriod(q),
    programId: q.programId,
    limit: q.limit,
    cursor: q.cursor,
  }));
export type AttendanceTimesheetListQuery = z.output<typeof attendanceTimesheetListQuerySchema>;

/**
 * `GET /attendance/day`: one date, keyset-paged by Person. `programId` is optional: without it,
 * every Person the reader covers on the date; with it, only Persons with an assignment whose
 * reliable program on the date is that program, through ORGANIZATION scope or a PROGRAM grant on
 * it (supervision alone never matches a program filter, so it reveals no assignment's program).
 */
export const attendanceDayListQuerySchema = z.strictObject({
  date: calendarDateSchema,
  programId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(ATTENDANCE_DAY_LIST_PAGE_LIMIT).default(50),
  cursor: personCursorSchema.optional(),
});
export type AttendanceDayListQuery = z.infer<typeof attendanceDayListQuerySchema>;

const presenceCountsSchema = z.strictObject({
  expected: count,
  /** CONFIRMED only; never approved. */
  confirmed: count,
  flagged: count,
});

const derivationSummarySchema = z.strictObject({
  state: z.enum(ATTENDANCE_DAY_STATES),
  /** A FULL or PROVISIONAL derivation with nothing pending. Never means approved or payable. */
  current: z.boolean(),
  recomputePending: z.boolean(),
});

/** FULL only, and only for a FULL or PROVISIONAL derivation (unique: no double counting). */
const personDayTotalsSchema = z.strictObject({
  netUniqueMs: ms,
  uniqueScheduledMs: ms,
  physicalMs: ms,
  unscheduledMs: ms,
  presence: presenceCountsSchema,
});

const assignmentDaySummarySchema = z.strictObject({
  assignmentId: z.uuid(),
  /** As in the day view: `null` when not reliable or, CLIPPED, not one of the reader's programs. */
  programId: z.uuid().nullable(),
  state: z.enum(ATTENDANCE_ASSIGNMENT_DAY_STATES),
  attributedMs: ms.nullable(),
  /** "Scheduled, not worked" (SA24): scheduled time, not work. */
  attributedScheduledMs: ms.nullable(),
  presence: presenceCountsSchema.nullable(),
});

/** Exceptions the view shows (CLIPPED: only those the reader may see; never hidden ones). */
const exceptionCountsSchema = z.strictObject({
  open: count,
  /** OPEN and `BLOCKS_APPROVAL`. */
  blocking: count,
});

export const attendanceTimesheetDaySchema = z.strictObject({
  date: calendarDateSchema,
  derivation: derivationSummarySchema,
  totals: personDayTotalsSchema.nullable(),
  /** CLIPPED only: clocked time inside covered duties on the date (the day view's value). */
  coveredSessionMs: ms.nullable(),
  assignments: z.array(assignmentDaySummarySchema),
  exceptions: exceptionCountsSchema,
});
export type AttendanceTimesheetDay = z.infer<typeof attendanceTimesheetDaySchema>;

/** Per-assignment sums over the listed days (values the days show; never inferred). */
const assignmentPeriodSchema = z.strictObject({
  assignmentId: z.uuid(),
  /** The program when every listed day shows the same one; otherwise `null`. */
  programId: z.uuid().nullable(),
  attributedMs: ms,
  attributedScheduledMs: ms,
  presenceConfirmed: count,
  /** Listed days where this assignment has no stored value (not derived): not counted as 0. */
  daysWithoutValues: count,
});

export const attendanceTimesheetSchema = z.strictObject({
  personId: z.uuid(),
  from: calendarDateSchema,
  to: calendarDateSchema,
  period: z.enum(['WEEK', 'CUSTOM']),
  visibility: z.enum(ATTENDANCE_DAY_VISIBILITIES),
  /**
   * FULL: every date of the period. CLIPPED: only dates on which the reader covers one of the
   * Person's assignments (historical scope on each date).
   */
  days: z.array(attendanceTimesheetDaySchema),
  /** FULL only: sums of the listed days' unique totals (each day counted once). */
  totals: z
    .strictObject({
      netUniqueMs: ms,
      uniqueScheduledMs: ms,
      physicalMs: ms,
      /** Days without a FULL or PROVISIONAL derivation: excluded from the sums, not zero. */
      daysWithoutTotals: count,
    })
    .nullable(),
  /** CLIPPED only: the sum of the listed days' `coveredSessionMs`. */
  coveredSessionMs: ms.nullable(),
  assignments: z.array(assignmentPeriodSchema),
});
export type AttendanceTimesheet = z.infer<typeof attendanceTimesheetSchema>;

export const attendanceTimesheetListSchema = z.strictObject({
  from: calendarDateSchema,
  to: calendarDateSchema,
  period: z.enum(['WEEK', 'CUSTOM']),
  items: z.array(attendanceTimesheetSchema),
  nextCursor: personCursorSchema.nullable(),
});
export type AttendanceTimesheetList = z.infer<typeof attendanceTimesheetListSchema>;

/**
 * FULL only: from the Person's own sessions of the date. CLIPPED rows have no status (the
 * CLIPPED view never shows an open session, so a live status would disclose it).
 */
export const ATTENDANCE_DAY_STATUSES = [
  'NOT_CLOCKED_IN',
  'CLOCKED_IN',
  'ON_BREAK',
  'CLOCKED_OUT',
  'UNRESOLVED',
] as const;

export const attendanceDayListItemSchema = z.strictObject({
  personId: z.uuid(),
  visibility: z.enum(ATTENDANCE_DAY_VISIBILITIES),
  status: z.enum(ATTENDANCE_DAY_STATUSES).nullable(),
  /** The sessions the view shows (CLIPPED: closed pieces inside covered duties). */
  sessions: z.strictObject({
    count,
    firstStartAt: instant.nullable(),
    lastEndAt: instant.nullable(),
  }),
  derivation: derivationSummarySchema,
  totals: personDayTotalsSchema.nullable(),
  coveredSessionMs: ms.nullable(),
  assignments: z.array(
    assignmentDaySummarySchema.extend({
      /**
       * The stored decision for the assignment-day (`PENDING` when none), or `null` for a
       * volunteer assignment (Phase 5) or a day without a derivation row. Not settlement.
       */
      approvalStatus: z.enum(ATTENDANCE_APPROVAL_STATUSES).nullable(),
      /** §0aa decision 5; `null` where `approvalStatus` is `null`. */
      settled: z.boolean().nullable(),
    }),
  ),
  exceptions: exceptionCountsSchema,
});
export type AttendanceDayListItem = z.infer<typeof attendanceDayListItemSchema>;

export const attendanceDayListSchema = z.strictObject({
  date: calendarDateSchema,
  items: z.array(attendanceDayListItemSchema),
  nextCursor: personCursorSchema.nullable(),
});
export type AttendanceDayList = z.infer<typeof attendanceDayListSchema>;

/** `GET /me/attendance/correction-requests` (G3): own requests only; newest first. */
const myCorrectionCursorSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
  .refine((c) => {
    // A real instant only: rejects rolled-over dates such as 02-30 (Date.parse accepts them).
    const at = c.slice(0, 24);
    const t = Date.parse(at);
    // Year ≥ 2000: no request predates the system (and PostgreSQL rejects year 0).
    return !Number.isNaN(t) && new Date(t).toISOString() === at && at >= '2000';
  });

export const myAttendanceCorrectionListQuerySchema = z.strictObject({
  status: z.enum(ATTENDANCE_CORRECTION_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(ATTENDANCE_CORRECTION_PAGE_LIMIT).default(20),
  cursor: myCorrectionCursorSchema.optional(),
});
export type MyAttendanceCorrectionListQuery = z.infer<typeof myAttendanceCorrectionListQuerySchema>;

export const myAttendanceCorrectionListSchema = z.strictObject({
  items: z.array(attendanceCorrectionRequestSchema),
  nextCursor: myCorrectionCursorSchema.nullable(),
});
export type MyAttendanceCorrectionList = z.infer<typeof myAttendanceCorrectionListSchema>;
