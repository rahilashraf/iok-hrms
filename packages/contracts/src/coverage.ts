import { z } from 'zod';
import { calendarDateSchema } from './organization.js';
import {
  eligibilityEnforcementStateSchema,
  eligibilityFindingSchema,
  undeliverableSchema,
  wallTimeSchema,
} from './schedules.js';

/**
 * Supply coverage: Phase 3, Batch 3.4B (ARCHITECTURE §4.3–4.5, §6; refinements R2, R4, R6;
 * clarifications R12; decisions S12–S15, S20, S22, S28, S42; owner decisions Q2–Q4). The
 * reconciliation of API-CONTRACTS §4 with R12 and §10.2 is in docs/phase-3/BATCH-3.4B-NOTES.md.
 *
 * - **Requests** (`coverage-requirements`) are `EXPLORING` (speculative: no effect on anyone)
 *   or `RELEASED` (the holder will not work the interval; effective once published), then
 *   `WITHDRAWN`, `CANCELLED` (the duty was cancelled) or `SUPERSEDED` (workforce impact).
 * - **Coverage** is `PROPOSED` (a candidate while exploring), `DRAFT` (to be confirmed by
 *   publication), `CONFIRMED`, `RELEASED` (staged until published, Q4), `CANCELLED` or
 *   `SUPERSEDED`. Intervals are immutable (P34B-1).
 * - Inputs are local wall times on the duty's date (overnight duties: a time after midnight
 *   belongs to the next calendar day). Responses carry both instants and local times.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
const reason = z.string().trim().min(1).max(500);
/** S22: a short optional note, redacted by the server; never medical details. */
const note = z.string().trim().min(1).max(300);

export const COVERAGE_ROUTES = {
  board: '/schedules/coverage',
  requirements: (occurrenceId: string) =>
    `/schedules/occurrences/${occurrenceId}/coverage-requirements`,
  releaseRequirement: (id: string) => `/schedules/coverage-requirements/${id}/release`,
  withdrawRequirement: (id: string) => `/schedules/coverage-requirements/${id}/withdraw`,
  cancelRequirement: (id: string) => `/schedules/coverage-requirements/${id}/cancel`,
  candidates: (id: string) => `/schedules/coverage-requirements/${id}/candidates`,
  assignments: (id: string) => `/schedules/coverage-requirements/${id}/assignments`,
  stage: (id: string) => `/schedules/coverage-assignments/${id}/stage`,
  releaseCoverage: (id: string) => `/schedules/coverage-assignments/${id}/release`,
  cancelCoverage: (id: string) => `/schedules/coverage-assignments/${id}/cancel`,
} as const;

export const COVERAGE_REASON_CATEGORIES = [
  'UNAVAILABLE',
  'ILLNESS',
  'LEAVE',
  'TRAINING',
  'OTHER',
] as const;
export const coverageReasonCategorySchema = z.enum(COVERAGE_REASON_CATEGORIES);
export type CoverageReasonCategory = z.infer<typeof coverageReasonCategorySchema>;

export const COVERAGE_RELEASE_STATES = [
  'EXPLORING',
  'RELEASED',
  'WITHDRAWN',
  'CANCELLED',
  'SUPERSEDED',
] as const;
export const coverageReleaseStateSchema = z.enum(COVERAGE_RELEASE_STATES);
export type CoverageReleaseState = z.infer<typeof coverageReleaseStateSchema>;

export const COVERAGE_STATUSES = [
  'PROPOSED',
  'DRAFT',
  'CONFIRMED',
  'RELEASED',
  'CANCELLED',
  'SUPERSEDED',
] as const;
export const coverageStatusSchema = z.enum(COVERAGE_STATUSES);
export type CoverageStatus = z.infer<typeof coverageStatusSchema>;

export const COVERAGE_PAY_ARRANGEMENTS = [
  'INCLUDED_IN_SALARY',
  'SEPARATELY_PAID',
  'UNPAID_VOLUNTEER',
  'TO_BE_DETERMINED',
] as const;
export const coveragePayArrangementSchema = z.enum(COVERAGE_PAY_ARRANGEMENTS);
export type CoveragePayArrangement = z.infer<typeof coveragePayArrangementSchema>;

