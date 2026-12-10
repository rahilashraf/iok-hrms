import { z } from 'zod';
import { calendarDateSchema } from './organization.js';

/**
 * Phase 4, Batch 4.3B: administrative attendance entry and job diagnostics (API-CONTRACTS §4;
 * Owner decisions 4.3B-D1..D7, OPEN-DECISIONS §0g).
 */

/** The manual events Batch 4.3B accepts (corrections, voids and presence: later batches). */
export const MANUAL_ATTENDANCE_EVENT_TYPES = [
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
] as const;
export type ManualAttendanceEventType = (typeof MANUAL_ATTENDANCE_EVENT_TYPES)[number];

/**
 * `POST /attendance/events`. `occurredAt` is an ISO 8601 instant WITH an explicit UTC offset
 * (`Z` or `±hh:mm`); a local time without an offset is refused (4.3B-D4: no daylight-saving
 * ambiguity). The reason is mandatory and substantive (at least 5 characters).
 */
export const manualAttendanceEventRequestSchema = z
  .object({
    personId: z.uuid(),
    type: z.enum(MANUAL_ATTENDANCE_EVENT_TYPES),
    occurredAt: z.iso.datetime({ offset: true }),
    reason: z.string().trim().min(5).max(500),
    /** Optional declaration (P4-D15): one of the Person's own assignments; stored, never applied. */
    assignmentId: z.uuid().nullable().optional(),
  })
  .strict();
export type ManualAttendanceEventRequest = z.infer<typeof manualAttendanceEventRequestSchema>;

export const manualAttendanceEventResponseSchema = z
  .object({
    result: z.literal('RECORDED'),
    eventId: z.uuid(),
    type: z.enum(MANUAL_ATTENDANCE_EVENT_TYPES),
    /** The asserted instant (authoritative for MANUAL evidence). */
    occurredAt: z.iso.datetime({ offset: true }),
    /** When the server recorded it. */
    receivedAt: z.iso.datetime({ offset: true }),
    /** The organization-local date of `occurredAt`. */
    localDate: z.iso.date(),
    /** The physical session the event opened, closed or belongs to. */
    sessionId: z.uuid(),
    sessionStatus: z.enum(['OPEN', 'CLOSED']),
  })
  .strict();
export type ManualAttendanceEventResponse = z.infer<typeof manualAttendanceEventResponseSchema>;

/**
 * Batch 4.6-min B (BATCH-4.6MIN-B-DESIGN §2–§5, §12.2 A1/A5, §14.5): `POST
 * /attendance/events/:id/correct` and `…/void`. `:id` is the current head of a clock or break
 * evidence chain (else `409 ALREADY_SUPERSEDED`). The corrected instant carries an explicit UTC
 * offset, is in the past, differs from the current effective instant and stays within 24 hours of
 * the original evidence. Same authorization as manual entry; `Idempotency-Key` (user scope).
 */
