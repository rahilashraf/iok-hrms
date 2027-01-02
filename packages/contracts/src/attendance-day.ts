import { z } from 'zod';
import { ATTENDANCE_EXCEPTION_TYPES } from './attendance.js';
import { calendarDateSchema } from './organization.js';

/**
 * Batch 4.5B-2: attendance day detail (API-CONTRACTS §6; OPEN-DECISIONS §0j Q10–Q16 and the
 * 4.5B-2 decisions OD-1–OD-10).
 *
 * - `FULL` is the Person-level view: SELF (one's own records) and ORGANIZATION-scope readers
 *   only. Every PROGRAM or ASSIGNED_PEOPLE reader receives `CLIPPED`, even with complete
 *   assignment coverage (unscheduled evidence, Person-level exceptions and the Person-day hash
 *   belong to no assignment).
 * - `CLIPPED` carries only covered assignments, covered allocation pieces and intervals clipped
 *   to them; never Person-level totals, the Person-day hash, unscheduled or ambiguous time, open
 *   sessions, other programs' identifiers or device and location data.
 * - Durations are integer milliseconds. Values are the last stored derivation, never
 *   recomputed in the read; `null` where the stored state has none (never a zero).
 * - Nothing here is approval or payroll status: `FULL` is a derivation state, `current` means
 *   only that no recomputation is pending. Approval is Batch 4.6.
 */
export const ATTENDANCE_DAY_ROUTES = {
  personDay: (personId: string) => `/attendance/people/${personId}/day`,
  myDay: '/me/attendance/day',
} as const;

export const attendanceDayQuerySchema = z.strictObject({ date: calendarDateSchema });
export type AttendanceDayQuery = z.infer<typeof attendanceDayQuerySchema>;

export const ATTENDANCE_DAY_VISIBILITIES = ['FULL', 'CLIPPED'] as const;
export const ATTENDANCE_DAY_STATES = [
  'NONE',
  'PHYSICAL_ONLY',
  'PROVISIONAL',
  'FULL',
  'UNDERIVABLE',
] as const;
export const ATTENDANCE_ASSIGNMENT_DAY_STATES = [
  'PHYSICAL_ONLY',
  'PROVISIONAL',
  'FULL',
  'UNDERIVABLE',
] as const;
/** Phase 4.6C: `DECIDED` is formerly unscheduled time given to an assignment by a decision. */
export const ATTENDANCE_ALLOCATION_ROLES = [
  'ORIGINAL',
  'COVERAGE',
  'UNSCHEDULED',
  'DECIDED',
] as const;
export const ATTENDANCE_OVERLAP_STATUSES = ['NONE', 'AUTHORIZED', 'UNAUTHORIZED'] as const;
export const ATTENDANCE_SESSION_STATUSES = ['OPEN', 'CLOSED', 'UNRESOLVED'] as const;
export const ATTENDANCE_EXCEPTION_SEVERITIES = ['INFO', 'REVIEW', 'BLOCKS_APPROVAL'] as const;
export const ATTENDANCE_EXCEPTION_STATUSES = ['OPEN', 'RESOLVED', 'DISMISSED'] as const;
export const ATTENDANCE_PRESENCE_STATUSES = ['CONFIRMED', 'FLAGGED'] as const;
export const ATTENDANCE_PRESENCE_FLAG_REASONS = ['OUTSIDE_WINDOW', 'UNSCHEDULED'] as const;

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0);
const instant = z.iso.datetime({ offset: true });
const hash = z.string().regex(/^[0-9a-f]{64}$/);

const presenceCountsSchema = z.strictObject({
  expected: count,
  /** CONFIRMED only; FLAGGED is never counted here (R-4.4-2). Neither means approved. */
  confirmed: count,
  flagged: count,
});

export const attendanceDayTotalsSchema = z.strictObject({
  physicalMs: ms,
  netUniqueMs: ms,
  uniqueScheduledMs: ms,
  unscheduledMs: ms,
  ambiguousMs: ms,
  breaks: z.strictObject({ paidMs: ms, unpaidMs: ms, mixedMs: ms, unclassifiedMs: ms }),
  presence: presenceCountsSchema,
});

export const attendanceDayPhysicalSchema = z.strictObject({
  sessionCount: count,
  closedSessionCount: count,
  physicalMinutes: count,
  openSession: z.boolean(),
  unresolvedSession: z.boolean(),
});

export const attendanceDayAssignmentSchema = z.strictObject({
  assignmentId: z.uuid(),
  /**
   * The assignment's single reliable program on the date. `null` when not reliable, or, in
   * `CLIPPED`, when the program is not one of the reader's PROGRAM grants (L3: a supervision-only
   * reader never learns a program identifier). `null` never means "no program".
   */
  programId: z.uuid().nullable(),
  state: z.enum(ATTENDANCE_ASSIGNMENT_DAY_STATES),
  attributedMs: ms.nullable(),
  /** "Scheduled, not worked" label in clients (SA24): scheduled time, not work. */
  attributedScheduledMs: ms.nullable(),
  paidBreakMs: ms.nullable(),
  unpaidBreakMs: ms.nullable(),
  presence: presenceCountsSchema.nullable(),
  assignmentDayHash: hash.nullable(),
});

