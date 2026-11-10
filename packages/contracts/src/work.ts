import { z } from 'zod';
import { calendarDateSchema, effectivePhaseSchema, recordStatusSchema } from './organization.js';
import { scheduleResolutionSchema } from './schedules.js';

/**
 * Engagements and assignments (Phase 2, Batch 2.4). Design: ARCHITECTURE.md §5-§6,
 * API-CONTRACTS.md §5, decisions P15, P17, P18, P20 and D5.
 *
 * - An **engagement** is the Person's relationship with IOK: paid (EMPLOYMENT, TEMPORARY_PAID,
 *   with the legal employer) or VOLUNTEER (no employer, no employment category).
 * - An **assignment** is the work done within one engagement: a position in a program
 *   (always, P20), optionally at a work location.
 * - Dates are calendar dates (`YYYY-MM-DD`) in America/Toronto, the end inclusive (D5). The
 *   `phase` is derived from today's Toronto date and never stored; it is `null` for CANCELLED
 *   records (entered in error), which are kept but never current.
 * - All of this is tier-1 data. No compensation, schedule or attendance data exists in Phase 2.
 *
 * Batch 2.7 adds `supervisedByMe`, `primarySupervisor` and the supervision ended with an
 * assignment or engagement (`endedSupervisionIds`). Staged: PROGRAM and ASSIGNED_PEOPLE
 * narrowing (Batch 2.8).
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const WORK_ROUTES = {
  personEngagements: (personId: string) => `/people/${personId}/engagements`,
  engagement: (id: string) => `/engagements/${id}`,
  endEngagement: (id: string) => `/engagements/${id}/end`,
  cancelEngagement: (id: string) => `/engagements/${id}/cancel`,
  engagementAssignments: (id: string) => `/engagements/${id}/assignments`,
  assignments: '/assignments',
  assignment: (id: string) => `/assignments/${id}`,
  endAssignment: (id: string) => `/assignments/${id}/end`,
  cancelAssignment: (id: string) => `/assignments/${id}/cancel`,
} as const;

export const ENGAGEMENT_KINDS = ['EMPLOYMENT', 'TEMPORARY_PAID', 'VOLUNTEER'] as const;
export const engagementKindSchema = z.enum(ENGAGEMENT_KINDS);
export type EngagementKind = z.infer<typeof engagementKindSchema>;
/** Kinds paid by the legal employer (the others have no employer). */
export const PAID_ENGAGEMENT_KINDS = ['EMPLOYMENT', 'TEMPORARY_PAID'] as const;

/** P17: descriptive only, never driving schedules, hours, benefits, pay or entitlements. */
export const EMPLOYMENT_CATEGORIES = ['FULL_TIME', 'PART_TIME', 'FIXED_TERM', 'CASUAL'] as const;
export const employmentCategorySchema = z.enum(EMPLOYMENT_CATEGORIES);

/** P18. The explanation itself is the `reason`, kept in revisions and the audit log. */
export const END_REASON_CATEGORIES = [
  'COMPLETED',
  'RESIGNED',
  'ENDED_BY_ORGANIZATION',
  'OTHER',
] as const;
export const endReasonCategorySchema = z.enum(END_REASON_CATEGORIES);

export const ASSIGNMENT_KINDS = ['REGULAR', 'SUPPLY_POOL'] as const;
export const assignmentKindSchema = z.enum(ASSIGNMENT_KINDS);

export const EFFECTIVE_STATUSES = ['ACTIVE', 'CANCELLED'] as const;
export const effectiveStatusSchema = z.enum(EFFECTIVE_STATUSES);

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
/** An administrative reason (redacted like every audit reason). */
const reason = z.string().trim().min(1).max(1000);
const justification = z.string().trim().min(1).max(1000);

/** A positive integer from a query string (no leading zeros, signs or blanks). */
function queryInt(min: number, max: number, fallback: number) {
  return z
    .string()
    .regex(/^[1-9][0-9]{0,5}$/, 'must be a positive whole number')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .optional()
    .transform((value) => value ?? fallback);
}

const datesInOrder = (start: string | null | undefined, end: string | null | undefined) =>
  !start || !end || end >= start;

const programRef = z
  .object({ id: z.uuid(), name: z.string(), status: recordStatusSchema })
  .strict();
const positionRef = z
  .object({ id: z.uuid(), title: z.string(), status: recordStatusSchema })
  .strict();
