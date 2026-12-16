import { z } from 'zod';
import {
  activationCountsSchema,
  eligibilityFindingSchema,
  publicationProblemSchema,
  publicationWarningSchema,
  scheduleImpactSchema,
  scheduleOverlapSchema,
  undeliverableSchema,
  unknownIssueDatesSchema,
} from './schedules.js';
import { coverageRefusalCodeSchema, coverageWarningCodeSchema } from './coverage.js';
import { attendancePolicyDiagnosticSchema } from './attendance.js';
import { kioskAttendanceStateSchema } from './kiosk.js';
import { duplicateCandidateSchema } from './people.js';
import { assignmentCandidateSchema, engagementCandidateSchema } from './work.js';

/** Media type of every IOK-HRMS error response (RFC 9457). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Header carrying the request correlation ID, in both directions. */
export const CORRELATION_ID_HEADER = 'x-correlation-id';

/**
 * Stable, machine-readable error codes. Clients branch on `code`, never on `title`/`detail`.
 * Adding a code is backwards compatible; renaming or removing one is a breaking change.
 */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'MALFORMED_JSON',
  'INVALID_TOKEN',
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'MFA_CHALLENGE_INVALID',
  'MFA_CODE_INVALID',
  'FORBIDDEN',
  'MFA_REQUIRED',
  'CSRF_REJECTED',
  'NOT_FOUND',
  'ROUTE_NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'CONFLICT',
  /** Phase 2: a create resembles existing records; resubmit with the confirmation token. */
  'POSSIBLE_DUPLICATE',
  /** Phase 3: a workforce change would strand scheduled duties (refused; counts attached). */
  'SCHEDULE_IMPACT',
  /** Phase 3 (S24): an ordinary edit of a duty that has already started. */
  'OCCURRENCE_STARTED',
  'OCCURRENCE_ALREADY_SCHEDULED',
  'SLOT_HOLDER_LIMIT',
  'SUB_INTERVAL_OUTSIDE_SLOT',
  'SLOT_CLASSIFICATION_REQUIRED',
  /** Batch 3.2: the publication is refused as a whole (problems listed). */
  'PUBLICATION_BLOCKED',
  /** Batch 3.2: warnings need explicit acknowledgement (`acknowledgeWarnings`). */
  'WARNINGS_UNACKNOWLEDGED',
  /** Batch 3.2 (R4): the impact token is stale; a fresh preview is returned. */
  'SCHEDULE_IMPACT_CHANGED',
  /**
   * Batch 3.6 (G7): the pending publication changed since the preview whose `previewToken` was
   * sent (items, revisions, problems or warnings). Nothing was published; preview again.
   */
  'PUBLICATION_PREVIEW_STALE',
  /**
   * Batch 3.8C (D-2): the move-future-duties outcome differs from the preview whose
   * `previewToken` was sent. Nothing was changed; preview again.
   */
  'MOVE_PREVIEW_STALE',
  /**
   * Batch 3.8C (D-4): activation is refused while qualifications that BLOCKING requirements
   * rely on have no issue date. Nothing was changed; record the issue dates first.
   */
  'ISSUE_DATES_REQUIRED',
  /** Batch 3.2 (S37; owner decision ST): duties that already started would be stranded. */
  'ASSIGNMENT_HAS_STARTED_DUTIES',
  /** Batch 3.4A (R3, R11): a duty's holder does not meet a blocking (or unclassified) requirement. */
  'NOT_ELIGIBLE',
  /** Batch 3.4A (R11): activation is refused while any requirement is unclassified. */
  'CLASSIFICATION_INCOMPLETE',
  /** Batch 3.4A (R11): the echoed blocked-duty counts differ from the current ones. */
  'ACTIVATION_COUNTS_CHANGED',
  /** Batch 3.4B (R2, §9.6): a change would leave a coverage request or coverage outside its duty. */
  'COVERAGE_OUTSIDE_DUTY',
  /** Phase 4, Batch 4.1 (P4-D34): an effective date today or earlier on an ordinary route. */
  'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
  /** Batch 4.1 (AI7, AI21): the target already has a binding for those dates, or a stale replacement. */
  'POLICY_BINDING_CONFLICT',
  /** Batch 4.1: the policy is archived (no new revision or binding). */
  'POLICY_NOT_ACTIVE',
  /** Batch 4.1: no applicable policy on the date (never substituted). */
  'POLICY_UNRESOLVED',
  /** Batch 4.1: the assignment's position or program on the date cannot be established. */
  'POLICY_CONTEXT_UNRELIABLE',
  /** Batch 4.1: an equal-specificity conflict (an invariant violation; never resolved arbitrarily). */
  'POLICY_RESOLUTION_CONFLICT',
  /** Batch 4.1: the assignment is cancelled or not in effect on the date. */
  'ASSIGNMENT_NOT_IN_EFFECT',
  /** Batch 4.2: unknown number, wrong PIN, locked, suspended or ineligible (never which). */
  'KIOSK_IDENTIFICATION_FAILED',
  /** Batch 4.2: the device is throttled (P4-D5) or its nonce supply is exhausted. */
  'KIOSK_THROTTLED',
  /** Batch 4.2: missing, unknown, revoked or pending device, or any signature failure (generic). */
  'DEVICE_NOT_REGISTERED',
  /** Batch 4.2: the device is administratively suspended (no identification). */
  'DEVICE_SUSPENDED',
  /** Batch 4.2: an invalid, expired or used enrollment code (generic, review F14). */
  'ENROLLMENT_INVALID',
  /** Batch 4.2 (4.2-Q1): an invalid rotation (code, proof or key); the old key stays valid. */
  'ROTATION_INVALID',
  /** Batch 4.2 (P4-D7): refuse mode needs separate Owner authorization. */
  'NETWORK_MODE_NOT_AUTHORIZED',
  /** Batch 4.2: a replay of a response carrying a one-time secret is refused, not repeated. */
  'REPLAY_NOT_ALLOWED',
  /** Batch 4.2: the interaction token is missing, expired, used up or revoked. */
  'INTERACTION_EXPIRED',
  // Batch 4.3A: attendance capture (ARCHITECTURE §4.3; OPEN-DECISIONS §0f).
  'ALREADY_CLOCKED_IN',
  'NOT_CLOCKED_IN',
  'BREAK_ALREADY_OPEN',
  'NO_OPEN_BREAK',
  'NO_STALE_SESSION',
  'SESSION_MAX_EXCEEDED',
  'SESSION_RULES_UNAVAILABLE',
  'ACTION_NOT_PERMITTED',
  // Batch 4.4: responsibility check-ins (4.4-Q7).
  /** This Person already has a live confirmation of the occurrence; nothing was recorded. */
  'ALREADY_CONFIRMED',
  /** The occurrence is not one this Person may confirm (deliberately non-disclosing). */
  'OCCURRENCE_NOT_ELIGIBLE',
  // Batch 4.3B: administrative attendance entry (OPEN-DECISIONS §0g).
  /** `attendance.manage` never applies to one's own attendance (PERMISSIONS §4). */
  'SELF_ENTRY',
  /** The asserted instant is invalid: in the future, or outside the applicable dates. */
  'ATTENDANCE_TIME_INVALID',
  /** The entry would precede later evidence or contradict it: a correction (Batch 4.6) is needed. */
  'ATTENDANCE_CHRONOLOGY',
  // Batch 4.6-min A: exception review and correction requests (OPEN-DECISIONS §0o D3–D5).
  /** The exception is not in a status that allows this action (nothing was changed). */
  'EXCEPTION_STATE',
  /** The correction request is not SUBMITTED (nothing was changed). */
  'CORRECTION_REQUEST_STATE',
  /** D5: the Person already has the maximum number of SUBMITTED correction requests. */
  'CORRECTION_REQUEST_LIMIT',
  /** Deciding on one's own correction request (PERMISSIONS §4; no override). */
  'SELF_APPROVAL',
  // Batch 4.6-min B: event correction, void and session replacement (BATCH-4.6MIN-B-DESIGN §5.6,
  // §12.2 A19, §14.5). Nothing is written on any of these refusals.
  /** The named event is not the current head of its chain (correct or void the head). */
  'ALREADY_SUPERSEDED',
  /** The evidence belongs to an OPEN session: close the session first. */
  'ATTENDANCE_SESSION_OPEN',
  /** The evidence was voided; un-voiding is not supported (B-4). */
  'EVENT_VOIDED',
  /** This void is not supported (a CLOCK_OUT or BREAK_END of a session; B-3). */
  'VOID_NOT_SUPPORTED',
  /** A LAST_CORRECTION void with no correction to revert. */
  'NO_CORRECTION_TO_REVERT',
  /** The evidence belongs to no live session (it was left by a void). */
  'EVENT_NOT_IN_SESSION',
  /** The change would move a session's start to another date (B-9). */
  'ATTENDANCE_DATE_CHANGE',
  /** The result would overlap another session of the Person (D-8). */
  'ATTENDANCE_OVERLAP',
  /** More than one session or orphan could be the target of an accepted missing punch. */
  'ATTENDANCE_CORRECTION_AMBIGUOUS',
  /** The request or evidence has no supported correction in this batch. */
  'CORRECTION_NOT_APPLICABLE',
  /** The evidence named in the request changed after it was submitted (D-3). */
  'CORRECTION_REQUEST_STALE',
  /** A corrected or accepted instant is more than 24 hours from the original (B-15, D-11). */
  'CORRECTION_OUT_OF_RANGE',
  /** The session changed since it was read (version), or the derivation changed (approvals). */
  'ATTENDANCE_CHANGED',
  // Batch 4.6B PR-1: attendance-day approvals (API-CONTRACTS §9). Reopen and request-level codes;
  // per-item approval outcomes are reported in the result body.
  /** The approval is not in a status that allows this action (nothing was changed). */
  'APPROVAL_STATE',
  // Batch 4.6B PR-2: policy recalculation (API-CONTRACTS §10, D-1).
  /** The policy cannot take a retroactive revision (archived, or a later revision exists). */
  'RECALCULATION_NOT_ELIGIBLE',
  /** The effective date is after today or more than 62 days before it. */
  'RECALCULATION_OUT_OF_RANGE',
  /** More than 500 Person-days would be recalculated. */
  'RECALCULATION_LIMIT_EXCEEDED',
  /** A recalculation cannot change session rules (sessions snapshot them, C-1). */
  'RECALCULATION_SESSION_RULES_CHANGED',
  /** The policy, evidence or affected days changed since the preview, or it expired. */
  'RECALCULATION_PREVIEW_STALE',
  /** Another recalculation preview or commit is running; retry shortly. */
  'RECALCULATION_BUSY',
  /** The policy revisions at the recovered start differ from the voided session's (C-1). */
  'ATTENDANCE_POLICY_CHANGED',
  /** A standalone recovery would drop break pairs that a CLOCK_IN void voided (C-2). */
  'RECOVERY_BREAKS_VOIDED',
  // Phase 4.6C PR-1: allocation decisions (API-CONTRACTS §5b).
  /**
   * The interval is not currently unscheduled or ambiguous time of the Person, the target cannot
   * receive it at every instant, or a current decision already covers it (supersede that one).
   * Deliberately non-disclosing about the target assignment.
   */
  'ALLOCATION_NOT_APPLICABLE',
  /** The Person-day is waiting for recomputation; read the day again once it is current. */
  'ATTENDANCE_RECOMPUTE_PENDING',
  /** Batch 4.2 (4.2-Q4): the requested attendance number is in use or was used before. */
  'ATTENDANCE_NUMBER_UNAVAILABLE',
  /** Batch 4.2 (4.2-Q4): every five-digit attendance number has been reserved. */
  'ATTENDANCE_NUMBER_EXHAUSTED',
  /** Batch 4.2: the Person needs an attendance number before a PIN can be set. */
  'ATTENDANCE_NUMBER_REQUIRED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
] as const;
export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** Where a rejected request value came from. */
export const VALIDATION_LOCATIONS = ['body', 'query', 'params'] as const;
export const validationLocationSchema = z.enum(VALIDATION_LOCATIONS);
export type ValidationLocation = z.infer<typeof validationLocationSchema>;

