import { z } from 'zod';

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
