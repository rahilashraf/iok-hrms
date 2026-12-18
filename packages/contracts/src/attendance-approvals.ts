import { z } from 'zod';
import { ATTENDANCE_DAY_STATES } from './attendance-day.js';
import { attendanceReviewReasonSchema } from './attendance-exceptions.js';
import { calendarDateSchema } from './organization.js';

/**
 * Batch 4.6B PR-1: attendance-day approvals (API-CONTRACTS §9; ARCHITECTURE §10; OPEN-DECISIONS
 * P4-D17, P4-D18, P4-D28, P4-D32 and the 4.6B Owner decisions D-3, D-4).
 *
 * - **Unit:** one Person, one assignment, one organization-local date (the assignment-day). A
 *   decision is bound to the assignment-day `derivationHash` (64 lowercase hex characters) the
 *   caller reviewed; only a complete (`FULL`) derivation can be decided.
 * - **Approve / reject:** `attendance.approve` covering the assignment on that date (PROGRAM by the
 *   assignment's program on the date; ASSIGNED_PEOPLE by supervision in force on the date), with
 *   `workforce.read_minors` for an age-protected Person. `Idempotency-Key` is required. Results
 *   are per item; one item never changes another.
 * - **Reopen:** ORGANIZATION `attendance.reopen`, with a reason; APPROVED or REJECTED to PENDING.
 * - **Automatic invalidation:** any change of the assignment-day's derivation returns an APPROVED or
 *   REJECTED decision to PENDING, and so does an approval-blocking exception that becomes OPEN for
 *   an APPROVED one. A PENDING day is decided again against its new hash.
 * - Volunteer assignments are excluded (Phase 5 approves volunteer service): not listed, and a
 *   decision on one is `NOT_FOUND`, the same as an assignment-day that does not exist.
 * - **Settled (Owner decision 5):** downstream final approval and payroll consume only items with
 *   `settled: true`, never the stored `approvalStatus` alone; an APPROVED row whose Person-day
 *   awaits recomputation is not settled.
 */
export const ATTENDANCE_APPROVAL_ROUTES = {
  list: '/attendance/approvals',
  approve: '/attendance/approvals',
  reject: '/attendance/approvals/reject',
  reopen: (id: string) => `/attendance/approvals/${id}/reopen`,
} as const;

export const ATTENDANCE_APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const ATTENDANCE_APPROVAL_ACTIONS = [
  'APPROVED',
  'REJECTED',
  'INVALIDATED',
  'REOPENED',
] as const;
export const ATTENDANCE_APPROVAL_CAUSES = ['DERIVATION_CHANGED', 'BLOCKING_EXCEPTION'] as const;

/** At most this many assignment-days per approve or reject request (API-CONTRACTS §9). */
export const ATTENDANCE_APPROVAL_BATCH_MAX = 100;
export const ATTENDANCE_APPROVAL_RANGE_DAYS_MAX = 31;
export const ATTENDANCE_APPROVAL_PAGE_LIMIT = 100;

const hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hexadecimal characters');
const instant = z.iso.datetime({ offset: true });
const dayIndex = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

const approvalItemInputSchema = z.strictObject({
  personId: z.uuid(),
  date: calendarDateSchema,
  assignmentId: z.uuid(),
  derivationHash: hash,
  /**
   * P4-D28: only an approver holding `attendance.approve` at ORGANIZATION scope may approve a day
   * that contains their own manual, correction or void evidence, with this reason (audited). It
   * never permits self-approval. Ignored (not recorded) when no separation conflict exists.
   */
  separationOverride: z.strictObject({ reason: attendanceReviewReasonSchema }).optional(),
});

const uniqueItems = <T extends { personId: string; date: string; assignmentId: string }>(
  items: readonly T[],
) =>
  new Set(items.map((i) => `${i.personId.toLowerCase()}|${i.date}|${i.assignmentId.toLowerCase()}`))
    .size === items.length;