/** Derived only for `RELEASED` requests (R12.2). */
export const COVERAGE_FILL_STATUSES = ['OPEN', 'PARTIALLY_COVERED', 'COVERED'] as const;
export const coverageFillStatusSchema = z.enum(COVERAGE_FILL_STATUSES);
export type CoverageFillStatus = z.infer<typeof coverageFillStatusSchema>;

/**
 * Warnings about a substitute that need acknowledgement plus a reason (S13 tiers 2 and 3;
 * P34A-16): advisory requirement unmet, qualification expiring within 30 days, a different
 * position (P34B-6).
 */
export const COVERAGE_WARNING_CODES = [
  'ELIGIBILITY_ADVISORY_UNMET',
  'QUALIFICATION_EXPIRING',
  'POSITION_DIFFERENT',
] as const;
export const coverageWarningCodeSchema = z.enum(COVERAGE_WARNING_CODES);
export type CoverageWarningCode = z.infer<typeof coverageWarningCodeSchema>;

/**
 * Structural reasons a substitute is never allowed (`422 NOT_ELIGIBLE`, no override): the
 * assignment is not ACTIVE, not current on the duty's date or in another program (S12); the
 * substitute is the holder; a volunteer would cover paid work (S14); an age-protected Person on
 * a program-managed slot duty (R-M3). Qualification refusals use the 3.4A codes.
 */
export const COVERAGE_REFUSAL_CODES = [
  'ASSIGNMENT_NOT_ACTIVE',
  'ASSIGNMENT_NOT_CURRENT',
  'WRONG_PROGRAM',
  'SELF_COVERAGE',
  'VOLUNTEER_FOR_PAID',
  'PROTECTED_PERSON_SLOT',
  'SAFEGUARDING_REQUIREMENT_UNMET',
  'REQUIREMENT_UNCLASSIFIED',
] as const;
export const coverageRefusalCodeSchema = z.enum(COVERAGE_REFUSAL_CODES);
export type CoverageRefusalCode = z.infer<typeof coverageRefusalCodeSchema>;

// ---------------------------------------------------------------------------
// Requests (bodies)
// ---------------------------------------------------------------------------

/** `POST /schedules/occurrences/:id/coverage-requirements` (§4 + §10.2). */
export const createCoverageRequirementRequestSchema = z
  .strictObject({
    /** Both or neither; neither = the whole duty. */
    localStartTime: wallTimeSchema.optional(),
    localEndTime: wallTimeSchema.optional(),
    reasonCategory: coverageReasonCategorySchema,
    note: note.optional(),
    /** §10.2: default `EXPLORING`. `RELEASED` needs someone other than the holder (R6, R12). */
    releaseState: z.enum(['EXPLORING', 'RELEASED']).default('EXPLORING'),
  })
  .refine((v) => (v.localStartTime === undefined) === (v.localEndTime === undefined), {
    path: ['localEndTime'],
    message: 'give both localStartTime and localEndTime, or neither',
  });
export type CreateCoverageRequirementRequest = z.infer<
  typeof createCoverageRequirementRequestSchema
>;

/** `POST /schedules/coverage-requirements/:id/release`: EXPLORING → RELEASED (pending). */
export const releaseCoverageRequirementRequestSchema = z.strictObject({
  version,
  reasonCategory: coverageReasonCategorySchema,
  note: note.optional(),
});
export type ReleaseCoverageRequirementRequest = z.infer<
  typeof releaseCoverageRequirementRequestSchema
>;

/** `POST …/withdraw` (and its alias `…/cancel`, P34B-2). */
export const withdrawCoverageRequirementRequestSchema = z.strictObject({ version, reason });
export type WithdrawCoverageRequirementRequest = z.infer<
  typeof withdrawCoverageRequirementRequestSchema
>;

/** `POST /schedules/coverage-requirements/:id/assignments` (§4 + §10.2). */
export const createCoverageAssignmentRequestSchema = z.strictObject({
  substituteAssignmentId: z.uuid(),
  localStartTime: wallTimeSchema,
  localEndTime: wallTimeSchema,
  payArrangement: coveragePayArrangementSchema,
  /** Default: `PROPOSED` while the request is EXPLORING, `DRAFT` while RELEASED (P34B-4). */
  status: z.enum(['PROPOSED', 'DRAFT']).optional(),
  acknowledgeWarnings: z.array(coverageWarningCodeSchema).max(3).optional(),
  /** Required when a warning is acknowledged (P34A-16); redacted and audited. */
  eligibilityAcknowledgementReason: reason.optional(),
});
export type CreateCoverageAssignmentRequest = z.infer<typeof createCoverageAssignmentRequestSchema>;

