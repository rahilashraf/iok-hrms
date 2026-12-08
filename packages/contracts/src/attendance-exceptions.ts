import { z } from 'zod';
import { attendanceExceptionTypeSchema } from './attendance.js';
import { ATTENDANCE_EXCEPTION_SEVERITIES } from './attendance-day.js';
import { calendarDateSchema } from './organization.js';

/**
 * Batch 4.6-min A: attendance exception review (API-CONTRACTS §7; OPEN-DECISIONS §0o D1–D4).
 *
 * - **Visibility** is decided by the API, in SQL: ORGANIZATION `attendance.read` readers see
 *   `FULL` items. A PROGRAM or ASSIGNED_PEOPLE reader sees an exception only when it covers
 *   every affected assignment on every affected date (D1) and the type is not one of the four
 *   OD-4 types. Assignment-owned exceptions are then `SCOPED` (no times, subject ids or
 *   details); Person-level ones are `MINIMAL` (no times, program, occurrence or resolution).
 * - Anything not visible, including age-protected Persons without `workforce.read_minors`, is
 *   absent from lists and a `404` by id, indistinguishable from a missing one.
 * - Writes are `attendance.manage` (resolve, dismiss, bulk dismiss) and ORGANIZATION
 *   `attendance.reopen` (reopen). Nobody reviews an exception about their own Person
 *   (`403 SELF_ENTRY`, D3, no override).
 */
export const ATTENDANCE_EXCEPTION_ROUTES = {
  list: '/attendance/exceptions',
  detail: (id: string) => `/attendance/exceptions/${id}`,
  resolve: (id: string) => `/attendance/exceptions/${id}/resolve`,
  reopen: (id: string) => `/attendance/exceptions/${id}/reopen`,
  bulkDismiss: '/attendance/exceptions/bulk-dismiss',
} as const;

/** Every stored status (SUPERSEDED rows are read-only history). */
export const ATTENDANCE_EXCEPTION_ALL_STATUSES = [
  'OPEN',
  'RESOLVED',
  'DISMISSED',
  'SUPERSEDED',
] as const;
export const ATTENDANCE_EXCEPTION_RESOLUTIONS = ['RESOLVED', 'DISMISSED'] as const;
export const ATTENDANCE_EXCEPTION_VISIBILITIES = ['FULL', 'SCOPED', 'MINIMAL'] as const;

/** The longest list range, inclusive (P4-D23 style bound). */
export const ATTENDANCE_EXCEPTION_RANGE_DAYS_MAX = 31;
export const ATTENDANCE_EXCEPTION_PAGE_LIMIT = 100;
export const ATTENDANCE_EXCEPTION_BULK_MAX = 100;