export const attendanceApprovalRequestSchema = z.strictObject({
  items: z
    .array(approvalItemInputSchema)
    .min(1)
    .max(ATTENDANCE_APPROVAL_BATCH_MAX)
    .refine(uniqueItems, 'each assignment-day may appear once'),
  reason: attendanceReviewReasonSchema.optional(),
});
export type AttendanceApprovalRequest = z.infer<typeof attendanceApprovalRequestSchema>;

export const attendanceApprovalRejectSchema = z.strictObject({
  items: z
    .array(approvalItemInputSchema.omit({ separationOverride: true }))
    .min(1)
    .max(ATTENDANCE_APPROVAL_BATCH_MAX)
    .refine(uniqueItems, 'each assignment-day may appear once'),
  reason: attendanceReviewReasonSchema,
});
export type AttendanceApprovalReject = z.infer<typeof attendanceApprovalRejectSchema>;

export const attendanceApprovalReopenSchema = z.strictObject({
  version: z.number().int().min(1),
  reason: attendanceReviewReasonSchema,
});
export type AttendanceApprovalReopen = z.infer<typeof attendanceApprovalReopenSchema>;

/**
 * Per-item outcomes. Every refusal leaves the item unchanged.
 * - `NOT_FOUND`: no such assignment-day for the caller (missing, not covered on the date, an
 *   age-protected Person without `workforce.read_minors`, or a volunteer assignment, which Phase 5
 *   approves): indistinguishable.
 * - `SELF_APPROVAL`: the caller's account is, was, or cannot be shown not to be, linked to the
 *   Person (no override).
 * - `SEPARATION_OF_DUTIES`: the approver recorded evidence in this derivation (P4-D28, D-3).
 * - `ATTENDANCE_CHANGED`: the hash is not the current one (`currentHash` is the current one).
 * - `BLOCKING_EXCEPTIONS`: open approval-blocking exceptions remain; `exceptionIds` lists only
 *   those the caller may view on their own (D-4), possibly none.
 * - `ATTENDANCE_RECOMPUTE_PENDING`: the Person-day is waiting for recomputation; retry later.
 *   Also returned instead of `ALREADY_*` when the same decision is recorded but recomputation is
 *   pending: that decision is not settled.
 * - `ATTENDANCE_NOT_APPROVABLE`: no complete derivation (PROVISIONAL, UNDERIVABLE, physical
 *   only).
 * - `APPROVAL_STATE`: the other decision is recorded; reopen it first.
 * - `ALREADY_APPROVED` / `ALREADY_REJECTED`: the same decision is recorded for this hash, and no
 *   recomputation is pending.
 * - A blocked or not-found response can indirectly reveal that an undisclosed condition exists;
 *   it never reveals hidden exception ids, counts, ownership or details (Owner decision 1, PR #60).
 */
export const ATTENDANCE_APPROVAL_OUTCOMES = [
  'APPROVED',
  'REJECTED',
  'ALREADY_APPROVED',
  'ALREADY_REJECTED',
  'NOT_FOUND',
  'SELF_APPROVAL',
  'SEPARATION_OF_DUTIES',
  'ATTENDANCE_CHANGED',
  'BLOCKING_EXCEPTIONS',
  'ATTENDANCE_RECOMPUTE_PENDING',
  'ATTENDANCE_NOT_APPROVABLE',
  'APPROVAL_STATE',
] as const;
export type AttendanceApprovalOutcome = (typeof ATTENDANCE_APPROVAL_OUTCOMES)[number];

export const attendanceApprovalResultItemSchema = z.strictObject({
  personId: z.uuid(),
  date: calendarDateSchema,
  assignmentId: z.uuid(),
  outcome: z.enum(ATTENDANCE_APPROVAL_OUTCOMES),
  /** Set for APPROVED, REJECTED, ALREADY_APPROVED and ALREADY_REJECTED. */
  approvalId: z.uuid().nullable(),
  version: z.number().int().min(1).nullable(),
  /** ATTENDANCE_CHANGED only: the current FULL hash, or null when there is none. */
  currentHash: hash.nullable(),
  /** BLOCKING_EXCEPTIONS only: the blocking exceptions the caller may view (D-4). */
  exceptionIds: z.array(z.uuid()).nullable(),
  /** APPROVED only: an ORGANIZATION separation override was recorded. */
  separationOverride: z.boolean(),
});
export type AttendanceApprovalResultItem = z.infer<typeof attendanceApprovalResultItemSchema>;

