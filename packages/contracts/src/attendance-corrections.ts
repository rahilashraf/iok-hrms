import { z } from 'zod';
import { attendanceReviewReasonSchema } from './attendance-exceptions.js';
import { calendarDateSchema } from './organization.js';

/**
 * Batch 4.6-min A: employee attendance correction requests (API-CONTRACTS §8; P4-D19;
 * OPEN-DECISIONS §0o D4, D5).
 *
 * A request never changes evidence by itself. Batch A delivers submit, withdraw, list and
 * reject; **accept** (which appends correction events as the decider) is Batch 4.6-min B, after
 * its separate design approval, and `WRONG_ASSIGNMENT` / `OTHER` stay non-acceptable until the
 * engine they need exists (D5). At most 10 SUBMITTED requests per Person (D5). The decider is
 * never the requester (`403 SELF_APPROVAL`, no override, PERMISSIONS-AND-SCOPES §4).
 */
export const ATTENDANCE_CORRECTION_ROUTES = {
  create: '/me/attendance/correction-requests',
  withdraw: (id: string) => `/me/attendance/correction-requests/${id}/withdraw`,
  list: '/attendance/correction-requests',
  reject: (id: string) => `/attendance/correction-requests/${id}/reject`,
  accept: (id: string) => `/attendance/correction-requests/${id}/accept`,
} as const;

export const ATTENDANCE_CORRECTION_KINDS = [
  'MISSING_PUNCH',
  'WRONG_TIME',
  'WRONG_ASSIGNMENT',
  'OTHER',
] as const;
export const ATTENDANCE_CORRECTION_STATUSES = [
  'SUBMITTED',
  'ACCEPTED',
  'REJECTED',
  'WITHDRAWN',
] as const;
export const ATTENDANCE_CORRECTION_PUNCH_TYPES = [
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
] as const;
/** D5: the most SUBMITTED requests one Person may have at a time. */
export const ATTENDANCE_CORRECTION_OPEN_MAX = 10;
export const ATTENDANCE_CORRECTION_PAGE_LIMIT = 100;

/** An instant with an explicit UTC offset (4.3B-D4: no local times). */
const instant = z.iso.datetime({ offset: true });

export const missingPunchProposalSchema = z.strictObject({
  type: z.enum(ATTENDANCE_CORRECTION_PUNCH_TYPES),
  occurredAt: instant,
});
export const wrongTimeProposalSchema = z.strictObject({
  eventId: z.uuid(),
  correctedOccurredAt: instant,
});
export const wrongAssignmentProposalSchema = z.strictObject({
  assignmentId: z.uuid(),
  eventId: z.uuid().nullable().optional(),
});
export const otherProposalSchema = z.strictObject({});

const base = { localDate: calendarDateSchema, reason: attendanceReviewReasonSchema };

export const attendanceCorrectionCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base,
    kind: z.literal('MISSING_PUNCH'),
    proposed: missingPunchProposalSchema,
  }),
  z.strictObject({ ...base, kind: z.literal('WRONG_TIME'), proposed: wrongTimeProposalSchema }),
  z.strictObject({
    ...base,
    kind: z.literal('WRONG_ASSIGNMENT'),
    proposed: wrongAssignmentProposalSchema,
  }),
  z.strictObject({ ...base, kind: z.literal('OTHER'), proposed: otherProposalSchema }),
]);
export type AttendanceCorrectionCreate = z.infer<typeof attendanceCorrectionCreateSchema>;

export const attendanceCorrectionVersionSchema = z.strictObject({
  version: z.number().int().min(1),
});
export type AttendanceCorrectionVersion = z.infer<typeof attendanceCorrectionVersionSchema>;

export const attendanceCorrectionRejectSchema = z.strictObject({
  version: z.number().int().min(1),
  reason: attendanceReviewReasonSchema,
});
export type AttendanceCorrectionReject = z.infer<typeof attendanceCorrectionRejectSchema>;