const workLocationRef = programRef;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** An assignment (tier 1). `phase` is null when CANCELLED. */
export const assignmentSchema = z
  .object({
    id: z.uuid(),
    engagementId: z.uuid(),
    person: z.object({ id: z.uuid(), displayName: z.string() }).strict(),
    kind: assignmentKindSchema,
    program: programRef,
    position: positionRef,
    workLocation: workLocationRef.nullable(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema.nullable(),
    status: effectiveStatusSchema,
    endReasonCategory: endReasonCategorySchema.nullable(),
    /**
     * Batch 2.7, on `GET /assignments` and `GET /assignments/:id` only (absent elsewhere): the
     * current (started, not ended) PRIMARY assignment supervisor, or null. Omitted (null) when
     * that Person is hidden from the caller by age protection.
     */
    primarySupervisor: z
      .object({ personId: z.uuid(), displayName: z.string() })
      .strict()
      .nullable()
      .optional(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
  })
  .strict();
export type Assignment = z.infer<typeof assignmentSchema>;

/** An engagement with its assignments (tier 1). `phase` is null when CANCELLED. */
export const engagementSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    kind: engagementKindSchema,
    legalEmployer: z.object({ id: z.uuid(), legalName: z.string() }).strict().nullable(),
    employmentCategory: employmentCategorySchema.nullable(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema.nullable(),
    status: effectiveStatusSchema,
    endReasonCategory: endReasonCategorySchema.nullable(),
    assignments: z.array(assignmentSchema),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
  })
  .strict();
export type Engagement = z.infer<typeof engagementSchema>;

export const engagementListResponseSchema = z.object({ items: z.array(engagementSchema) }).strict();
export type EngagementListResponse = z.infer<typeof engagementListResponseSchema>;

/** `GET /people/:id/engagements`. Cancelled records only on request. */
export const engagementListQuerySchema = z
  .object({ includeCancelled: z.enum(['true', 'false']).default('false') })
  .strict();
export type EngagementListQuery = z.infer<typeof engagementListQuerySchema>;

/** `POST /engagements/:id/end`: the engagement and the assignments it ended or shortened. */
export const engagementEndResponseSchema = z
  .object({
    engagement: engagementSchema,
    endedAssignmentIds: z.array(z.uuid()),
    /** Assignment supervision ended (or shortened) with those assignments (Batch 2.7). */
    endedSupervisionIds: z.array(z.uuid()),
  })
  .strict();
export type EngagementEndResponse = z.infer<typeof engagementEndResponseSchema>;

/** `POST /assignments/:id/end`. */
export const assignmentEndResponseSchema = z
  .object({
    assignment: assignmentSchema,
    /** Its supervision relationships ended (or shortened) on the same day (Batch 2.7). */
    endedSupervisionIds: z.array(z.uuid()),
  })
  .strict();
export type AssignmentEndResponse = z.infer<typeof assignmentEndResponseSchema>;

export const ASSIGNMENTS_PAGE_SIZE_MAX = 100;
export const ASSIGNMENT_PHASE_FILTERS = ['current', 'upcoming', 'ended'] as const;
export const ASSIGNMENT_SORT_FIELDS = ['startDate', 'person', 'program'] as const;

/**
 * `GET /assignments`. Cancelled assignments are never listed. `supervisedByMe=true` (Batch 2.7)
 * keeps the assignments the caller's own linked Person currently supervises (the assignment
 * itself, or its holder generally); without a linked Person it matches nothing.
 */
export const assignmentListQuerySchema = z
  .object({
    programId: z.uuid().optional(),
    positionId: z.uuid().optional(),
    workLocationId: z.uuid().optional(),
    kind: assignmentKindSchema.optional(),
    supervisedByMe: z.enum(['true', 'false']).optional(),
    phase: z.enum(ASSIGNMENT_PHASE_FILTERS).default('current'),
    sort: z.enum(ASSIGNMENT_SORT_FIELDS).default('startDate'),
    order: z.enum(['asc', 'desc']).default('asc'),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, ASSIGNMENTS_PAGE_SIZE_MAX, 25),
  })
  .strict();
export type AssignmentListQuery = z.infer<typeof assignmentListQuerySchema>;

export const assignmentListResponseSchema = z
  .object({
    items: z.array(assignmentSchema),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  })
  .strict();
export type AssignmentListResponse = z.infer<typeof assignmentListResponseSchema>;

/** An assignment as summarized in the people directory (current or upcoming only). */
export const personAssignmentSummarySchema = z
  .object({
    id: z.uuid(),
    program: z.object({ id: z.uuid(), name: z.string() }).strict(),
    position: z.object({ id: z.uuid(), title: z.string() }).strict(),
    phase: effectivePhaseSchema,
  })
  .strict();
export type PersonAssignmentSummary = z.infer<typeof personAssignmentSummarySchema>;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * `POST /people/:id/engagements` (`workforce.manage`, organization-wide). Paid kinds default to
 * the sole active legal employer; VOLUNTEER takes no employer and no employment category.
 * `concurrentJustification` (canonical name; ARCHITECTURE §5.3 called it
 * `concurrentEngagementJustification`) confirms an overlapping engagement of the same kind after
 * `409 POSSIBLE_DUPLICATE` (P15).
 */