/** Q2: `POST /schedules/coverage-assignments/:id/stage`: PROPOSED → DRAFT. */
export const stageCoverageAssignmentRequestSchema = z.strictObject({
  version,
  acknowledgeWarnings: z.array(coverageWarningCodeSchema).max(3).optional(),
  eligibilityAcknowledgementReason: reason.optional(),
});
export type StageCoverageAssignmentRequest = z.infer<typeof stageCoverageAssignmentRequestSchema>;

/** Q4: `POST /schedules/coverage-assignments/:id/release`: CONFIRMED → RELEASED (pending). */
export const releaseCoverageAssignmentRequestSchema = z.strictObject({
  version,
  reasonCategory: coverageReasonCategorySchema,
  note: note.optional(),
});
export type ReleaseCoverageAssignmentRequest = z.infer<
  typeof releaseCoverageAssignmentRequestSchema
>;

/** `POST /schedules/coverage-assignments/:id/cancel`: PROPOSED or DRAFT only (never published). */
export const cancelCoverageAssignmentRequestSchema = z.strictObject({
  version,
  reason: reason.optional(),
});
export type CancelCoverageAssignmentRequest = z.infer<typeof cancelCoverageAssignmentRequestSchema>;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export const coverageIntervalSchema = z
  .object({
    startAt: isoDateTime,
    endAt: isoDateTime,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
  })
  .strict();
export type CoverageInterval = z.infer<typeof coverageIntervalSchema>;

/**
 * The substitute's other commitments at the same time (I7). Another program's duties are
 * `BUSY` with a time range only (S29); `authorized` says whether an overlap authorization
 * applies (S9; Q3 for coverage).
 */
export const coverageConflictSchema = z
  .object({
    startAt: isoDateTime,
    endAt: isoDateTime,
    authorized: z.boolean(),
  })
  .strict();

export const coverageEligibilitySchema = z
  .object({
    enforcement: eligibilityEnforcementStateSchema,
    /** Blocking refusals that apply now (empty when allowed). */
    refusals: z.array(coverageRefusalCodeSchema),
    /** Warnings needing acknowledgement plus a reason. */
    warnings: z.array(coverageWarningCodeSchema),
    /** Unmet or expiring requirements (P34A-2 disclosure rules; assignmentId = the substitute's). */
    findings: z.array(eligibilityFindingSchema),
    positionDifferent: z.boolean(),
  })
  .strict();
export type CoverageEligibility = z.infer<typeof coverageEligibilitySchema>;

export const coveragePersonSchema = z
  .object({ personId: z.uuid(), displayName: z.string() })
  .strict();

export const coverageAssignmentSchema = z
  .object({
    id: z.uuid(),
    requirementId: z.uuid(),
    occurrenceId: z.uuid(),
    programId: z.uuid(),
    /** Withheld (null) when the reader may not see the substitute's assignment or Person. */
    substituteAssignmentId: z.uuid().nullable(),
    substitute: coveragePersonSchema.nullable(),
    substituteWithheld: z.boolean(),
    interval: coverageIntervalSchema,
    status: coverageStatusSchema,
    publishedStatus: coverageStatusSchema.nullable(),
    /** A change awaits publication (confirmation, or a staged release). */
    pending: z.boolean(),
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    /** S15: only with `schedules.read_coverage_terms` covering the program. */
    payArrangement: coveragePayArrangementSchema.nullable(),
    termsWithheld: z.boolean(),
    selfPrepared: z.boolean(),
    /** Managers only (working access): the current evaluation and conflicts (never snapshots). */
    eligibility: coverageEligibilitySchema.nullable(),
    conflicts: z.array(coverageConflictSchema).nullable(),
    /**
     * Batch 3.5 (R5.2; P35-12): the holder and this substitute, if either could not see the
     * in-app notice when this coverage is published (working readers only; null otherwise).
     */
    undeliverable: undeliverableSchema.nullable(),
    version,
  })
  .strict();
export type CoverageAssignment = z.infer<typeof coverageAssignmentSchema>;

