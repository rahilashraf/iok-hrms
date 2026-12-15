import { z } from 'zod';
import { attendanceRevisionContent, checkAttendanceRevision } from './attendance.js';
import { calendarDateSchema } from './organization.js';

/**
 * Batch 4.6B PR-2: policy recalculation (ATTENDANCE-POLICY-ENGINE §6; API-CONTRACTS §10;
 * OPEN-DECISIONS §0z D-1).
 *
 * A recalculation creates the **next** revision of a policy that has no later revision, effective on
 * a past date (today at the latest, 62 days back at the earliest), and requests the re-derivation of
 * every Person-day it can affect (at most 500). Session rules never change (C-1), bindings stay
 * prospective, and recorded evidence is never changed. Approvals are invalidated by the derivation
 * itself (AI16) once each day is re-derived; until then the days are recompute-pending and never
 * settled (OPEN-DECISIONS §0aa decision 5).
 *
 * - **Preview** (`POST /attendance/recalculations/preview`): a dry-run derivation of every affected
 *   Person-day with the proposed revision. Nothing is written except an audit row. Returns counts
 *   only (no Person, date or name) and an opaque `previewToken` valid for 15 minutes.
 * - **Commit** (`POST /attendance/recalculations`): the same proposal, the token and the counts the
 *   actor reviewed, with an `Idempotency-Key`. Refused as a whole (`409 RECALCULATION_PREVIEW_STALE`)
 *   when the policy, its bindings, the affected Person-days, their evidence, derived state, approvals
 *   or pending recomputation changed, the organization date changed, or the token expired.
 * - Both need ORGANIZATION `attendance.policies.manage` (P4-D2) and MFA where the session requires it.
 */
export const ATTENDANCE_RECALCULATION_ROUTES = {
  preview: '/attendance/recalculations/preview',
  commit: '/attendance/recalculations',
  list: '/attendance/recalculations',
  get: '/attendance/recalculations/:id',
} as const;

/** D-1 limits. The Person-day limit is provisional, pending performance verification. */
export const ATTENDANCE_RECALCULATION_MAX_DAYS_BACK = 62;
export const ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS = 500;
/** How long a preview token is accepted. */
export const ATTENDANCE_RECALCULATION_TOKEN_TTL_SECONDS = 900;

const reason = z.string().trim().min(1).max(500);
const count = z.number().int().min(0);

/** The proposed revision: the policy's current `version`, its content and a reason. */
export const attendanceRecalculationProposalSchema = z
  .object({
    policyId: z.uuid(),
    /** The policy's `version` the proposal is based on (optimistic concurrency). */
    version: z.number().int().min(1),
    ...attendanceRevisionContent,
    reason,
  })
  .strict()
  .superRefine(checkAttendanceRevision);
export type AttendanceRecalculationProposal = z.infer<typeof attendanceRecalculationProposalSchema>;

/**
 * What the dry run found. Counts only: no Person, date or name is disclosed. They are estimates
 * for review: the consumer's own run decides (for example, a decision invalidated because a newly
 * raised blocking exception reopens it, or presence-prompt supersession, is not counted).
 */
export const attendanceRecalculationCountsSchema = z.strictObject({
  /** Person-days whose re-derivation is requested (the D-1 limit applies to this). */
  affectedPersonDays: count.max(ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS),
  /** Person-days whose day or any assignment-day result would change. */
  changedPersonDays: count,
  /** Assignment-days whose derivation hash or state would change. */
  changedAssignmentDays: count,
  /** Recorded decisions that the re-derivation would return to PENDING. */
  approvalsInvalidated: z.strictObject({ approved: count, rejected: count }),
  /** Exceptions the re-derivation would raise, and open ones it would supersede. */
  exceptionsRaised: count,
  exceptionsSuperseded: count,
});
export type AttendanceRecalculationCounts = z.infer<typeof attendanceRecalculationCountsSchema>;

export const attendanceRecalculationPreviewSchema = z.strictObject({
  policyId: z.uuid(),
  effectiveFrom: calendarDateSchema,
  /** The organization date the preview was made on; the commit must happen on the same date. */
  today: calendarDateSchema,
  counts: attendanceRecalculationCountsSchema,
  previewToken: z.string().min(1).max(200),
  expiresAt: z.iso.datetime(),
});
export type AttendanceRecalculationPreview = z.infer<typeof attendanceRecalculationPreviewSchema>;

/** The commit: the reviewed proposal, its token and the counts shown with it. */
export const attendanceRecalculationCommitSchema = z
  .object({
    policyId: z.uuid(),
    version: z.number().int().min(1),
    ...attendanceRevisionContent,
    reason,
    previewToken: z.string().min(1).max(200),
    counts: attendanceRecalculationCountsSchema,
  })
  .strict()
  .superRefine(checkAttendanceRevision);
export type AttendanceRecalculationCommit = z.infer<typeof attendanceRecalculationCommitSchema>;

export const attendanceRecalculationSchema = z.strictObject({
  id: z.uuid(),
  policyId: z.uuid(),
  revisionId: z.uuid(),
  revision: z.number().int().min(2),
  effectiveFrom: calendarDateSchema,
  committedOn: calendarDateSchema,
  reason: z.string(),
  createdById: z.uuid(),
  createdAt: z.iso.datetime(),
  /** The counts the actor reviewed in the preview. */
  previewed: attendanceRecalculationCountsSchema,
  /** Person-days requested at commit. */
  requestedPersonDays: count,
  /** Of those, still waiting for (or in) re-derivation now; 0 when complete. */
  pendingPersonDays: count,
});
export type AttendanceRecalculation = z.infer<typeof attendanceRecalculationSchema>;

export const attendanceRecalculationListQuerySchema = z.strictObject({
  policyId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
});
export type AttendanceRecalculationListQuery = z.infer<
  typeof attendanceRecalculationListQuerySchema
>;

export const attendanceRecalculationListSchema = z.strictObject({
  items: z.array(attendanceRecalculationSchema),
  nextCursor: z.uuid().nullable(),
});
export type AttendanceRecalculationList = z.infer<typeof attendanceRecalculationListSchema>;