export const attendanceDayAllocationSchema = z.strictObject({
  /** The session's attribution date (Person-day semantics). */
  ownerDate: calendarDateSchema,
  /** The date the piece counts for (assignment-day semantics). */
  localDate: calendarDateSchema,
  startAt: instant,
  endAt: instant,
  role: z.enum(ATTENDANCE_ALLOCATION_ROLES),
  assignmentId: z.uuid().nullable(),
  occurrenceId: z.uuid().nullable(),
  netMs: ms,
  paidBreakMs: ms,
  unpaidBreakMs: ms,
  unclassifiedBreakMs: ms,
  /**
   * `CLIPPED`: `null` (not disclosed) unless every assignment this piece overlaps is covered by
   * the reader (L3); never replaced by `NONE`. Contiguous pieces of one occurrence are merged
   * when any of them is withheld, so a merged piece may span time whose status alone would have
   * been disclosable. `FULL`: always present.
   */
  overlapStatus: z.enum(ATTENDANCE_OVERLAP_STATUSES).nullable(),
  /** CLIPPED: only authorizations whose two assignments are both covered. */
  overlapAuthorizationIds: z.array(z.uuid()),
  ambiguous: z.boolean(),
});

export const attendanceDayBreakSchema = z.strictObject({
  startAt: instant,
  endAt: instant.nullable(),
});

export const attendanceDaySessionSchema = z.strictObject({
  ownerDate: calendarDateSchema,
  startAt: instant,
  endAt: instant.nullable(),
  status: z.enum(ATTENDANCE_SESSION_STATUSES),
  breaks: z.array(attendanceDayBreakSchema),
});

export const attendanceDayPresenceSchema = z.strictObject({
  occurrenceId: z.uuid().nullable(),
  status: z.enum(ATTENDANCE_PRESENCE_STATUSES),
  flagReason: z.enum(ATTENDANCE_PRESENCE_FLAG_REASONS).nullable(),
  confirmedAt: instant,
});

/**
 * Imam PRESENCE exception, Stage 1 (Owner decisions D1–D3, 2027-01-01): a scheduled PRESENCE
 * duty of the date satisfied automatically by one of the Person's own TIMED sessions (in
 * progress at the duty's scheduled start, at the same kiosk location, not on a break). Computed
 * when the view is read, never stored: it adds no time, no confirmation and no count, and is
 * listed separately from `presence` (direct confirmations) so the two are never confused.
 * `provisional`: the session is still open or unresolved, so coverage may change when it is
 * closed, corrected or resolved. `directlyConfirmed`: a live confirmation also exists; the duty
 * is still satisfied once. CLIPPED: only duties of assignments the reader covers, and never the
 * session (`session` null): its time and location belong to the Person's other work.
 */
export const attendanceDayPresenceCoverageSchema = z.strictObject({
  occurrenceId: z.uuid(),
  scheduledStartAt: instant,
  provisional: z.boolean(),
  directlyConfirmed: z.boolean(),
  /** FULL only: the covering session (its clock-in matches an entry of `sessions`). */
  session: z
    .strictObject({
      startAt: instant,
      endAt: instant.nullable(),
      status: z.enum(ATTENDANCE_SESSION_STATUSES),
      workLocationId: z.uuid(),
    })
    .nullable(),
});

export const attendanceDayExceptionSchema = z.strictObject({
  type: z.enum(ATTENDANCE_EXCEPTION_TYPES),
  severity: z.enum(ATTENDANCE_EXCEPTION_SEVERITIES),
  status: z.enum(ATTENDANCE_EXCEPTION_STATUSES),
  startAt: instant.nullable(),
  endAt: instant.nullable(),
  occurrenceId: z.uuid().nullable(),
});

export const attendanceDayDerivationSchema = z.strictObject({
  state: z.enum(ATTENDANCE_DAY_STATES),
  version: z.number().int().min(1).nullable(),
  derivedAt: instant.nullable(),
  /** A recomputation request is pending for this Person within two days of the date. */
  recomputePending: z.boolean(),
  /** A pending request whose last attempt failed (no error text). */
  retrying: z.boolean(),
  /** A FULL or PROVISIONAL derivation with nothing pending. Never means approved or payable. */
  current: z.boolean(),
  /** FULL visibility only. */
  underivableCode: z
    .string()
    .regex(/^[A-Z0-9_]{1,64}$/)
    .nullable(),
  /** FULL visibility and a FULL or PROVISIONAL derivation only. */
  personDayHash: hash.nullable(),
});

export const attendanceDayViewSchema = z.strictObject({
  personId: z.uuid(),
  date: calendarDateSchema,
  visibility: z.enum(ATTENDANCE_DAY_VISIBILITIES),
  derivation: attendanceDayDerivationSchema,
  /** FULL only: the stored physical projection. */
  physical: attendanceDayPhysicalSchema.nullable(),
  /** FULL only, and only for a FULL or PROVISIONAL derivation. */
  totals: attendanceDayTotalsSchema.nullable(),
  /**
   * CLIPPED only: the measure of the union of the covered allocation pieces counting for the date
   * (clocked-in time inside covered duties, breaks included); `null` without a FULL or
   * PROVISIONAL derivation.
   */
  coveredSessionMs: ms.nullable(),
  /**
   * CLIPPED only, completed days only (FULL, nothing pending, before the organization's local
   * today), never for an age-protected Person, and only when every non-covered scheduled piece
   * of the date is reliably attributed: the measure of the non-covered scheduled pieces outside
   * the covered ones. No intervals, programs or identities.
   */
  otherAssignmentsMs: ms.nullable(),
  assignments: z.array(attendanceDayAssignmentSchema),
  allocations: z.array(attendanceDayAllocationSchema),
  sessions: z.array(attendanceDaySessionSchema),
  presence: z.array(attendanceDayPresenceSchema),
  /** Imam PRESENCE exception: duties covered by a TIMED session (computed on read). */
  presenceCoverage: z.array(attendanceDayPresenceCoverageSchema),
  exceptions: z.array(attendanceDayExceptionSchema),
});
export type AttendanceDayView = z.infer<typeof attendanceDayViewSchema>;