export const coveragePublishedSchema = z
  .object({
    releaseState: coverageReleaseStateSchema,
    fill: coverageFillStatusSchema.nullable(),
    /** R12.3 published uncovered gaps: published RELEASED − published CONFIRMED coverage. */
    uncovered: z.array(coverageIntervalSchema),
  })
  .strict();

export const coverageRequirementSchema = z
  .object({
    id: z.uuid(),
    occurrenceId: z.uuid(),
    programId: z.uuid(),
    holderAssignmentId: z.uuid(),
    holder: coveragePersonSchema,
    localDate: calendarDateSchema,
    interval: coverageIntervalSchema,
    releaseState: coverageReleaseStateSchema,
    /** Working fill status (RELEASED only): from CONFIRMED coverage that is not being released. */
    fill: coverageFillStatusSchema.nullable(),
    /** Working uncovered parts (RELEASED only). */
    uncovered: z.array(coverageIntervalSchema),
    published: coveragePublishedSchema.nullable(),
    pending: z.boolean(),
    /** Category only, to readers with working access (PERMISSIONS §4); notes are never returned. */
    reasonCategory: coverageReasonCategorySchema.nullable(),
    selfPrepared: z.boolean(),
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    coverage: z.array(coverageAssignmentSchema),
    /**
     * Batch 3.5 (R5.2; P35-12): the holder and live substitutes who could not see the in-app
     * notice when this is published (working readers only; null otherwise). Acknowledged at
     * publication, not here.
     */
    undeliverable: undeliverableSchema.nullable(),
    version,
  })
  .strict();
export type CoverageRequirement = z.infer<typeof coverageRequirementSchema>;

/** At most this many requests per board page. */
export const COVERAGE_BOARD_LIMIT = 200;
export const COVERAGE_BOARD_STATES = [
  'EXPLORING',
  'RELEASED',
  'OPEN',
  'PARTIALLY_COVERED',
  'COVERED',
] as const;

/** `GET /schedules/coverage?programId&from&to&state` (S8: at most 93 days). */
export const coverageBoardQuerySchema = z
  .strictObject({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    state: z.enum(COVERAGE_BOARD_STATES).optional(),
    limit: z.coerce.number().int().min(1).max(COVERAGE_BOARD_LIMIT).default(100),
    cursor: z.string().min(1).max(200).optional(),
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type CoverageBoardQuery = z.infer<typeof coverageBoardQuerySchema>;

export const coverageBoardResponseSchema = z
  .object({ items: z.array(coverageRequirementSchema), nextCursor: z.string().nullable() })
  .strict();
export type CoverageBoardResponse = z.infer<typeof coverageBoardResponseSchema>;

/** At most this many candidates per page. */
export const COVERAGE_CANDIDATE_LIMIT = 100;

/** `GET /schedules/coverage-requirements/:id/candidates`. */
export const coverageCandidatesQuerySchema = z
  .strictObject({
    /** The interval to evaluate conflicts for (default: the whole request). */
    localStartTime: wallTimeSchema.optional(),
    localEndTime: wallTimeSchema.optional(),
    limit: z.coerce.number().int().min(1).max(COVERAGE_CANDIDATE_LIMIT).default(50),
    cursor: z.string().min(1).max(200).optional(),
  })
  .refine((v) => (v.localStartTime === undefined) === (v.localEndTime === undefined), {
    path: ['localEndTime'],
    message: 'give both localStartTime and localEndTime, or neither',
  });
export type CoverageCandidatesQuery = z.infer<typeof coverageCandidatesQuerySchema>;

export const coverageCandidateSchema = z
  .object({
    assignmentId: z.uuid(),
    person: coveragePersonSchema,
    kind: z.enum(['REGULAR', 'SUPPLY_POOL']),
    positionId: z.uuid(),
    eligibility: coverageEligibilitySchema,
    /** Same-assignment commitments make the candidate unavailable (I5). */
    unavailable: z.boolean(),
    /** Overlaps with the Person's other assignments (I7): need an authorization to publish. */
    conflicts: z.array(coverageConflictSchema),
  })
  .strict();
export type CoverageCandidate = z.infer<typeof coverageCandidateSchema>;

export const coverageCandidatesResponseSchema = z
  .object({
    requirementId: z.uuid(),
    interval: coverageIntervalSchema,
    items: z.array(coverageCandidateSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type CoverageCandidatesResponse = z.infer<typeof coverageCandidatesResponseSchema>;