export const attendanceApprovalResultSchema = z.strictObject({
  results: z.array(attendanceApprovalResultItemSchema),
});
export type AttendanceApprovalResult = z.infer<typeof attendanceApprovalResultSchema>;

export const attendanceApprovalSchema = z.strictObject({
  id: z.uuid(),
  personId: z.uuid(),
  date: calendarDateSchema,
  assignmentId: z.uuid(),
  status: z.enum(ATTENDANCE_APPROVAL_STATUSES),
  derivationHash: hash.nullable(),
  decidedByUserId: z.uuid().nullable(),
  decidedAt: instant.nullable(),
  decisionReason: z.string().nullable(),
  separationOverride: z.boolean(),
  lastAction: z.enum(ATTENDANCE_APPROVAL_ACTIONS),
  lastCause: z.enum(ATTENDANCE_APPROVAL_CAUSES).nullable(),
  lastChangedAt: instant,
  version: z.number().int().min(1),
});
export type AttendanceApproval = z.infer<typeof attendanceApprovalSchema>;

/** Opaque keyset cursor: `(date, personId, assignmentId)` of the last returned item. */
const listCursorSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
  .refine((c) => calendarDateSchema.safeParse(c.slice(0, 10)).success);

export const attendanceApprovalListQuerySchema = z
  .strictObject({
    from: calendarDateSchema,
    to: calendarDateSchema,
    status: z.enum(ATTENDANCE_APPROVAL_STATUSES).optional(),
    programId: z.uuid().optional(),
    /**
     * Phase 4.8 A1 (G2): only this Person's assignment-days. A Person the caller may not see
     * (uncovered, protected without `read_minors`, missing) is an empty page, never an error.
     */
    personId: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(ATTENDANCE_APPROVAL_PAGE_LIMIT).default(50),
    cursor: listCursorSchema.optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['to'] })
  .refine((q) => dayIndex(q.to) - dayIndex(q.from) < ATTENDANCE_APPROVAL_RANGE_DAYS_MAX, {
    message: `the range is at most ${ATTENDANCE_APPROVAL_RANGE_DAYS_MAX} days`,
    path: ['to'],
  });
export type AttendanceApprovalListQuery = z.infer<typeof attendanceApprovalListQuerySchema>;

/** One assignment-day the caller covers, with its decision (`approval` null: never decided). */
export const attendanceApprovalListItemSchema = z.strictObject({
  personId: z.uuid(),
  date: calendarDateSchema,
  assignmentId: z.uuid(),
  /** The assignment's single reliable program on the date, or null when it is not known. */
  programId: z.uuid().nullable(),
  derivationState: z.enum(ATTENDANCE_DAY_STATES),
  /** The current hash to decide against (FULL only). */
  derivationHash: hash.nullable(),
  /**
   * The stored decision. APPROVED here is NOT by itself eligible for downstream final approval or
   * payroll: use `settled` (Owner decision 5, PR #60).
   */
  approvalStatus: z.enum(ATTENDANCE_APPROVAL_STATUSES),
  approval: attendanceApprovalSchema.nullable(),
  /**
   * A durable recompute request covers this Person-day: the derivation may change, and a stored
   * decision will be invalidated if it does. Never settled while true.
   */
  recomputePending: z.boolean(),
  /**
   * APPROVED, bound to the current FULL derivation (hash and version), no recompute pending and
   * no open approval-blocking exception. Only a settled day may be consumed downstream.
   */
  settled: z.boolean(),
});
export type AttendanceApprovalListItem = z.infer<typeof attendanceApprovalListItemSchema>;

export const attendanceApprovalListSchema = z.strictObject({
  items: z.array(attendanceApprovalListItemSchema),
  nextCursor: z.string().nullable(),
});
export type AttendanceApprovalList = z.infer<typeof attendanceApprovalListSchema>;