export const createEngagementRequestSchema = z
  .object({
    kind: engagementKindSchema,
    legalEmployerId: z.uuid().optional(),
    employmentCategory: employmentCategorySchema.optional(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.optional(),
    concurrentJustification: justification.optional(),
  })
  .strict()
  .refine((b) => datesInOrder(b.startDate, b.endDate), {
    message: 'must not be before the start date',
    path: ['endDate'],
  })
  .refine((b) => b.kind !== 'VOLUNTEER' || b.legalEmployerId === undefined, {
    message: 'a volunteer engagement has no legal employer',
    path: ['legalEmployerId'],
  })
  .refine((b) => b.kind !== 'VOLUNTEER' || b.employmentCategory === undefined, {
    message: 'a volunteer engagement has no employment category',
    path: ['employmentCategory'],
  });
export type CreateEngagementRequest = z.infer<typeof createEngagementRequestSchema>;

/**
 * `PATCH /engagements/:id`: a correction, with a reason. `null` clears an optional field.
 * Kind and employer never change. When the dates change and the corrected engagement still
 * overlaps another of its kind, a fresh `concurrentJustification` is required in this request;
 * a justification stored by an earlier create or correction is never reused.
 */
export const updateEngagementRequestSchema = z
  .object({
    version,
    startDate: calendarDateSchema.optional(),
    endDate: calendarDateSchema.nullable().optional(),
    employmentCategory: employmentCategorySchema.nullable().optional(),
    concurrentJustification: justification.optional(),
    reason,
  })
  .strict()
  .refine(
    (b) =>
      b.startDate !== undefined || b.endDate !== undefined || b.employmentCategory !== undefined,
    { message: 'must change at least one field', path: ['startDate'] },
  );
export type UpdateEngagementRequest = z.infer<typeof updateEngagementRequestSchema>;

/** End an engagement or an assignment (inclusive last day, P18 category, reason). */
export const endRecordRequestSchema = z
  .object({
    version,
    endDate: calendarDateSchema,
    endReasonCategory: endReasonCategorySchema,
    reason,
    /** Batch 3.2 (R4): resolves `409 SCHEDULE_IMPACT`; needs an Idempotency-Key. */
    scheduleResolution: scheduleResolutionSchema.optional(),
  })
  .strict();
export type EndRecordRequest = z.infer<typeof endRecordRequestSchema>;

/** Cancel (entered in error). */
export const cancelRecordRequestSchema = z.object({ version, reason }).strict();
export type CancelRecordRequest = z.infer<typeof cancelRecordRequestSchema>;

/** Cancel an engagement or assignment; Batch 3.2 adds `scheduleResolution` (R4.4). */
export const cancelWorkRecordRequestSchema = z
  .object({ version, reason, scheduleResolution: scheduleResolutionSchema.optional() })
  .strict();
export type CancelWorkRecordRequest = z.infer<typeof cancelWorkRecordRequestSchema>;

/**
 * `POST /engagements/:id/assignments`. Position, program (required, P20) and work location
 * must be active; the dates must lie within the engagement's. `duplicateJustification` confirms
 * an exact duplicate (same engagement, position, program and kind, overlapping dates).
 */
export const createAssignmentRequestSchema = z
  .object({
    kind: assignmentKindSchema.default('REGULAR'),
    positionId: z.uuid(),
    programId: z.uuid(),
    workLocationId: z.uuid().optional(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.optional(),
    duplicateJustification: justification.optional(),
  })
  .strict()
  .refine((b) => datesInOrder(b.startDate, b.endDate), {
    message: 'must not be before the start date',
    path: ['endDate'],
  });
export type CreateAssignmentRequest = z.infer<typeof createAssignmentRequestSchema>;

/**
 * `PATCH /assignments/:id`: a correction, with a reason. A program change is a transfer and
 * needs `assignments.manage` covering both programs. When the kind, position, program or dates
 * change and the result is an exact duplicate of another assignment, a fresh
 * `duplicateJustification` is required in this request; an earlier one is never reused.
 */
export const updateAssignmentRequestSchema = z
  .object({
    version,
    kind: assignmentKindSchema.optional(),
    positionId: z.uuid().optional(),
    programId: z.uuid().optional(),
    workLocationId: z.uuid().nullable().optional(),
    startDate: calendarDateSchema.optional(),
    endDate: calendarDateSchema.nullable().optional(),
    duplicateJustification: justification.optional(),
    reason,
    /** Batch 3.2 (R4, R4.5): resolves `409 SCHEDULE_IMPACT`; needs an Idempotency-Key. */
    scheduleResolution: scheduleResolutionSchema.optional(),
  })
  .strict()
  .refine(
    (b) =>
      [b.kind, b.positionId, b.programId, b.workLocationId, b.startDate, b.endDate].some(
        (v) => v !== undefined,
      ),
    { message: 'must change at least one field', path: ['positionId'] },
  );
export type UpdateAssignmentRequest = z.infer<typeof updateAssignmentRequestSchema>;

// ---------------------------------------------------------------------------
// Duplicate candidates (409 POSSIBLE_DUPLICATE)
// ---------------------------------------------------------------------------

/** An overlapping engagement of the same kind (the Person is visible to the caller). */
export const engagementCandidateSchema = z
  .object({
    id: z.uuid(),
    kind: engagementKindSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema,
    /** Same kind, employer and start date: an identical engagement. */
    identical: z.boolean(),
  })
  .strict();
export type EngagementCandidate = z.infer<typeof engagementCandidateSchema>;

/** An existing assignment with the same engagement, position, program and kind. */
export const assignmentCandidateSchema = z
  .object({
    id: z.uuid(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema,
  })
  .strict();
export type AssignmentCandidate = z.infer<typeof assignmentCandidateSchema>;