/** Opaque keyset cursor: the `(localDate, id)` of the last returned item. */
const cursorSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  // A real calendar date (2026-02-31 would otherwise reach SQL as a 500; review L2).
  .refine((c) => {
    const day = c.slice(0, 10);
    const t = Date.parse(`${day}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
  });

const dayIndex = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

/** A reviewer's reason: substantive, bounded (as manual entry, 4.3B). */
export const attendanceReviewReasonSchema = z.string().trim().min(5).max(500);

export const attendanceExceptionListQuerySchema = z
  .strictObject({
    from: calendarDateSchema,
    to: calendarDateSchema,
    status: z.enum(ATTENDANCE_EXCEPTION_ALL_STATUSES).default('OPEN'),
    type: attendanceExceptionTypeSchema.optional(),
    programId: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(ATTENDANCE_EXCEPTION_PAGE_LIMIT).default(50),
    cursor: cursorSchema.optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['to'] })
  .refine((q) => dayIndex(q.to) - dayIndex(q.from) < ATTENDANCE_EXCEPTION_RANGE_DAYS_MAX, {
    message: `the range is at most ${ATTENDANCE_EXCEPTION_RANGE_DAYS_MAX} days`,
    path: ['to'],
  });
export type AttendanceExceptionListQuery = z.infer<typeof attendanceExceptionListQuerySchema>;

const instant = z.iso.datetime({ offset: true });
const nullableUuid = z.uuid().nullable();

export const attendanceExceptionItemSchema = z.strictObject({
  id: z.uuid(),
  personId: z.uuid(),
  localDate: z.iso.date(),
  type: attendanceExceptionTypeSchema,
  severity: z.enum(ATTENDANCE_EXCEPTION_SEVERITIES),
  status: z.enum(ATTENDANCE_EXCEPTION_ALL_STATUSES),
  version: z.number().int().min(1),
  visibility: z.enum(ATTENDANCE_EXCEPTION_VISIBILITIES),
  /** Assignment-owned exceptions (FULL and SCOPED); always null when MINIMAL. */
  ownerProgramId: nullableUuid,
  occurrenceId: nullableUuid,
  /** FULL only (subject references and the stored non-secret facts). */
  sessionId: nullableUuid,
  eventId: nullableUuid,
  breakId: nullableUuid,
  confirmationId: nullableUuid,
  details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).nullable(),
  /** FULL and SCOPED; null when MINIMAL or never resolved. */
  resolvedByUserId: nullableUuid,
  resolutionReason: z.string().nullable(),
  resolvedAt: instant.nullable(),
  /** Null for MINIMAL items (D2: no times). */
  createdAt: instant.nullable(),
  updatedAt: instant.nullable(),
});
export type AttendanceExceptionItem = z.infer<typeof attendanceExceptionItemSchema>;

export const attendanceExceptionListSchema = z.strictObject({
  items: z.array(attendanceExceptionItemSchema),
  nextCursor: cursorSchema.nullable(),
});
export type AttendanceExceptionList = z.infer<typeof attendanceExceptionListSchema>;

/**
 * `linkOccurrenceId` (a presence correction: Batch 4.6-min B) and `allocateToAssignmentId`
 * (allocation decisions, AT85: 4.6B) are part of the approved contract but not available yet:
 * any non-null value is `400 VALIDATION_FAILED`, never ignored.
 */
export const attendanceExceptionResolveSchema = z.strictObject({
  version: z.number().int().min(1),
  resolution: z.enum(ATTENDANCE_EXCEPTION_RESOLUTIONS),
  reason: attendanceReviewReasonSchema,
  linkOccurrenceId: z.null().optional(),
  allocateToAssignmentId: z.null().optional(),
});
export type AttendanceExceptionResolve = z.infer<typeof attendanceExceptionResolveSchema>;

export const attendanceExceptionReopenSchema = z.strictObject({
  version: z.number().int().min(1),
  reason: attendanceReviewReasonSchema,
});
export type AttendanceExceptionReopen = z.infer<typeof attendanceExceptionReopenSchema>;

export const attendanceExceptionBulkDismissSchema = z.strictObject({
  items: z
    .array(z.strictObject({ id: z.uuid(), version: z.number().int().min(1) }))
    .min(1)
    .max(ATTENDANCE_EXCEPTION_BULK_MAX)
    .refine((items) => new Set(items.map((i) => i.id.toLowerCase())).size === items.length, {
      message: 'ids must be distinct',
    }),
  reason: attendanceReviewReasonSchema,
});
export type AttendanceExceptionBulkDismiss = z.infer<typeof attendanceExceptionBulkDismissSchema>;

export const ATTENDANCE_EXCEPTION_BULK_OUTCOMES = [
  'DISMISSED',
  'NOT_FOUND',
  'FORBIDDEN',
  'SELF_ENTRY',
  'CONFLICT',
  'EXCEPTION_STATE',
] as const;

export const attendanceExceptionBulkResultSchema = z.strictObject({
  results: z.array(
    z.strictObject({
      id: z.uuid(),
      outcome: z.enum(ATTENDANCE_EXCEPTION_BULK_OUTCOMES),
      /** The new version when DISMISSED; otherwise null (never a hidden row's version). */
      version: z.number().int().min(1).nullable(),
    }),
  ),
});
export type AttendanceExceptionBulkResult = z.infer<typeof attendanceExceptionBulkResultSchema>;