export const attendanceEventCorrectRequestSchema = z
  .object({
    correctedOccurredAt: z.iso.datetime({ offset: true }),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();
export type AttendanceEventCorrectRequest = z.infer<typeof attendanceEventCorrectRequestSchema>;

export const ATTENDANCE_VOID_SCOPES = ['EVENT', 'LAST_CORRECTION'] as const;

/**
 * `EVENT` voids the evidence (a CLOCK_IN, a BREAK_START with its own BREAK_END, or an orphan
 * CLOCK_OUT; a CLOCK_OUT or BREAK_END of a session is `409 VOID_NOT_SUPPORTED`).
 * `LAST_CORRECTION` reverts the most recent correction.
 */
export const attendanceEventVoidRequestSchema = z
  .object({
    voidScope: z.enum(ATTENDANCE_VOID_SCOPES),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();
export type AttendanceEventVoidRequest = z.infer<typeof attendanceEventVoidRequestSchema>;

const changeInstant = z.iso.datetime({ offset: true });

/** The result of a correction or void (both routes). */
export const attendanceEventChangeResponseSchema = z
  .object({
    result: z.enum(['CORRECTED', 'VOIDED']),
    /** The appended CORRECTION or VOID event (the new chain head). */
    eventId: z.uuid(),
    /** The original evidence (chain root) and the head it superseded. */
    rootEventId: z.uuid(),
    supersededEventId: z.uuid(),
    rootType: z.enum(MANUAL_ATTENDANCE_EVENT_TYPES),
    voidScope: z.enum(ATTENDANCE_VOID_SCOPES).nullable(),
    /** When the change was recorded (the database clock, after the Person lock). */
    recordedAt: changeInstant,
    /** The evidence's effective instant after the change; null when it is voided. */
    effectiveOccurredAt: changeInstant.nullable(),
    /** The session made VOID by the change, if any, and its RECONSTRUCTED replacement. */
    voidedSessionId: z.uuid().nullable(),
    replacementSessionId: z.uuid().nullable(),
    /** CLOCK_OUT evidence left without a session (it now reports MISSING_CLOCK_IN). */
    orphanedEventIds: z.array(z.uuid()),
    /** Break pairs voided with this change (D-15 a; the target break included). */
    breakPairsVoided: z.number().int().nonnegative(),
    /** Every local date whose attendance is recomputed. */
    affectedDates: z.array(z.iso.date()),
  })
  .strict();
export type AttendanceEventChangeResponse = z.infer<typeof attendanceEventChangeResponseSchema>;

/** Batch 4.6-min B (D-4, A18): the longest range of `GET /attendance/people/:personId/events`. */
export const ATTENDANCE_EVENTS_MAX_DAYS = 31;

export const attendanceEventsQuerySchema = z
  .strictObject({ from: calendarDateSchema, to: calendarDateSchema })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['to'] })
  .refine(
    (q) =>
      (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 <
      ATTENDANCE_EVENTS_MAX_DAYS,
    { message: `the range is at most ${ATTENDANCE_EVENTS_MAX_DAYS} days`, path: ['to'] },
  );
export type AttendanceEventsQuery = z.infer<typeof attendanceEventsQuerySchema>;

export const ATTENDANCE_EVENT_TYPES = [
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
  'PRESENCE_CONFIRM',
  'CORRECTION',
  'VOID',
  'SESSION_ABANDONED',
  'SESSION_UNRESOLVED',
] as const;
export const ATTENDANCE_EVENT_SOURCES = ['KIOSK', 'MANUAL', 'SYSTEM', 'VOLUNTEER_MANUAL'] as const;

/**
 * One recorded event (raw evidence; never device, network or location fields). A chain event
 * (CORRECTION, VOID) names the event it supersedes; a root carries its effective value.
 */
export const attendanceEventItemSchema = z.strictObject({
  id: z.uuid(),
  rootEventId: z.uuid(),
  type: z.enum(ATTENDANCE_EVENT_TYPES),
  source: z.enum(ATTENDANCE_EVENT_SOURCES),
  occurredAt: changeInstant,
  receivedAt: changeInstant,
  localDate: z.iso.date(),
  actorUserId: z.uuid().nullable(),
  reason: z.string().nullable(),
  supersedesEventId: z.uuid().nullable(),
  correctedOccurredAt: changeInstant.nullable(),
  voidScope: z.enum(ATTENDANCE_VOID_SCOPES).nullable(),
  /** Roots only: the chain's current head and effective value (null for chain events). */
  effective: z
    .strictObject({
      headEventId: z.uuid(),
      voided: z.boolean(),
      effectiveOccurredAt: changeInstant.nullable(),
    })
    .nullable(),
});
export type AttendanceEventItem = z.infer<typeof attendanceEventItemSchema>;

export const attendanceEventListSchema = z.strictObject({
  personId: z.uuid(),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Roots whose recorded or effective date is in the range, each followed by its chain. */
  items: z.array(attendanceEventItemSchema),
});
export type AttendanceEventList = z.infer<typeof attendanceEventListSchema>;

export const ATTENDANCE_JOB_NAMES = [
  'MISSING_CLOCK_OUT_DETECTION',
  'PHYSICAL_RECOMPUTE',
  'SHORT_LIVED_CLEANUP',
  /** Batch 4.4 (4.4-Q5). */
  'PRESENCE_NOT_CONFIRMED_DETECTION',
] as const;

const nullableInstant = z.iso.datetime({ offset: true }).nullable();

/** `GET /attendance/jobs/status` (4.3B-D5): aggregate operational data only, no Person data. */
export const attendanceJobsStatusSchema = z
  .object({
    generatedAt: z.iso.datetime({ offset: true }),
    leadership: z
      .object({
        /** Some API instance holds the leader lock now. */
        leaderPresent: z.boolean(),
        /** This instance is the leader. */
        thisInstance: z.boolean(),
        schedulerEnabled: z.boolean(),
      })
      .strict(),
    jobs: z.array(
      z
        .object({
          job: z.enum(ATTENDANCE_JOB_NAMES),
          lastStartedAt: nullableInstant,
          lastSucceededAt: nullableInstant,
          lastFailedAt: nullableInstant,
          lastError: z.string().nullable(),
          consecutiveFailures: z.number().int().nonnegative(),
          lastProcessed: z.number().int().nonnegative(),
          lastFailed: z.number().int().nonnegative(),
          totalProcessed: z.number().int().nonnegative(),
          totalFailed: z.number().int().nonnegative(),
          /** Aggregate counters of the last run (for example cleanup counts per category). */
          details: z.record(z.string(), z.number().int().nonnegative()),
        })
        .strict(),
    ),
    physicalBacklog: z
      .object({
        pending: z.number().int().nonnegative(),
        oldestPendingAt: nullableInstant,
        retrying: z.number().int().nonnegative(),
      })
      .strict(),
    /**
     * Batch 4.5A (additive): requests not yet fully derived (`processed_at` null), those in retry,
     * and the number of Person-days recorded UNDERIVABLE (aggregate only, no identifiers).
     */
    derivationBacklog: z
      .object({
        pending: z.number().int().nonnegative(),
        oldestPendingAt: nullableInstant,
        retrying: z.number().int().nonnegative(),
        underivableDays: z.number().int().nonnegative(),
      })
      .strict(),
    overdueOpenSessions: z.number().int().nonnegative(),
  })
  .strict();
export type AttendanceJobsStatus = z.infer<typeof attendanceJobsStatusSchema>;