/**
 * Batch 4.6-min B: `POST /attendance/correction-requests/:id/accept` (BATCH-4.6MIN-B-DESIGN §3.6,
 * §14.3). `voidClockIn` is only for a `MISSING_PUNCH` `CLOCK_IN` request: it voids the CLOCK_IN
 * chain rooted at `eventId` (which starts the live CLOSED session at `sessionVersion`) and
 * recovers the session from the accepted instant in the same transaction, carrying its breaks.
 */
export const attendanceCorrectionAcceptSchema = z.strictObject({
  version: z.number().int().min(1),
  reason: attendanceReviewReasonSchema,
  voidClockIn: z
    .strictObject({
      eventId: z.uuid(),
      sessionVersion: z.number().int().min(1),
    })
    .optional(),
});
export type AttendanceCorrectionAccept = z.infer<typeof attendanceCorrectionAcceptSchema>;

const cursorSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  // A real calendar date (2026-02-31 would otherwise reach SQL as a 500; review L2).
  .refine((c) => {
    const day = c.slice(0, 10);
    const t = Date.parse(`${day}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
  });

export const attendanceCorrectionListQuerySchema = z
  .strictObject({
    status: z.enum(ATTENDANCE_CORRECTION_STATUSES).default('SUBMITTED'),
    programId: z.uuid().optional(),
    from: calendarDateSchema.optional(),
    to: calendarDateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(ATTENDANCE_CORRECTION_PAGE_LIMIT).default(50),
    cursor: cursorSchema.optional(),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from <= q.to, {
    message: 'from must not be after to',
    path: ['to'],
  });
export type AttendanceCorrectionListQuery = z.infer<typeof attendanceCorrectionListQuerySchema>;

const proposedSchema = z.union([
  missingPunchProposalSchema,
  wrongTimeProposalSchema,
  wrongAssignmentProposalSchema,
  otherProposalSchema,
]);

export const attendanceCorrectionRequestSchema = z.strictObject({
  id: z.uuid(),
  personId: z.uuid(),
  localDate: z.iso.date(),
  kind: z.enum(ATTENDANCE_CORRECTION_KINDS),
  proposed: proposedSchema,
  reason: z.string(),
  status: z.enum(ATTENDANCE_CORRECTION_STATUSES),
  version: z.number().int().min(1),
  submittedAt: instant,
  withdrawnAt: instant.nullable(),
  decidedAt: instant.nullable(),
  decisionReason: z.string().nullable(),
  /** Reviewers only; always null in the requester's own responses (P4-D19). */
  decidedByUserId: z.uuid().nullable(),
});
export type AttendanceCorrectionRequest = z.infer<typeof attendanceCorrectionRequestSchema>;

export const attendanceCorrectionListSchema = z.strictObject({
  items: z.array(attendanceCorrectionRequestSchema),
  nextCursor: cursorSchema.nullable(),
});
export type AttendanceCorrectionList = z.infer<typeof attendanceCorrectionListSchema>;

/** The accept response (§3.6; the combined fields of §14.3 are null without `voidClockIn`). */
export const attendanceCorrectionAcceptResponseSchema = z.strictObject({
  request: attendanceCorrectionRequestSchema,
  /** The decider's CORRECTION (WRONG_TIME) or new MANUAL evidence (MISSING_PUNCH). */
  resultEventId: z.uuid(),
  /** The session made VOID, if any (a replacement, or the combined CLOCK_IN void). */
  voidedSessionId: z.uuid().nullable(),
  /** The RECONSTRUCTED session (replacement or recovery), or the session closed in place. */
  sessionId: z.uuid().nullable(),
  /** Combined operation only (§14.3). */
  voidEventId: z.uuid().nullable(),
  recoveredSessionId: z.uuid().nullable(),
  carriedBreakCount: z.number().int().nonnegative().nullable(),
});
export type AttendanceCorrectionAcceptResponse = z.infer<
  typeof attendanceCorrectionAcceptResponseSchema
>;