/** One field-level validation problem. Never echoes the submitted value. */
export const fieldErrorSchema = z
  .object({
    location: validationLocationSchema,
    /** Dotted path inside the location, e.g. `grants.0.roleId`; empty for the whole value. */
    path: z.string(),
    code: z.string(),
    message: z.string(),
  })
  .strict();
export type FieldError = z.infer<typeof fieldErrorSchema>;

export const problemDetailsSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int().min(400).max(599),
    code: errorCodeSchema,
    detail: z.string().optional(),
    instance: z.string().optional(),
    correlationId: z.string(),
    errors: z.array(fieldErrorSchema).optional(),
    /**
     * `POSSIBLE_DUPLICATE` extension members (API-CONTRACTS.md §1). `candidates` lists only
     * records the caller may see; `hiddenCandidates` says that others exist without saying
     * who. No token is issued while hidden candidates exist and the caller cannot see them.
     */
    subject: z.enum(['person', 'engagement', 'assignment']).optional(),
    candidates: z
      .array(
        z.union([duplicateCandidateSchema, engagementCandidateSchema, assignmentCandidateSchema]),
      )
      .optional(),
    hiddenCandidates: z.boolean().optional(),
    duplicateConfirmationToken: z.string().optional(),
    /** `SCHEDULE_IMPACT` extension (Phase 3): what the refused change would strand. */
    scheduleImpact: scheduleImpactSchema.optional(),
    /** `CONFLICT` extension (Phase 3, I1): same-assignment duties the change would overlap. */
    scheduleOverlaps: z.array(scheduleOverlapSchema).optional(),
    /** `PUBLICATION_BLOCKED` / `WARNINGS_UNACKNOWLEDGED` extensions (Batch 3.2). */
    publicationProblems: z.array(publicationProblemSchema).optional(),
    publicationWarnings: z.array(publicationWarningSchema).optional(),
    /** Batch 3.5 (R5.2): with `UNDELIVERABLE_RECIPIENTS`, the people concerned (caller-covered only). */
    undeliverable: undeliverableSchema.optional(),
    /** `NOT_ELIGIBLE` and one-off `WARNINGS_UNACKNOWLEDGED` extension (Batch 3.4A). */
    eligibilityFindings: z.array(eligibilityFindingSchema).optional(),
    /** `ACTIVATION_COUNTS_CHANGED` / `CLASSIFICATION_INCOMPLETE` extension (Batch 3.4A). */
    activationCounts: activationCountsSchema.optional(),
    /** `ISSUE_DATES_REQUIRED` extension (Batch 3.8C, D-4): the records to correct. */
    unknownIssueDates: unknownIssueDatesSchema.optional(),
    /** Batch 3.4B: why a substitute is refused (`NOT_ELIGIBLE`) or what to acknowledge. */
    coverageRefusals: z.array(coverageRefusalCodeSchema).optional(),
    coverageWarnings: z.array(coverageWarningCodeSchema).optional(),
    /** Batch 4.1: why a policy could not be resolved (ids and levels only). */
    attendancePolicyDiagnostic: attendancePolicyDiagnosticSchema.optional(),
    /** Batch 4.3A: the authenticated Person's own kiosk state with a refused capture. */
    attendanceState: kioskAttendanceStateSchema.optional(),
    /** Batch 4.4: with `ALREADY_CONFIRMED`, when the existing confirmation was recorded. */
    presenceConfirmedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;

/** `type` URI for a code: `urn:iok-hrms:problem:validation-failed`. */
export function problemTypeFor(code: ErrorCode): string {
  return `urn:iok-hrms:problem:${code.toLowerCase().replaceAll('_', '-')}`;
}
