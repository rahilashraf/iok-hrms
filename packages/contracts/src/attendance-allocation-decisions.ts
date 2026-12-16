import { z } from 'zod';
import { calendarDateSchema } from './organization.js';

/**
 * Phase 4.6C PR-1: allocation decisions (ARCHITECTURE §7.2; DATA-MODEL §6; API-CONTRACTS §5b;
 * OPEN-DECISIONS §0ac C1–C5; BATCH-4.6C-NOTES.md).
 *
 * A reviewer gives UNSCHEDULED or AMBIGUOUS timed attendance (time outside every published TIMED
 * duty) to one of the Person's assignments. Decisions are append-only: a later decision for the
 * same interval supersedes the earlier one, and a superseding decision with `assignmentId: null`
 * revokes it. The derivation applies the current decisions (recomputation is requested in the
 * same transaction), so the Person-day and assignment-day hashes change and stored approvals are
 * invalidated by the database (AI16).
 *
 * - **Record** (`POST /attendance/allocation-decisions`, `Idempotency-Key` required): one Person and
 *   one owner date, bound to the Person-day `derivationVersion` and `derivationHash` the reviewer
 *   saw (the FULL day view). ORGANIZATION `attendance.manage` (the Person-day hash, unscheduled and
 *   ambiguous time are FULL-only, Q10 and OD-4), MFA where the session requires it, never for an
 *   account linked to the Person now, earlier or unattributably (C1), `workforce.read_minors` for
 *   an age-protected Person. Owner dates up to 62 days back, never in the future (C2). Volunteer
 *   assignments never receive decisions (C3). Only unscheduled or ambiguous time, never scheduled
 *   time (C5); the target must be able to receive timed time at every instant (else nothing).
 * - **History** (`GET /attendance/people/:personId/allocation-decisions?from&to`): every decision of
 *   the owner dates, current, superseded and revoking. ORGANIZATION `attendance.read`.
 *
 * A decision makes its recorder an author of the Person-days it touches: approving them needs the
 * ORGANIZATION separation-of-duties override with a reason (C1, P4-D28).
 */
export const ATTENDANCE_ALLOCATION_DECISION_ROUTES = {
  record: '/attendance/allocation-decisions',
  history: (personId: string) => `/attendance/people/${personId}/allocation-decisions`,
} as const;

/** C2: owner dates at most this many days before the organization's today. */
export const ATTENDANCE_ALLOCATION_DECISION_MAX_DAYS_BACK = 62;
/** At most this many decisions per request. */
export const ATTENDANCE_ALLOCATION_DECISION_BATCH_MAX = 50;
/** At most this many owner dates per history read. */
export const ATTENDANCE_ALLOCATION_DECISION_RANGE_DAYS_MAX = 63;

const hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hexadecimal characters');
const instant = z.iso.datetime({ offset: true });
const reason = z.string().trim().min(5).max(500);
const dayIndex = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

export const attendanceAllocationDecisionItemSchema = z.strictObject({
  startAt: instant,
  endAt: instant,
  /** The target assignment; `null` revokes the decision named by `supersedesDecisionId`. */
  assignmentId: z.uuid().nullable(),
  /** The current decision for exactly this interval that this one replaces. */
  supersedesDecisionId: z.uuid().optional(),
});
export type AttendanceAllocationDecisionItem = z.infer<
  typeof attendanceAllocationDecisionItemSchema
>;

export const attendanceAllocationDecisionRequestSchema = z
  .strictObject({
    personId: z.uuid(),
    /** The owner date (the date of the session that holds the time). */
    ownerDate: calendarDateSchema,
    /** The Person-day derivation the reviewer saw (FULL day view `derivation`). */
    derivationVersion: z.number().int().min(1),
    derivationHash: hash,
    items: z
      .array(attendanceAllocationDecisionItemSchema)
      .min(1)
      .max(ATTENDANCE_ALLOCATION_DECISION_BATCH_MAX),
    reason,
  })
  .superRefine((v, ctx) => {
    const spans: { s: number; e: number; i: number }[] = [];
    const superseded = new Set<string>();
    v.items.forEach((item, i) => {
      const s = Date.parse(item.startAt);
      const e = Date.parse(item.endAt);
      if (!(e > s)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'endAt'],
          message: 'must be after startAt',
        });
      }
      if (item.assignmentId === null && item.supersedesDecisionId === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'assignmentId'],
          message: 'a revocation names the decision it supersedes',
        });
      }
      if (item.supersedesDecisionId !== undefined) {
        const id = item.supersedesDecisionId.toLowerCase();
        if (superseded.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'supersedesDecisionId'],
            message: 'each decision is superseded at most once',
          });
        }
        superseded.add(id);
      }
      spans.push({ s, e, i });
    });
    spans.sort((a, b) => a.s - b.s);
    for (let k = 1; k < spans.length; k++) {
      if (spans[k]!.s < spans[k - 1]!.e) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', spans[k]!.i, 'startAt'],
          message: 'items must not overlap',
        });
      }
    }
  });
export type AttendanceAllocationDecisionRequest = z.infer<
  typeof attendanceAllocationDecisionRequestSchema
>;

export const attendanceAllocationDecisionSchema = z.strictObject({
  id: z.uuid(),
  personId: z.uuid(),
  /** The session the decision was recorded against (a later replacement keeps the decision). */
  sessionId: z.uuid(),
  ownerDate: calendarDateSchema,
  startAt: instant,
  endAt: instant,
  /** `null`: a revocation. */
  assignmentId: z.uuid().nullable(),
  reason: z.string(),
  decidedById: z.uuid(),
  decidedAt: instant,
  supersedesDecisionId: z.uuid().nullable(),
  supersededByDecisionId: z.uuid().nullable(),
  /** No later decision supersedes it. A current decision applies only where it is eligible. */
  current: z.boolean(),
});
export type AttendanceAllocationDecision = z.infer<typeof attendanceAllocationDecisionSchema>;

export const attendanceAllocationDecisionResultSchema = z.strictObject({
  personId: z.uuid(),
  ownerDate: calendarDateSchema,
  decisions: z.array(attendanceAllocationDecisionSchema),
  /** Always true: the Person-day is re-derived asynchronously and is not settled until then. */
  recomputePending: z.literal(true),
});
export type AttendanceAllocationDecisionResult = z.infer<
  typeof attendanceAllocationDecisionResultSchema
>;

export const attendanceAllocationDecisionHistoryQuerySchema = z
  .strictObject({ from: calendarDateSchema, to: calendarDateSchema })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['to'] })
  .refine(
    (q) => dayIndex(q.to) - dayIndex(q.from) < ATTENDANCE_ALLOCATION_DECISION_RANGE_DAYS_MAX,
    { message: `at most ${ATTENDANCE_ALLOCATION_DECISION_RANGE_DAYS_MAX} days`, path: ['to'] },
  );
export type AttendanceAllocationDecisionHistoryQuery = z.infer<
  typeof attendanceAllocationDecisionHistoryQuerySchema
>;

export const attendanceAllocationDecisionHistorySchema = z.strictObject({
  personId: z.uuid(),
  from: calendarDateSchema,
  to: calendarDateSchema,
  items: z.array(attendanceAllocationDecisionSchema),
});
export type AttendanceAllocationDecisionHistory = z.infer<
  typeof attendanceAllocationDecisionHistorySchema
>;
