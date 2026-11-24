import { z } from 'zod';
import { classifiedEnforcementSchema, requirementEnforcementSchema } from './enforcement.js';
import { calendarDateSchema } from './organization.js';

/**
 * Scheduling: Phase 3, Batch 3.1A (core scheduling backend). Design: docs/phase-3/ARCHITECTURE.md
 * §2–§4, §8, §10, §12; API-CONTRACTS.md §1–§2; decisions S1–S6, S11, S17–S19, S24, S25, S29/S39.
 *
 * - Inputs are **local dates and wall times** in the organization's zone (America/Toronto,
 *   P47). Clients never send offsets or instants: every request schema is strict, so an
 *   extra field (an offset, `startAt`) is refused (SA13). Responses carry both the local
 *   fields and the instants (ISO 8601 with offset) computed by the server (S5).
 * - Batch 3.1A creates **drafts** only. Publication (`schedules.publish`), discarding a draft
 *   change, the impact resolutions and moving future duties are Batch 3.2; coverage is 3.4.
 * - A duty is visible when `schedules.read` covers its assignment (Phase 2 assignment
 *   predicate) and age protection allows its Person. Managers (`schedules.manage` covering the
 *   assignment, `workforce.read` covering the Person) see working copies; other readers see
 *   published revisions only (none exist before Batch 3.2). SELF grants do not reach these
 *   routes (the own schedule is `/me/schedule`, Batch 3.5).
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const SCHEDULE_ROUTES = {
  templates: '/schedules/templates',
  template: (id: string) => `/schedules/templates/${id}`,
  activateTemplate: (id: string) => `/schedules/templates/${id}/activate`,
  extendTemplate: (id: string) => `/schedules/templates/${id}/extend`,
  endTemplate: (id: string) => `/schedules/templates/${id}/end`,
  cancelTemplate: (id: string) => `/schedules/templates/${id}/cancel`,
  occurrences: '/schedules/occurrences',
  bulkOccurrences: '/schedules/occurrences/bulk',
  occurrence: (id: string) => `/schedules/occurrences/${id}`,
  occurrenceRevisions: (id: string) => `/schedules/occurrences/${id}/revisions`,
  cancelOccurrence: (id: string) => `/schedules/occurrences/${id}/cancel`,
  /** Batch 3.1B: the Salah timetable over responsibility slots (R13, S40). */
  timetable: '/schedules/series/timetable',
  /** Batch 3.2: publication (S7, S8, S10; R6) and pending-change discard. */
  publications: '/schedules/publications',
  publicationPreview: '/schedules/publications/preview',
  awaitingOtherPublisher: '/schedules/publications/awaiting-other-publisher',
  discardChange: (id: string) => `/schedules/occurrences/${id}/discard-change`,
  /** Batch 3.2 (S16): position-change helper. */
  moveFutureDuties: (assignmentId: string) =>
    `/schedules/assignments/${assignmentId}/move-future-duties`,
  /** Batch 3.8C (D-2): the non-mutating preview of a move, with its `previewToken`. */
  moveFutureDutiesPreview: (assignmentId: string) =>
    `/schedules/assignments/${assignmentId}/move-future-duties/preview`,
  /** Batch 3.3: overlaps between a Person's assignments and their authorizations (S9, S10). */
  overlaps: '/schedules/overlaps',
  overlapAuthorizations: '/schedules/overlap-authorizations',
  revokeOverlapAuthorization: (id: string) => `/schedules/overlap-authorizations/${id}/revoke`,
  /** Batch 3.5: the Phase 4 contract (ARCHITECTURE §14.1, R12.3). */
  expectedSegments: '/schedules/expected-segments',
} as const;

/** S3: materialization horizon (26 weeks). */
export const SCHEDULE_HORIZON_DAYS = 182;
/** S3: a template is flagged when its materialized horizon is within 4 weeks of today. */
export const SCHEDULE_HORIZON_WARNING_DAYS = 28;
/** S8: the widest range a duty list or publication covers. */
export const SCHEDULE_MAX_RANGE_DAYS = 93;
/** S23: bulk one-off creation limit. */
export const SCHEDULE_BULK_LIMIT = 200;
/** Template preview returned on creation (API-CONTRACTS §1). */
export const SCHEDULE_PREVIEW_WEEKS = 8;

export const TEMPLATE_STATUSES = ['DRAFT', 'ACTIVE', 'ENDED', 'CANCELLED'] as const;
export const templateStatusSchema = z.enum(TEMPLATE_STATUSES);
export type TemplateStatus = z.infer<typeof templateStatusSchema>;

export const OCCURRENCE_STATUSES = ['DRAFT', 'PUBLISHED', 'CANCELLED'] as const;
export const occurrenceStatusSchema = z.enum(OCCURRENCE_STATUSES);
export type OccurrenceStatus = z.infer<typeof occurrenceStatusSchema>;

/** Batch 3.2: `SUCCESSION` duties are created by a schedule-impact resolution (R4). */
export const OCCURRENCE_ORIGINS = ['TEMPLATE', 'ONE_OFF', 'SUCCESSION'] as const;
export const occurrenceOriginSchema = z.enum(OCCURRENCE_ORIGINS);

/** S5: flags on a duty whose wall times met a daylight-saving change. */
export const DST_FLAG_VALUES = [
  'DST_SHIFTED',
  'DST_AMBIGUOUS_RESOLVED',
  'DST_DURATION_CHANGED',
] as const;
export const dstFlagSchema = z.enum(DST_FLAG_VALUES);

export const SCHEDULE_CHANGE_REASONS = [
  'CREATED',
  'EDITED',
  'TEMPLATE_CHANGED',
  'EXCEPTION',
  'ASSIGNMENT_IMPACT',
  'CANCELLED',
  'DISCARDED',
  'CORRECTION',
  /** Batch 3.1B: the slot's holder changed; the successor duty references this one. */
  'REASSIGNED',
  /** Batch 3.2: the revision that turned a never-published draft into a published duty. */
  'PUBLISHED',
] as const;
export const scheduleChangeReasonSchema = z.enum(SCHEDULE_CHANGE_REASONS);

export const SCHEDULE_EXCEPTION_CATEGORIES = [
  'CANCELLED_DATE',
  'TIME_CHANGED',
  'LOCATION_CHANGED',
  'ADDED_DATE',
] as const;
export const scheduleExceptionCategorySchema = z.enum(SCHEDULE_EXCEPTION_CATEGORIES);

/** Owner decision D2 (2026-11-09): the structured reason an individual duty is cancelled. */
export const SCHEDULE_CANCELLATION_CATEGORIES = [
  'ILLNESS',
  'ABSENCE',
  'SCHEDULE_CHANGE',
  'PROGRAM_CHANGE',
  'ASSIGNMENT_ENDED',
  'ENTERED_IN_ERROR',
  'OTHER',
] as const;
export const scheduleCancellationCategorySchema = z.enum(SCHEDULE_CANCELLATION_CATEGORIES);
export type ScheduleCancellationCategory = z.infer<typeof scheduleCancellationCategorySchema>;

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
/** `HH:MM`, 24-hour wall time in the organization's zone. */
export const wallTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a 24-hour wall time HH:MM');
/** An administrative reason (redacted like every audit reason). */
const reason = z.string().trim().min(1).max(500);
const label = z.string().trim().min(1).max(100);
const endDayOffset = z.union([z.literal(0), z.literal(1)]);
const weekdays = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((days) => new Set(days).size === days.length, 'weekdays must not repeat');

const datesInOrder = (start: string | null | undefined, end: string | null | undefined) =>
  !start || !end || end >= start;

// ---------------------------------------------------------------------------
// Templates (API-CONTRACTS §1)
// ---------------------------------------------------------------------------

export const createTemplateRequestSchema = z
  .strictObject({
    assignmentId: z.uuid(),
    label: label.optional(),
    /** Defaults to the assignment's work location. Must be active and linked to the program. */
    workLocationId: z.uuid().nullable().optional(),
    weekdays,
    intervalWeeks: z.number().int().min(1).max(4).default(1),
    /** The week every-N-weeks counts from; defaults to `startDate`. */
    anchorDate: calendarDateSchema.optional(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable().optional(),
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset: endDayOffset.default(0),
  })
  .refine((v) => datesInOrder(v.startDate, v.endDate), {
    path: ['endDate'],
    message: 'must not be before the start date',
  });
export type CreateTemplateRequest = z.infer<typeof createTemplateRequestSchema>;

export const updateTemplateRequestSchema = z
  .strictObject({
    version,
    label: label.nullable().optional(),
    workLocationId: z.uuid().nullable().optional(),
    weekdays: weekdays.optional(),
    intervalWeeks: z.number().int().min(1).max(4).optional(),
    anchorDate: calendarDateSchema.optional(),
    startDate: calendarDateSchema.optional(),
    endDate: calendarDateSchema.nullable().optional(),
    localStartTime: wallTimeSchema.optional(),
    localEndTime: wallTimeSchema.optional(),
    endDayOffset: endDayOffset.optional(),
    /** ACTIVE templates: duties from this date (default today) are regenerated. */
    effectiveFrom: calendarDateSchema.optional(),
    reason,
  })
  .refine((v) => datesInOrder(v.startDate, v.endDate), {
    path: ['endDate'],
    message: 'must not be before the start date',
  });
export type UpdateTemplateRequest = z.infer<typeof updateTemplateRequestSchema>;

export const activateTemplateRequestSchema = z.strictObject({ version });
export type ActivateTemplateRequest = z.infer<typeof activateTemplateRequestSchema>;

export const extendTemplateRequestSchema = z.strictObject({ through: calendarDateSchema });
export type ExtendTemplateRequest = z.infer<typeof extendTemplateRequestSchema>;

export const endTemplateRequestSchema = z.strictObject({
  version,
  endDate: calendarDateSchema,
  reason,
});
export type EndTemplateRequest = z.infer<typeof endTemplateRequestSchema>;

export const cancelTemplateRequestSchema = z.strictObject({ version, reason });
export type CancelTemplateRequest = z.infer<typeof cancelTemplateRequestSchema>;

export const templateListQuerySchema = z.strictObject({
  programId: z.uuid().optional(),
  assignmentId: z.uuid().optional(),
  status: templateStatusSchema.optional(),
});
export type TemplateListQuery = z.infer<typeof templateListQuerySchema>;

export const templateRevisionSummarySchema = z
  .object({
    revision: z.number().int().min(1),
    changeReason: scheduleChangeReasonSchema,
    reasonNote: z.string().nullable(),
    recordedAt: isoDateTime,
  })
  .strict();

export const scheduleTemplateSchema = z
  .object({
    id: z.uuid(),
    assignmentId: z.uuid(),
    personId: z.uuid(),
    programId: z.uuid(),
    label: z.string().nullable(),
    workLocationId: z.uuid().nullable(),
    weekdays: z.array(z.number().int().min(1).max(7)),
    intervalWeeks: z.number().int().min(1).max(4),
    anchorDate: calendarDateSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset,
    /** The last date duties were materialized for (null: none yet). */
    materializedThrough: calendarDateSchema.nullable(),
    /** S3: an active template whose horizon is within 4 weeks of today (extend it). */
    horizonWarning: z.boolean(),
    status: templateStatusSchema,
    /** Prepared by its own holder (R6, S39): another person must publish its duties. */
    selfPrepared: z.boolean(),
    revision: z.number().int().min(1),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
    /** On `GET /schedules/templates/:id` only. */
    revisions: z.array(templateRevisionSummarySchema).optional(),
  })
  .strict();
export type ScheduleTemplate = z.infer<typeof scheduleTemplateSchema>;

export const templateListResponseSchema = z
  .object({ items: z.array(scheduleTemplateSchema) })
  .strict();
export type TemplateListResponse = z.infer<typeof templateListResponseSchema>;

/** A date the rule would produce (no data written). */
export const templatePreviewItemSchema = z
  .object({
    localDate: calendarDateSchema,
    startAt: isoDateTime.nullable(),
    endAt: isoDateTime.nullable(),
    dstFlags: z.array(dstFlagSchema),
    /** Set when the wall times cannot form a valid duty on this date (e.g. > 24 h). */
    problem: z.string().nullable(),
  })
  .strict();

export const templateCreatedResponseSchema = z
  .object({ template: scheduleTemplateSchema, preview: z.array(templatePreviewItemSchema) })
  .strict();
export type TemplateCreatedResponse = z.infer<typeof templateCreatedResponseSchema>;

/** A duty a template change did not touch (detached: changed individually, §2.2). */
export const templateConflictSchema = z
  .object({ occurrenceId: z.uuid(), localDate: calendarDateSchema, reason: z.literal('DETACHED') })
  .strict();

/** A date skipped during materialization because its duty would be invalid (S4). */
export const materializationSkipSchema = z
  .object({ localDate: calendarDateSchema, problem: z.string() })
  .strict();

export const templateChangeResponseSchema = z
  .object({
    template: scheduleTemplateSchema,
    /** Duties given a new draft revision. */
    changed: z.number().int().min(0),
    /** Duties cancelled (draft revision). */
    cancelled: z.number().int().min(0),
    /** Duties created. */
    created: z.number().int().min(0),
    conflicts: z.array(templateConflictSchema),
    skipped: z.array(materializationSkipSchema),
  })
  .strict();
export type TemplateChangeResponse = z.infer<typeof templateChangeResponseSchema>;

export const materializeResponseSchema = z
  .object({
    template: scheduleTemplateSchema,
    materialized: z.number().int().min(0),
    skipped: z.array(materializationSkipSchema),
  })
  .strict();
export type MaterializeResponse = z.infer<typeof materializeResponseSchema>;

// ---------------------------------------------------------------------------
// Occurrences (API-CONTRACTS §2)
// ---------------------------------------------------------------------------

export const createOccurrenceRequestSchema = z.strictObject({
  assignmentId: z.uuid(),
  localDate: calendarDateSchema,
  localStartTime: wallTimeSchema,
  localEndTime: wallTimeSchema,
  endDayOffset: endDayOffset.default(0),
  label: label.optional(),
  workLocationId: z.uuid().nullable().optional(),
  /**
   * Records an ADDED_DATE exception against this template (same assignment, ARCH §2.3). D3: the
   * date must be OUTSIDE the template's recurrence rule and within its dates, on a draft or
   * active template. A date that already has a non-cancelled duty of the template is
   * `409 OCCURRENCE_ALREADY_SCHEDULED`; a date the rule includes is `400`; an individually
   * cancelled date is `409 CONFLICT` (never silently restored).
   */
  templateId: z.uuid().optional(),
  /**
   * D5: required to create a duty that would already have started (organization-scope
   * managers only, never for one's own assignment; recorded as a `CORRECTION` revision).
   */
  backfill: z.boolean().optional(),
  /**
   * Batch 3.4A (Scenario F; R3): once eligibility enforcement is active, warnings about the
   * holder (`ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING`) must be acknowledged.
   */
  acknowledgeWarnings: z
    .array(z.enum(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']))
    .max(2)
    .optional(),
  /**
   * Batch 3.4A (R3.2; security review M1): required when an eligibility warning is acknowledged
   * (`ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING`); recorded (redacted) in the
   * snapshot and the audit trail.
   */
  eligibilityAcknowledgementReason: reason.optional(),
  reason,
});
export type CreateOccurrenceRequest = z.infer<typeof createOccurrenceRequestSchema>;

export const bulkOccurrenceItemSchema = z.strictObject({
  localDate: calendarDateSchema,
  localStartTime: wallTimeSchema,
  localEndTime: wallTimeSchema,
  endDayOffset: endDayOffset.default(0),
  label: label.optional(),
});

export const bulkOccurrencesRequestSchema = z.strictObject({
  assignmentId: z.uuid(),
  items: z.array(bulkOccurrenceItemSchema).min(1).max(SCHEDULE_BULK_LIMIT),
  /**
   * For every item; defaults to the assignment's location. `null`: no location. Must be active
   * and linked to the program on each date (I4).
   */
  workLocationId: z.uuid().nullable().optional(),
  /** D5: see `createOccurrenceRequestSchema.backfill`. */
  backfill: z.boolean().optional(),
  /** Batch 3.4A: see `createOccurrenceRequestSchema.acknowledgeWarnings` (for every item). */
  acknowledgeWarnings: z
    .array(z.enum(['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING']))
    .max(2)
    .optional(),
  /**
   * Batch 3.4A (R3.2; security review M1): required when an eligibility warning is acknowledged
   * (`ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING`); recorded (redacted) in the
   * snapshot and the audit trail.
   */
  eligibilityAcknowledgementReason: reason.optional(),
  reason,
});
export type BulkOccurrencesRequest = z.infer<typeof bulkOccurrencesRequestSchema>;

/** `occurrenceIds` are in chronological order (start, then id), not request order. */
export const bulkOccurrencesResponseSchema = z
  .object({ created: z.number().int().min(0), occurrenceIds: z.array(z.uuid()) })
  .strict();
export type BulkOccurrencesResponse = z.infer<typeof bulkOccurrencesResponseSchema>;

export const updateOccurrenceRequestSchema = z.strictObject({
  version,
  localStartTime: wallTimeSchema.optional(),
  localEndTime: wallTimeSchema.optional(),
  endDayOffset: endDayOffset.optional(),
  workLocationId: z.uuid().nullable().optional(),
  label: label.nullable().optional(),
  /** S24: a started duty changes only as an organization-scope exception with a reason. */
  exception: z.boolean().optional(),
  reason,
});
export type UpdateOccurrenceRequest = z.infer<typeof updateOccurrenceRequestSchema>;

export const cancelOccurrenceRequestSchema = z.strictObject({
  version,
  /** S24: a started duty is cancelled only as an organization-scope exception. */
  exception: z.boolean().optional(),
  /** D2: required structured category; `reason` stays the mandatory explanation. */
  reasonCategory: scheduleCancellationCategorySchema,
  reason,
});
export type CancelOccurrenceRequest = z.infer<typeof cancelOccurrenceRequestSchema>;

export const occurrenceListQuerySchema = z
  .strictObject({
    from: calendarDateSchema,
    to: calendarDateSchema,
    programId: z.uuid().optional(),
    personId: z.uuid().optional(),
    assignmentId: z.uuid().optional(),
    templateId: z.uuid().optional(),
    status: occurrenceStatusSchema.optional(),
    /** `true`: only duties whose working copy differs from the published one. */
    pending: z.enum(['true', 'false']).optional(),
    cursor: z.string().max(200).optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]{0,3}$/, 'must be a positive whole number')
      .transform(Number)
      .pipe(z.number().int().min(1).max(500))
      .optional()
      .transform((v) => v ?? 200),
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type OccurrenceListQuery = z.infer<typeof occurrenceListQuerySchema>;

export const shiftOccurrenceSchema = z
  .object({
    id: z.uuid(),
    assignmentId: z.uuid(),
    personId: z.uuid(),
    programId: z.uuid(),
    positionId: z.uuid(),
    workLocationId: z.uuid().nullable(),
    templateId: z.uuid().nullable(),
    /** Batch 3.1B: the responsibility slot held, and the duty this one succeeds (R13.3). */
    slotId: z.uuid().nullable(),
    succeedsOccurrenceId: z.uuid().nullable(),
    origin: occurrenceOriginSchema,
    /** Attribution date (S6): the local date of the start. */
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset,
    startAt: isoDateTime,
    endAt: isoDateTime,
    dstFlags: z.array(dstFlagSchema),
    label: z.string().nullable(),
    detached: z.boolean(),
    status: occurrenceStatusSchema,
    selfPrepared: z.boolean(),
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    /** The working copy differs from the published revision (or was never published). */
    pending: z.boolean(),
    /** Start ≤ now (S24). */
    started: z.boolean(),
    /** `working`: the manager's working copy; `published`: the last published revision. */
    view: z.enum(['working', 'published']),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
  })
  .strict();
export type ShiftOccurrence = z.infer<typeof shiftOccurrenceSchema>;

export const occurrenceListResponseSchema = z
  .object({ items: z.array(shiftOccurrenceSchema), nextCursor: z.string().nullable() })
  .strict();
export type OccurrenceListResponse = z.infer<typeof occurrenceListResponseSchema>;

export const occurrenceRevisionSchema = z
  .object({
    revision: z.number().int().min(1),
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset,
    startAt: isoDateTime,
    endAt: isoDateTime,
    dstFlags: z.array(dstFlagSchema),
    label: z.string().nullable(),
    workLocationId: z.uuid().nullable(),
    detached: z.boolean(),
    status: occurrenceStatusSchema,
    changeReason: scheduleChangeReasonSchema,
    /** D2: set on the revision that individually cancelled the duty. */
    cancellationCategory: scheduleCancellationCategorySchema.nullable(),
    reasonNote: z.string().nullable(),
    recordedAt: isoDateTime,
  })
  .strict();

export const occurrenceRevisionsResponseSchema = z
  .object({ items: z.array(occurrenceRevisionSchema) })
  .strict();
export type OccurrenceRevisionsResponse = z.infer<typeof occurrenceRevisionsResponseSchema>;

// ---------------------------------------------------------------------------
// Problem extensions
// ---------------------------------------------------------------------------

/** `409 SCHEDULE_IMPACT` (refusal only in Batch 3.1A; resolutions are Batch 3.2). */
export const SCHEDULE_IMPACT_CHANGES = ['END', 'START_LATER', 'CANCEL', 'TRANSFER'] as const;
export const scheduleImpactChangeSchema = z.enum(SCHEDULE_IMPACT_CHANGES);

export const scheduleImpactSchema = z
  .object({
    change: scheduleImpactChangeSchema,
    occurrences: z.number().int().min(0),
    templates: z.number().int().min(0),
    earliestDate: calendarDateSchema.nullable(),
    /**
     * Batch 3.2 (R4): the token to send back in `scheduleResolution.impactToken`. Present only
     * when the caller may resolve the impact (`schedules.manage` over every affected duty).
     */
    impactToken: z.string().optional(),
    /** Batch 3.2 (S37, owner decision ST): affected duties that have already started. */
    startedOccurrences: z.number().int().min(0).optional(),
  })
  .strict();
export type ScheduleImpact = z.infer<typeof scheduleImpactSchema>;

/** `409 CONFLICT` for a duty that would overlap another duty of the same assignment (I1). */
export const scheduleOverlapSchema = z
  .object({ occurrenceId: z.uuid(), localDate: calendarDateSchema })
  .strict();

// ---------------------------------------------------------------------------
// Batch 3.1B: responsibility slots and the Salah timetable (R13, S40; API-CONTRACTS §10.3)
// ---------------------------------------------------------------------------

/** At most this many cells per timetable save (R13.5). */
export const TIMETABLE_CELL_LIMIT = 1000;
/**
 * The request-body limit of a timetable save: the schema's own maximum (1,000 cells × 10
 * holders with sub-intervals) is about 1.1 MB; a typical 558-cell save is about 100 KB.
 */
export const TIMETABLE_BODY_LIMIT_BYTES = 1536 * 1024;
/** At most this many holders in one (JOINT) slot. */
export const SLOT_HOLDER_LIMIT = 10;

export const SLOT_HOLDER_MODES = ['SINGLE', 'JOINT'] as const;
export const slotHolderModeSchema = z.enum(SLOT_HOLDER_MODES);
export type SlotHolderMode = z.infer<typeof slotHolderModeSchema>;

/**
 * Who manages a responsibility slot (owner decision R-M3, option 2). `PROGRAM`: the program's
 * schedule managers. `ORGANIZATION`: organization-scope schedule managers only (program managers
 * read it). Set explicitly, never derived from the holders; an age-protected Person may hold
 * only an `ORGANIZATION` slot.
 */
export const SLOT_MANAGEMENT = ['PROGRAM', 'ORGANIZATION'] as const;
export const slotManagementSchema = z.enum(SLOT_MANAGEMENT);
export type SlotManagement = z.infer<typeof slotManagementSchema>;

/** e.g. `salah:dhuhr`, `salah:jumuah`, `adhan:dhuhr`: lowercase letters, digits, `:_-`. */
export const seriesKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9:_-]{0,59}$/, 'must be a lowercase series key such as salah:dhuhr');
/** Distinguishes explicitly distinct congregations (`main`, `1`, `2`, `youth`, …). */
export const congregationKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'must be a lowercase congregation key such as main');

export const timetableHolderSchema = z
  .strictObject({
    assignmentId: z.uuid(),
    /** JOINT slots only: a declared sub-interval within the slot (both or neither). */
    localStartTime: wallTimeSchema.optional(),
    localEndTime: wallTimeSchema.optional(),
  })
  .refine((h) => (h.localStartTime === undefined) === (h.localEndTime === undefined), {
    path: ['localEndTime'],
    message: 'give both sub-interval times or neither',
  });

export const timetableCellSchema = z.strictObject({
  localDate: calendarDateSchema,
  seriesKey: seriesKeySchema,
  congregationKey: congregationKeySchema.default('main'),
  /** Required unless `cancelled`. */
  localStartTime: wallTimeSchema.optional(),
  /** Required for a new slot; an existing slot keeps its end time when omitted. */
  localEndTime: wallTimeSchema.optional(),
  /** Omitted: keep the slot's location (a new slot has none). `null`: no location. */
  workLocationId: z.uuid().nullable().optional(),
  /** Omitted: keep the slot's mode (a new slot is `SINGLE`). */
  holderMode: slotHolderModeSchema.optional(),
  /** Omitted: keep the slot's management (a new slot is `PROGRAM`). Organization scope only. */
  management: slotManagementSchema.optional(),
  /** The complete list of responsible holders; empty = unstaffed (no expected work). */
  holders: z.array(timetableHolderSchema).max(SLOT_HOLDER_LIMIT).default([]),
  /** Cancels the slot and its duties. */
  cancelled: z.boolean().optional(),
});
export type TimetableCell = z.infer<typeof timetableCellSchema>;

export const putTimetableRequestSchema = z
  .strictObject({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    cells: z.array(timetableCellSchema).max(TIMETABLE_CELL_LIMIT),
    reason,
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type PutTimetableRequest = z.infer<typeof putTimetableRequestSchema>;

export const timetableQuerySchema = z
  .strictObject({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    /** Comma-separated series keys. */
    seriesKeys: z
      .string()
      .max(1000)
      .optional()
      .transform((v) => (v ? v.split(',').map((k) => k.trim()) : undefined))
      .pipe(z.array(seriesKeySchema).max(50).optional()),
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type TimetableQuery = z.infer<typeof timetableQuerySchema>;

export const timetableHolderViewSchema = z
  .object({
    occurrenceId: z.uuid(),
    assignmentId: z.uuid(),
    personId: z.uuid(),
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    startAt: isoDateTime,
    endAt: isoDateTime,
    status: occurrenceStatusSchema,
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    pending: z.boolean(),
    selfPrepared: z.boolean(),
    succeedsOccurrenceId: z.uuid().nullable(),
  })
  .strict();

export const timetableSlotSchema = z
  .object({
    slotId: z.uuid(),
    programId: z.uuid(),
    localDate: calendarDateSchema,
    seriesKey: z.string(),
    congregationKey: z.string(),
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    startAt: isoDateTime,
    endAt: isoDateTime,
    dstFlags: z.array(dstFlagSchema),
    workLocationId: z.uuid().nullable(),
    holderMode: slotHolderModeSchema,
    /** Who may change the slot (R-M3): never derived from its holders. */
    management: slotManagementSchema,
    status: occurrenceStatusSchema,
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    pending: z.boolean(),
    version: z.number().int().min(1),
    /**
     * No visible responsible holder: no expected work. `null` for an organization-managed slot
     * read below organization scope (F3 requirement 2): its staffing state is withheld.
     */
    unstaffed: z.boolean().nullable(),
    holders: z.array(timetableHolderViewSchema),
    /** Organization scope only: live holders the caller cannot see (never named). */
    hiddenHolders: z.number().int().min(0).nullable(),
    view: z.enum(['working', 'published']),
  })
  .strict();
export type TimetableSlot = z.infer<typeof timetableSlotSchema>;

export const timetableResponseSchema = z
  .object({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    slots: z.array(timetableSlotSchema),
  })
  .strict();
export type TimetableResponse = z.infer<typeof timetableResponseSchema>;

export const TIMETABLE_CELL_OUTCOMES = [
  'CREATED',
  'CHANGED',
  'UNCHANGED',
  'CANCELLED',
  'ABSENT',
] as const;

export const timetableCellDiffSchema = z
  .object({
    localDate: calendarDateSchema,
    seriesKey: z.string(),
    congregationKey: z.string(),
    slotId: z.uuid().nullable(),
    outcome: z.enum(TIMETABLE_CELL_OUTCOMES),
    slotChanged: z.boolean(),
    added: z.array(z.object({ assignmentId: z.uuid(), occurrenceId: z.uuid() }).strict()),
    removed: z.array(z.object({ assignmentId: z.uuid(), occurrenceId: z.uuid() }).strict()),
    reassigned: z.array(
      z
        .object({
          fromAssignmentId: z.uuid(),
          fromOccurrenceId: z.uuid(),
          toAssignmentId: z.uuid(),
          toOccurrenceId: z.uuid(),
        })
        .strict(),
    ),
    retimed: z.array(z.object({ assignmentId: z.uuid(), occurrenceId: z.uuid() }).strict()),
  })
  .strict();

export const timetableSaveResponseSchema = z
  .object({
    programId: z.uuid(),
    summary: z
      .object({
        slotsCreated: z.number().int().min(0),
        slotsChanged: z.number().int().min(0),
        slotsCancelled: z.number().int().min(0),
        holdersAdded: z.number().int().min(0),
        holdersReassigned: z.number().int().min(0),
        holdersRemoved: z.number().int().min(0),
        holdersRetimed: z.number().int().min(0),
        unchanged: z.number().int().min(0),
      })
      .strict(),
    cells: z.array(timetableCellDiffSchema),
  })
  .strict();
export type TimetableSaveResponse = z.infer<typeof timetableSaveResponseSchema>;

// ---------------------------------------------------------------------------
// Batch 3.2: publication (S7, S8, S10; R6/S39; API-CONTRACTS §3, §9.4)
// ---------------------------------------------------------------------------

export const PUBLICATION_CHANGES = ['ADDED', 'CHANGED', 'CANCELLED'] as const;
export const publicationChangeSchema = z.enum(PUBLICATION_CHANGES);
/** Batch 3.4B: coverage requests (R12.4) and coverage assignments (`COVERAGE`) are published too. */
export const PUBLICATION_SUBJECTS = [
  'OCCURRENCE',
  'SLOT',
  'COVERAGE_REQUIREMENT',
  'COVERAGE',
] as const;
export const publicationSubjectSchema = z.enum(PUBLICATION_SUBJECTS);
export const PUBLICATION_KINDS = ['MANUAL', 'IMPACT_RESOLUTION', 'DISCARD'] as const;
export const publicationKindSchema = z.enum(PUBLICATION_KINDS);

// ---------------------------------------------------------------------------
// Batch 3.4A: eligibility enforcement for scheduling (R3, R11; S13, S34, S35, S43)
// ---------------------------------------------------------------------------

export const ELIGIBILITY_ENFORCEMENT_STATES = ['NOT_ACTIVE', 'ACTIVE'] as const;
export const eligibilityEnforcementStateSchema = z.enum(ELIGIBILITY_ENFORCEMENT_STATES);
export type EligibilityEnforcementState = z.infer<typeof eligibilityEnforcementStateSchema>;

/**
 * One requirement a duty's holder does not fully meet (R3). Only the requirement, its
 * qualification type and classification, and an outcome are disclosed: the exact state
 * (missing, unverified, expired) and the qualification and verification ids stay in the
 * immutable snapshot (they are `documents.read` information, Phase 2).
 */
export const eligibilityFindingSchema = z
  .object({
    occurrenceId: z.uuid().nullable(),
    assignmentId: z.uuid(),
    requirementId: z.uuid(),
    qualificationTypeName: z.string(),
    enforcement: requirementEnforcementSchema,
    /** `UNMET`: not met on the duty's dates; `EXPIRING_SOON`: met, expiring within 30 days. */
    outcome: z.enum(['UNMET', 'EXPIRING_SOON']),
  })
  .strict();
export type EligibilityFinding = z.infer<typeof eligibilityFindingSchema>;

export const ELIGIBILITY_ROUTES = {
  classify: (id: string) => `/organization/eligibility-requirements/${id}/classify`,
  classificationReport: '/organization/eligibility-requirements/classification-report',
  state: '/organization/scheduling-eligibility',
  activate: '/organization/scheduling-eligibility/activate',
} as const;

/** `POST /organization/eligibility-requirements/:id/classify` (S43 authority). */
export const classifyRequirementRequestSchema = z.strictObject({
  version: z.number().int().min(1),
  enforcement: classifiedEnforcementSchema,
  reason: z.string().trim().min(1).max(500),
});
export type ClassifyRequirementRequest = z.infer<typeof classifyRequirementRequestSchema>;

/** One row of the read-only preflight report (R11.3 step 2): counts only, no names. */
export const classificationReportRowSchema = z
  .object({
    requirementId: z.uuid(),
    qualificationType: z.object({ id: z.uuid(), name: z.string() }).strict(),
    programId: z.uuid().nullable(),
    positionId: z.uuid().nullable(),
    engagementKind: z.string().nullable(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    enforcement: requirementEnforcementSchema,
    /**
     * Counts (security review M3): `null` unless the caller reads qualification status
     * organization-wide (`documents.read`), because a small count can single out a Person.
     */
    /** Current and upcoming assignments the requirement applies to. */
    applicableAssignments: z.number().int().min(0).nullable(),
    /** Of those, the holders who do not meet it today. */
    unmetToday: z.number().int().min(0).nullable(),
    /** Live future duties (working copy) whose holder does not meet it on the duty's dates. */
    unmetFutureDuties: z.number().int().min(0).nullable(),
    /** Future published duties that would block their next publication if it were BLOCKING. */
    blockedIfBlocking: z.number().int().min(0).nullable(),
  })
  .strict();
export type ClassificationReportRow = z.infer<typeof classificationReportRowSchema>;

export const classificationReportSchema = z
  .object({
    asOf: calendarDateSchema,
    unclassified: z.number().int().min(0),
    /** True when the per-requirement counts are withheld from this caller (M3). */
    countsWithheld: z.boolean(),
    /**
     * Batch 3.8C (D-4): relevant qualification records with no issue date that BLOCKING
     * requirements rely on. Activation is refused while it is above 0. Null when counts are
     * withheld from this caller.
     */
    issueDatesUnknown: z.number().int().min(0).nullable(),
    items: z.array(classificationReportRowSchema),
  })
  .strict();
export type ClassificationReport = z.infer<typeof classificationReportSchema>;

/** The counts an activation must echo (R11.3 step 6). */
export const activationCountsSchema = z
  .object({
    /** Future published duties blocked from their next publication under BLOCKING requirements. */
    blockedPublishedDuties: z.number().int().min(0),
    /** Live future duties (working copy) whose holder does not meet a BLOCKING requirement. */
    blockedWorkingDuties: z.number().int().min(0),
  })
  .strict();
export type ActivationCounts = z.infer<typeof activationCountsSchema>;

/**
 * Batch 3.8C (D-4): the `409 ISSUE_DATES_REQUIRED` extension. Each relevant qualification
 * record without an issue date: an ACTIVE qualification of a type that an in-force BLOCKING
 * requirement uses, held by a Person with a current or future ACTIVE assignment to which the
 * requirement applies. At most {@link ISSUE_DATE_LIST_LIMIT} are listed; `count` is the total.
 */
export const ISSUE_DATE_LIST_LIMIT = 200;
export const unknownIssueDatesSchema = z
  .object({
    count: z.number().int().min(0),
    qualifications: z
      .array(
        z
          .object({
            qualificationId: z.uuid(),
            personId: z.uuid(),
            qualificationTypeName: z.string(),
            requirementIds: z.array(z.uuid()),
          })
          .strict(),
      )
      .max(ISSUE_DATE_LIST_LIMIT),
  })
  .strict();
export type UnknownIssueDates = z.infer<typeof unknownIssueDatesSchema>;

export const schedulingEligibilitySchema = z
  .object({
    state: eligibilityEnforcementStateSchema,
    unclassified: z.number().int().min(0),
    activatedAt: isoDateTime.nullable(),
    activatedById: z.uuid().nullable(),
    /** Only before activation: what activating now would block (to echo). */
    pendingCounts: activationCountsSchema.nullable(),
  })
  .strict();
export type SchedulingEligibility = z.infer<typeof schedulingEligibilitySchema>;

export const activateEligibilityRequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  confirmation: z.literal('ENFORCE ELIGIBILITY'),
  expectedBlockedDuties: activationCountsSchema,
});
export type ActivateEligibilityRequest = z.infer<typeof activateEligibilityRequestSchema>;

/** Blocking problems (422 PUBLICATION_BLOCKED); the whole publication is refused. */
export const PUBLICATION_PROBLEM_CODES = [
  /** R6/S39: the item involves the publisher's own Person; another publisher decides. */
  'SELF_INVOLVED',
  /** I2: the published intervals of one assignment would overlap. */
  'PUBLISHED_OVERLAP',
  /** A named occurrence is not a pending change this publisher may publish in the range. */
  'NOT_PENDING',
  /**
   * Batch 3.3 (S9, I7): after publication the duty would overlap another assignment's duty of
   * the same Person without an applicable authorization.
   */
  'OVERLAP_UNAUTHORIZED',
  /**
   * Batch 3.4A (R3, S35): once eligibility enforcement is active, the duty's holder does not
   * meet a `BLOCKING` requirement on the duty's dates. No override in Phase 3.
   */
  'SAFEGUARDING_REQUIREMENT_UNMET',
  /** Batch 3.4A (R11.2): as above for a requirement IOK has not classified yet (treated as blocking). */
  'REQUIREMENT_UNCLASSIFIED',
  /**
   * Batch 3.4B (R12.2): coverage would be confirmed although its request is not released in
   * the same publication or earlier.
   */
  'COVERAGE_REQUIREMENT_NOT_RELEASED',
  /**
   * Batch 3.4B (S12, S14): the substitute is no longer allowed (assignment ended, cancelled,
   * moved to another program, or another structural refusal). Never overridable.
   */
  'NOT_ELIGIBLE_SUBSTITUTE',
] as const;
export const publicationProblemCodeSchema = z.enum(PUBLICATION_PROBLEM_CODES);

/** Warnings (409 WARNINGS_UNACKNOWLEDGED until acknowledged; owner decision W, 2026-11-10). */
export const PUBLICATION_WARNING_CODES = [
  /** Items drafted by their own holder (R6 `self_prepared`). */
  'SELF_PREPARED',
  /** A change to a duty that has already started (an exception or correction). */
  'STARTED_DUTY_CHANGE',
  /** Batch 3.3 (ARCHITECTURE §7.3, SA30): an authorized overlap at two different work locations. */
  'OVERLAP_DIFFERENT_LOCATIONS',
  /** Batch 3.4A (R3 tier 2): the holder does not meet an `ADVISORY` requirement. */
  'ELIGIBILITY_ADVISORY_UNMET',
  /** Batch 3.4A (R3): a qualification a requirement relies on expires within 30 days of the duty. */
  'QUALIFICATION_EXPIRING',
  /** Batch 3.4B (S13 tier 3): a substitute whose position differs from the duty's. */
  'POSITION_DIFFERENT',
  /**
   * Batch 3.5 (R5.2, S38): people this publication notifies who have no usable account. Not a
   * block: acknowledging it publishes (the in-app notice waits for them).
   */
  'UNDELIVERABLE_RECIPIENTS',
  /**
   * Batch 4.5B-1 (P4-D20 option B, OPEN-DECISIONS §0j Q6–Q8): a material change (times,
   * holder, cancellation, release or coverage; never a label alone) to a duty that already has
   * attendance evidence (a timed session overlapping it, or a presence confirmation of it). The
   * evidence is preserved and the affected attendance days are recomputed after publication.
   * Subjects are occurrence ids only, never Persons or attendance details. Manual publication
   * only; evidence appearing between preview and publication refuses it with this warning
   * (`409 WARNINGS_UNACKNOWLEDGED`).
   */
  'ATTENDANCE_EVIDENCE_AFFECTED',
] as const;
export const publicationWarningCodeSchema = z.enum(PUBLICATION_WARNING_CODES);

/**
 * Batch 3.5 (R5.2, API-CONTRACTS §9.5): people notified by a change who cannot see the in-app
 * notice (no linked account, or one that cannot sign in). Only Persons the caller covers are
 * listed or counted; `reason` needs organization-wide `users.read` (P35-9).
 */
export const UNDELIVERABLE_REASONS = ['NO_ACCOUNT', 'ACCOUNT_UNAVAILABLE'] as const;
export const undeliverableReasonSchema = z.enum(UNDELIVERABLE_REASONS);
export const undeliverablePersonSchema = z
  .object({
    personId: z.uuid(),
    displayName: z.string(),
    reason: undeliverableReasonSchema.optional(),
  })
  .strict();
export const undeliverableSchema = z
  .object({ count: z.number().int().min(0), people: z.array(undeliverablePersonSchema) })
  .strict();
export type Undeliverable = z.infer<typeof undeliverableSchema>;
export const NO_UNDELIVERABLE: Undeliverable = { count: 0, people: [] };

export const publicationProblemSchema = z
  .object({
    code: publicationProblemCodeSchema,
    subjectType: publicationSubjectSchema,
    subjectId: z.uuid(),
    /** Batch 3.4A: the requirement for eligibility problems. */
    requirementId: z.uuid().optional(),
  })
  .strict();
export type PublicationProblem = z.infer<typeof publicationProblemSchema>;

export const publicationWarningSchema = z
  .object({ code: publicationWarningCodeSchema, subjectIds: z.array(z.uuid()) })
  .strict();
export type PublicationWarning = z.infer<typeof publicationWarningSchema>;

/** One pending change in a preview: a duty or a responsibility slot. */
export const publicationItemViewSchema = z
  .object({
    subjectType: publicationSubjectSchema,
    subjectId: z.uuid(),
    change: publicationChangeSchema,
    /** The pending (working) revision and the currently published one, if any. */
    revision: z.number().int().min(1),
    publishedRevision: z.number().int().min(1).nullable(),
    /** Items that must publish together share a unit (a slot and its duties; a succession). */
    unit: z.string(),
    assignmentId: z.uuid().nullable(),
    slotId: z.uuid().nullable(),
    seriesKey: z.string().nullable(),
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    label: z.string().nullable(),
    /** Fields that differ from the published revision (CHANGED only). */
    changedFields: z.array(z.string()),
    started: z.boolean(),
    selfPrepared: z.boolean(),
  })
  .strict();
export type PublicationItemView = z.infer<typeof publicationItemViewSchema>;

export const publicationPreviewQuerySchema = z
  .strictObject({ programId: z.uuid(), from: calendarDateSchema, to: calendarDateSchema })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type PublicationPreviewQuery = z.infer<typeof publicationPreviewQuerySchema>;

/**
 * Batch 3.6 (G7): the opaque token of a publication preview. A keyed hash (HMAC-SHA-256) of
 * the caller, the program and range, and everything the preview showed (items with their
 * revisions, blocking problems, warnings, eligibility findings, undeliverable recipients). It
 * reveals nothing; the server recomputes it under the publication locks and refuses a
 * publication whose current state differs (`409 PUBLICATION_PREVIEW_STALE`).
 */
/**
 * Batch 3.6 (G7) preview token; Batch 4.5B-1 (Q6, W2) version `pp2`: two HMACs, the first over
 * the whole reviewed state (it alone authorizes publication), the second over the same state
 * without the `ATTENDANCE_EVIDENCE_AFFECTED` warning (it only classifies a refusal). `pp1` tokens
 * are still accepted as input, and never match (`PUBLICATION_PREVIEW_STALE`).
 */
export const publicationPreviewTokenSchema = z
  .string()
  .regex(
    /^(pp1\.[A-Za-z0-9_-]{43}|pp2\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43})$/,
    'is not a publication preview token',
  );

export const publicationPreviewSchema = z
  .object({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    added: z.array(publicationItemViewSchema),
    changed: z.array(publicationItemViewSchema),
    cancelled: z.array(publicationItemViewSchema),
    blocking: z.array(publicationProblemSchema),
    warnings: z.array(publicationWarningSchema),
    /**
     * The caller's own pending items (R6): never publishable by them. `otherPublisherAvailable`
     * is false when nobody else may publish them (the R6.4 configuration warning).
     */
    selfInvolved: z
      .object({ count: z.number().int().min(0), otherPublisherAvailable: z.boolean() })
      .strict(),
    /**
     * Batch 3.4A (R11.4): whether eligibility is enforced, and every unmet or expiring
     * requirement of the duties that would be published (displayed even before activation).
     */
    eligibilityEnforcement: eligibilityEnforcementStateSchema,
    eligibility: z.array(eligibilityFindingSchema),
    /** Batch 3.5 (R5.2): recipients who cannot see the in-app notice (`UNDELIVERABLE_RECIPIENTS`). */
    undeliverable: undeliverableSchema,
    /** Batch 3.6 (G7): send it with the publication; it binds the publication to this preview. */
    previewToken: publicationPreviewTokenSchema,
  })
  .strict();
export type PublicationPreview = z.infer<typeof publicationPreviewSchema>;

/** At most this many named occurrences per publication request. */
export const PUBLICATION_OCCURRENCE_LIMIT = 1000;

export const publishRequestSchema = z
  .strictObject({
    programId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    /**
     * Batch 3.6 (G7): the `previewToken` of the preview the publisher reviewed for this program
     * and range. Required. The publication is refused (`409 PUBLICATION_PREVIEW_STALE`, nothing
     * published) unless the pending changes, problems and warnings are still exactly those.
     */
    previewToken: publicationPreviewTokenSchema,
    /** Narrows the publication; each expands to its whole unit (within the previewed set). */
    occurrenceIds: z.array(z.uuid()).min(1).max(PUBLICATION_OCCURRENCE_LIMIT).optional(),
    acknowledgeWarnings: z.array(publicationWarningCodeSchema).max(10).optional(),
    /**
     * Batch 3.4A (R3.2; security review M1): required when an eligibility warning is acknowledged
     * (`ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING`); recorded (redacted) in the
     * snapshot and the audit trail.
     */
    eligibilityAcknowledgementReason: reason.optional(),
    /** R6.3: publish everything except the items involving the caller ("all except mine"). */
    excludeSelfInvolved: z.boolean().optional(),
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type PublishRequest = z.infer<typeof publishRequestSchema>;

export const publishedItemSchema = z
  .object({
    subjectType: publicationSubjectSchema,
    subjectId: z.uuid(),
    revision: z.number().int().min(1),
    change: publicationChangeSchema,
  })
  .strict();

export const publicationSchema = z
  .object({
    id: z.uuid(),
    kind: publicationKindSchema,
    programId: z.uuid().nullable(),
    from: calendarDateSchema.nullable(),
    to: calendarDateSchema.nullable(),
    narrowed: z.boolean(),
    excludedSelfInvolved: z.boolean(),
    warningsAcknowledged: z.array(z.string()),
    /** Batch 3.4A (R11.4): the enforcement state recorded with the publication. */
    eligibilityEnforcement: eligibilityEnforcementStateSchema,
    itemCount: z.number().int().min(0),
    items: z.array(publishedItemSchema),
    publishedById: z.uuid(),
    publishedAt: isoDateTime,
    /**
     * Owner acceptance of P32-1 (2026-11-11): a publication covers only the items the
     * publisher was authorized to publish; it never claims to be the complete range.
     */
    coverage: z.literal('AUTHORIZED_ITEMS_ONLY'),
    /**
     * Changes still pending in the range after this publication that the caller can see
     * (excluded own items, narrowing, items they may see but not publish). Items hidden from
     * the caller are never counted, so this discloses nothing restricted.
     */
    remainingPending: z.number().int().min(0),
    /**
     * Batch 3.5 (R5.2): recipients of this publication who cannot see the in-app notice, among
     * the Persons the caller covers. A replayed publication returns the stored value.
     */
    undeliverable: undeliverableSchema,
  })
  .strict();
export type Publication = z.infer<typeof publicationSchema>;

export const publicationListQuerySchema = z.strictObject({ programId: z.uuid() });
export type PublicationListQuery = z.infer<typeof publicationListQuerySchema>;

/** History entry. `itemCount` counts only the items the reader may see (never hidden ones). */
export const publicationSummarySchema = z
  .object({
    id: z.uuid(),
    kind: publicationKindSchema,
    programId: z.uuid().nullable(),
    from: calendarDateSchema.nullable(),
    to: calendarDateSchema.nullable(),
    itemCount: z.number().int().min(0),
    warningsAcknowledged: z.array(z.string()),
    publishedById: z.uuid(),
    publishedAt: isoDateTime,
  })
  .strict();
export const publicationListResponseSchema = z
  .object({ items: z.array(publicationSummarySchema) })
  .strict();
export type PublicationListResponse = z.infer<typeof publicationListResponseSchema>;

/** R6.4: items prepared by their own holder, waiting for a different publisher. */
export const awaitingItemSchema = publicationItemViewSchema
  .extend({ programId: z.uuid(), preparedAt: isoDateTime, startsWithin72h: z.boolean() })
  .strict();
export const awaitingResponseSchema = z.object({ items: z.array(awaitingItemSchema) }).strict();
export type AwaitingResponse = z.infer<typeof awaitingResponseSchema>;

/** `POST /schedules/occurrences/:id/discard-change`: restore the published revision. */
export const discardChangeRequestSchema = z
  .strictObject({
    version,
    /** S24: a started duty only as an organization-scope exception, with a reason. */
    exception: z.boolean().optional(),
    reason: reason.optional(),
  })
  .refine((v) => !v.exception || v.reason !== undefined, {
    path: ['reason'],
    message: 'an exception needs a reason',
  });
export type DiscardChangeRequest = z.infer<typeof discardChangeRequestSchema>;

// ---------------------------------------------------------------------------
// Batch 3.2: workforce impact (R4, S16, S17, S36, S37, S41; API-CONTRACTS §8, §9.1)
// ---------------------------------------------------------------------------

/** What happens to an affected future duty (H1). Coverage-based options are Batch 3.4. */
export const impactActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('CANCEL') }),
  /** A successor duty on another assignment in the duty's program (origin `SUCCESSION`). */
  z.strictObject({ action: z.literal('REASSIGN'), toAssignmentId: z.uuid() }),
]);
export type ImpactAction = z.infer<typeof impactActionSchema>;

/**
 * `scheduleResolution` on the Phase 2 change (R4.3). Each affected duty is resolved by exactly
 * one field (Batch 3.8D, P38C-T2 = Option B, Owner approval of 2026-11-17):
 *
 * - A duty outside the new dates, or any duty when `transfer` is not sent, uses its coverage
 *   field: H1 `uncovered`, H2 `partlyCovered`, H3 `fullyCovered`.
 * - A duty affected only by a transfer, when `transfer: MOVE_WITH_ASSIGNMENT` is sent, is
 *   recreated on the same assignment in the new program (its coverage superseded, R4.5);
 *   responsibility-slot duties use `slotDuties` instead (owner decision SL, 2026-11-10).
 * - With `transfer`, a field that would resolve no duty is refused (`400`), never ignored;
 *   `slotDuties` is accepted only with `transfer`.
 *
 * Templates (T) are always ended at the cut-off (and copied as drafts into the new program on
 * a transfer; with `transfer`, the copy starts after the last materialized date, P38C-T1).
 */
export const scheduleResolutionSchema = z.strictObject({
  impactToken: z.string().min(1).max(512),
  uncovered: impactActionSchema.optional(),
  /**
   * Batch 3.4B (R4.3 H2): duties partly covered by confirmed coverage. The covered parts become
   * duties of the substitutes (`SUCCESSION`); the rest is cancelled or reassigned.
   */
  partlyCovered: z
    .strictObject({ covered: z.literal('ATTRIBUTE_TO_SUBSTITUTE'), uncovered: impactActionSchema })
    .optional(),
  /** Batch 3.4B (R4.3 H3): duties wholly covered by confirmed coverage. */
  fullyCovered: z
    .discriminatedUnion('action', [
      z.strictObject({ action: z.literal('ATTRIBUTE_TO_SUBSTITUTE') }),
      z.strictObject({ action: z.literal('CANCEL') }),
    ])
    .optional(),
  /**
   * Batch 3.4B (R4.3 S1): coverage the assignment provides as a substitute. `RELEASE` reopens
   * the covered interval (its holder stays released); `REASSIGN_COVERAGE` moves it to another
   * eligible assignment (P34B-9).
   */
  providedCoverage: z
    .discriminatedUnion('action', [
      z.strictObject({ action: z.literal('RELEASE') }),
      z.strictObject({ action: z.literal('REASSIGN_COVERAGE'), toAssignmentId: z.uuid() }),
    ])
    .optional(),
  transfer: z.strictObject({ action: z.literal('MOVE_WITH_ASSIGNMENT') }).optional(),
  slotDuties: impactActionSchema.optional(),
  /**
   * Batch 3.5 (R5.2, API-CONTRACTS §8; P35-11): the resolution publishes; notifying people
   * without a usable account needs this acknowledgement.
   */
  acknowledgeWarnings: z
    .array(z.enum(['UNDELIVERABLE_RECIPIENTS']))
    .max(1)
    .optional(),
});
export type ScheduleResolution = z.infer<typeof scheduleResolutionSchema>;

export const scheduleImpactQuerySchema = z
  .strictObject({
    change: scheduleImpactChangeSchema,
    date: calendarDateSchema.optional(),
    toProgramId: z.uuid().optional(),
  })
  .refine((q) => !['END', 'START_LATER'].includes(q.change) || q.date !== undefined, {
    path: ['date'],
    message: 'required for END and START_LATER',
  })
  .refine((q) => q.change !== 'TRANSFER' || q.toProgramId !== undefined, {
    path: ['toProgramId'],
    message: 'required for TRANSFER',
  });
export type ScheduleImpactQuery = z.infer<typeof scheduleImpactQuerySchema>;

export const impactDutySchema = z
  .object({
    occurrenceId: z.uuid(),
    assignmentId: z.uuid(),
    programId: z.uuid(),
    slotId: z.uuid().nullable(),
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    status: occurrenceStatusSchema,
    /** Published and live: employees see it now. */
    published: z.boolean(),
    /** A pending (unpublished) change exists; a successor copies the published values. */
    pendingChange: z.boolean(),
    started: z.boolean(),
    /** Batch 3.4B (S1): the coverage this item is (the duty is the one it covers). */
    coverageId: z.uuid().optional(),
  })
  .strict();

export const impactTemplateSchema = z
  .object({
    templateId: z.uuid(),
    assignmentId: z.uuid(),
    status: z.string(),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    /** What the resolution does to it (always automatic, R4.3 T). */
    action: z.enum(['END', 'CANCEL', 'END_AND_COPY', 'CANCEL_AND_COPY']),
  })
  .strict();

export const scheduleImpactPreviewSchema = z
  .object({
    assignmentId: z.uuid(),
    change: scheduleImpactChangeSchema,
    date: calendarDateSchema.nullable(),
    toProgramId: z.uuid().nullable(),
    /** Present when the caller may resolve (schedules.manage over every affected duty). */
    impactToken: z.string().nullable(),
    /** Items are listed only with schedule access to them; otherwise counts only. */
    detailed: z.boolean(),
    counts: z
      .object({
        uncovered: z.number().int().min(0),
        started: z.number().int().min(0),
        slotDuties: z.number().int().min(0),
        templates: z.number().int().min(0),
        /** Batch 3.4B (R4.2): H2, H3 and S1. */
        partlyCovered: z.number().int().min(0),
        fullyCovered: z.number().int().min(0),
        providedCoverage: z.number().int().min(0),
        /**
         * Batch 4.5B-1 (AT61, OPEN-DECISIONS §0j Q9): informational. The distinct
         * evidence-or-projection-bearing attendance Person-days the change would send for
         * recomputation (never assignment-days separately, never Person identities). Not an
         * acknowledgement gate and not part of the impact token.
         */
        attendanceDaysAffected: z.number().int().min(0),
      })
      .strict(),
    /** R4.2 categories (H2, H3 and S1 since Batch 3.4B). */
    categories: z
      .object({
        H1: z.array(impactDutySchema),
        H2: z.array(impactDutySchema),
        H3: z.array(impactDutySchema),
        S1: z.array(impactDutySchema),
        T: z.array(impactTemplateSchema),
      })
      .strict(),
    /** Started duties would be stranded: the change is refused (S37, owner decision ST). */
    blockedByStartedDuties: z.boolean(),
    /**
     * Batch 3.5 (R5.2; P35-11): people the resolution will certainly notify who cannot see the
     * notice (the assignment's Person and the substitutes of its published coverage); a
     * REASSIGN target is checked when the resolution is sent.
     */
    undeliverable: undeliverableSchema,
  })
  .strict();
export type ScheduleImpactPreview = z.infer<typeof scheduleImpactPreviewSchema>;

/**
 * Batch 3.8C (D-2): the opaque token of a move-future-duties preview. A keyed hash
 * (HMAC-SHA-256) of the caller, both assignments and their versions, the dates, and everything
 * the preview showed (the duties with their revisions, what is not moved and why, the blockers,
 * each template's action and successor, which duties publish or stay drafts and why, the
 * eligibility findings and enforcement state, and the undeliverable recipients). It reveals
 * nothing. The move recomputes it from its own outcome inside its transaction, under its locks,
 * and refuses any difference (`409 MOVE_PREVIEW_STALE`, nothing changed).
 */
export const movePreviewTokenSchema = z
  .string()
  .regex(/^mp1\.[A-Za-z0-9_-]{43}$/, 'is not a move preview token');

/** `GET /schedules/assignments/:id/move-future-duties/preview` (Batch 3.8C, D-2). */
export const moveFutureDutiesPreviewQuerySchema = z.strictObject({
  toAssignmentId: z.uuid(),
  fromDate: calendarDateSchema,
});
export type MoveFutureDutiesPreviewQuery = z.infer<typeof moveFutureDutiesPreviewQuerySchema>;

/**
 * Why a move cannot be made at all (nothing is moved while any is listed):
 * - `SLOT_DUTY`: a responsibility-slot duty (holders change through the timetable);
 * - `COVERAGE_REQUEST`: a duty with a live coverage request (P34B-8);
 * - `OUTSIDE_DESTINATION`: a duty dated outside the destination assignment.
 */
export const MOVE_BLOCKER_CODES = ['SLOT_DUTY', 'COVERAGE_REQUEST', 'OUTSIDE_DESTINATION'] as const;
export const moveBlockerCodeSchema = z.enum(MOVE_BLOCKER_CODES);

/**
 * Why a moved duty stays a draft on the destination (P32-10/F1, D-11):
 * - `ORIGINAL_UNPUBLISHED`: the duty was not published (it stays a draft);
 * - `NO_PUBLISH_PERMISSION`: the caller cannot publish in the destination's program;
 * - `OVERLAP_UNAUTHORIZED` / `OVERLAP_DIFFERENT_LOCATIONS`: an overlap with another assignment
 *   of the Person (R4.7, S9);
 * - `ELIGIBILITY_BLOCKING` / `ELIGIBILITY_WARNING`: an eligibility problem or a warning
 *   nobody can acknowledge here (R3, S35; only once enforcement is active).
 */
export const MOVE_HELD_REASONS = [
  'ORIGINAL_UNPUBLISHED',
  'NO_PUBLISH_PERMISSION',
  'OVERLAP_UNAUTHORIZED',
  'OVERLAP_DIFFERENT_LOCATIONS',
  'ELIGIBILITY_BLOCKING',
  'ELIGIBILITY_WARNING',
] as const;
export const moveHeldReasonSchema = z.enum(MOVE_HELD_REASONS);
export type MoveHeldReason = z.infer<typeof moveHeldReasonSchema>;

export const moveDutyPreviewSchema = z
  .object({
    /** The duty that is moved (its successor gets a new id when the move is made). */
    occurrenceId: z.uuid(),
    localDate: calendarDateSchema,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset: z.number().int().min(0).max(1),
    label: z.string().nullable(),
    /** Whether the duty is published now. */
    published: z.boolean(),
    /** What its successor will be: published at once, or a draft for a publisher. */
    outcome: z.enum(['PUBLISHED', 'DRAFT']),
    heldReasons: z.array(moveHeldReasonSchema),
  })
  .strict();
export type MoveDutyPreview = z.infer<typeof moveDutyPreviewSchema>;

/** A period of a source template that the successor template does not carry. */
export const moveNotCarriedSchema = z
  .object({
    from: calendarDateSchema,
    to: calendarDateSchema.nullable(),
    reason: z.enum(['BEFORE_DESTINATION_START', 'AFTER_DESTINATION_END']),
  })
  .strict();

export const moveTemplatePreviewSchema = z
  .object({
    templateId: z.uuid(),
    label: z.string().nullable(),
    status: z.enum(['DRAFT', 'ACTIVE']),
    weekdays: z.array(z.number().int().min(1).max(7)),
    intervalWeeks: z.number().int().min(1).max(4),
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
    endDayOffset: z.number().int().min(0).max(1),
    /**
     * `END`: the template ends on `endDate` (an active one becomes ENDED; a draft stays a
     * draft). `CANCEL`: it starts after the cut-off and is cancelled.
     */
    action: z.enum(['END', 'CANCEL']),
    endDate: calendarDateSchema.nullable(),
    /**
     * The DRAFT successor on the destination assignment (never activated or materialized by the
     * move). It starts after the last date already created as a duty, so activating it later
     * cannot duplicate a moved duty. Null when nothing recurring remains to carry.
     */
    successor: z
      .object({
        startDate: calendarDateSchema,
        endDate: calendarDateSchema.nullable(),
        /** The work location is kept only within the same program. */
        workLocationCarried: z.boolean(),
      })
      .strict()
      .nullable(),
    notCarried: z.array(moveNotCarriedSchema),
  })
  .strict();
export type MoveTemplatePreview = z.infer<typeof moveTemplatePreviewSchema>;

export const moveFutureDutiesPreviewSchema = z
  .object({
    assignmentId: z.uuid(),
    /** Send it back as the move's `version`. */
    version: z.number().int().min(1),
    toAssignmentId: z.uuid(),
    fromDate: calendarDateSchema,
    /** The source templates' last day: `max(fromDate - 1, today)`. */
    templateCutoff: calendarDateSchema,
    /** False while any blocker is listed; then no token is issued. */
    canMove: z.boolean(),
    blockers: z
      .array(z.object({ code: moveBlockerCodeSchema, occurrenceIds: z.array(z.uuid()) }).strict())
      .max(MOVE_BLOCKER_CODES.length),
    duties: z.array(moveDutyPreviewSchema),
    /** Duties on or after `fromDate` that have started: they stay where they are. */
    notMoved: z.array(
      z
        .object({
          occurrenceId: z.uuid(),
          localDate: calendarDateSchema,
          reason: z.literal('STARTED'),
        })
        .strict(),
    ),
    templates: z.array(moveTemplatePreviewSchema),
    eligibilityEnforcement: eligibilityEnforcementStateSchema,
    /** Findings of the moved duties on the destination (`occurrenceId`: the duty moved). */
    eligibility: z.array(eligibilityFindingSchema),
    undeliverable: undeliverableSchema,
    /** Acknowledgements the move will need (`acknowledgeWarnings`). */
    acknowledgementsRequired: z.array(z.enum(['UNDELIVERABLE_RECIPIENTS'])),
    /**
     * Batch 4.5B-1 (AT61, Q9): informational. The distinct evidence-or-projection-bearing
     * attendance Person-days the move would send for recomputation. Not part of the token.
     */
    attendanceDaysAffected: z.number().int().min(0),
    previewToken: movePreviewTokenSchema.nullable(),
  })
  .strict();
export type MoveFutureDutiesPreview = z.infer<typeof moveFutureDutiesPreviewSchema>;

/** `POST /schedules/assignments/:id/move-future-duties` (S16 helper, e.g. a position change). */
export const moveFutureDutiesRequestSchema = z.strictObject({
  version: z.number().int().min(1),
  toAssignmentId: z.uuid(),
  fromDate: calendarDateSchema,
  reason,
  /**
   * Batch 3.8C (D-2): the `previewToken` of the preview the manager reviewed. Required. The move
   * is refused (`409 MOVE_PREVIEW_STALE`, nothing changed) unless its outcome is still exactly
   * what the preview showed.
   */
  previewToken: movePreviewTokenSchema,
  /** Batch 3.5 (R5.2; P35-11): the move publishes; see `scheduleResolution.acknowledgeWarnings`. */
  acknowledgeWarnings: z
    .array(z.enum(['UNDELIVERABLE_RECIPIENTS']))
    .max(1)
    .optional(),
});
export type MoveFutureDutiesRequest = z.infer<typeof moveFutureDutiesRequestSchema>;

export const moveFutureDutiesResponseSchema = z
  .object({
    moved: z.array(z.object({ from: z.uuid(), to: z.uuid() }).strict()),
    /** Batch 3.8C (D-2): each source template, and its DRAFT successor (null: none). */
    templates: z.array(z.object({ from: z.uuid(), to: z.uuid().nullable() }).strict()),
    publicationId: z.uuid().nullable(),
  })
  .strict();
export type MoveFutureDutiesResponse = z.infer<typeof moveFutureDutiesResponseSchema>;

// ---------------------------------------------------------------------------
// Batch 3.3: overlaps and overlap authorizations (S9, S10, S29; API-CONTRACTS §5;
// owner decisions O1–O4 of 2026-11-11)
// ---------------------------------------------------------------------------

export const OVERLAP_STATUSES = ['AUTHORIZED', 'UNAUTHORIZED'] as const;
export const overlapStatusSchema = z.enum(OVERLAP_STATUSES);
export const OVERLAP_VIEWS = ['WORKING', 'PUBLISHED'] as const;
export const overlapViewSchema = z.enum(OVERLAP_VIEWS);

/** At most this many overlaps per page. */
export const OVERLAP_PAGE_LIMIT = 500;

export const overlapListQuerySchema = z
  .strictObject({
    from: calendarDateSchema,
    to: calendarDateSchema,
    programId: z.uuid().optional(),
    personId: z.uuid().optional(),
    status: overlapStatusSchema.optional(),
    /** `WORKING` (drafts and pending changes; needs schedule management) or `PUBLISHED`. */
    view: overlapViewSchema.default('WORKING'),
    limit: z.coerce.number().int().min(1).max(OVERLAP_PAGE_LIMIT).default(100),
    cursor: z.string().min(1).max(200).optional(),
  })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type OverlapListQuery = z.infer<typeof overlapListQuerySchema>;

/**
 * One side of an overlap. `FULL` when the caller may see that duty; otherwise `BUSY`: the
 * Person is busy in another program during the overlap, and nothing else (S29, owner
 * decision O3: no program, position, label, location, times or authorization details).
 */
export const overlapSideSchema = z.discriminatedUnion('visibility', [
  z
    .object({
      visibility: z.literal('FULL'),
      occurrenceId: z.uuid(),
      assignmentId: z.uuid(),
      programId: z.uuid(),
      localDate: calendarDateSchema,
      startAt: isoDateTime,
      endAt: isoDateTime,
      label: z.string().nullable(),
      workLocationId: z.uuid().nullable(),
    })
    .strict(),
  z.object({ visibility: z.literal('BUSY') }).strict(),
]);
export type OverlapSide = z.infer<typeof overlapSideSchema>;

export const overlapSchema = z
  .object({
    personId: z.uuid(),
    view: overlapViewSchema,
    status: overlapStatusSchema,
    /** The overlapping portion only (half-open). */
    overlapStartAt: isoDateTime,
    overlapEndAt: isoDateTime,
    a: overlapSideSchema,
    b: overlapSideSchema,
    /** Both sides visible only; otherwise null. */
    differentLocations: z.boolean().nullable(),
    authorizationId: z.uuid().nullable(),
  })
  .strict();
export type Overlap = z.infer<typeof overlapSchema>;

export const overlapListResponseSchema = z
  .object({ items: z.array(overlapSchema), nextCursor: z.string().nullable() })
  .strict();
export type OverlapListResponse = z.infer<typeof overlapListResponseSchema>;

export const OVERLAP_AUTHORIZATION_KINDS = ['STANDING', 'TEMPORARY', 'ONE_TIME'] as const;
export const overlapAuthorizationKindSchema = z.enum(OVERLAP_AUTHORIZATION_KINDS);
/** `EXPIRED` is derived: a TEMPORARY authorization whose last day has passed. */
export const OVERLAP_AUTHORIZATION_STATES = ['ACTIVE', 'EXPIRED', 'REVOKED'] as const;
export const overlapAuthorizationStateSchema = z.enum(OVERLAP_AUTHORIZATION_STATES);
/** At most this many duties in one ONE_TIME authorization. */
export const OVERLAP_ONE_TIME_LIMIT = 50;

export const overlapAuthorizationSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    assignmentAId: z.uuid(),
    assignmentBId: z.uuid(),
    programAId: z.uuid(),
    programBId: z.uuid(),
    kind: overlapAuthorizationKindSchema,
    validFrom: calendarDateSchema.nullable(),
    validTo: calendarDateSchema.nullable(),
    /**
     * Owner acceptance review (2026-11-11): the approval metadata below (statement, reason,
     * approver and revoker identities, revocation reason) is `FULL` only for callers holding
     * `schedules.approve_overlap` covering both recorded programs (organization-wide approvers
     * included); otherwise `WITHHELD` and those fields are `null`.
     */
    approvalDetails: z.enum(['FULL', 'WITHHELD']),
    compatibilityStatement: z.string().nullable(),
    reason: z.string().nullable(),
    approverScope: z.enum(['ORGANIZATION', 'PROGRAM']),
    approvedById: z.uuid().nullable(),
    approvedAt: isoDateTime,
    state: overlapAuthorizationStateSchema,
    revokedById: z.uuid().nullable(),
    revokedAt: isoDateTime.nullable(),
    revokeReason: z.string().nullable(),
    occurrences: z.array(
      z
        .object({
          occurrenceId: z.uuid(),
          approvedStartAt: isoDateTime,
          approvedEndAt: isoDateTime,
        })
        .strict(),
    ),
    /** Batch 3.4B (Q3): coverage named by a ONE_TIME authorization, with its approved interval. */
    coverage: z.array(
      z
        .object({
          coverageId: z.uuid(),
          approvedStartAt: isoDateTime,
          approvedEndAt: isoDateTime,
        })
        .strict(),
    ),
    version,
  })
  .strict();
export type OverlapAuthorization = z.infer<typeof overlapAuthorizationSchema>;

export const overlapAuthorizationListQuerySchema = z.strictObject({
  personId: z.uuid().optional(),
  assignmentId: z.uuid().optional(),
  state: overlapAuthorizationStateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(OVERLAP_PAGE_LIMIT).default(100),
  cursor: z.string().min(1).max(200).optional(),
});
export type OverlapAuthorizationListQuery = z.infer<typeof overlapAuthorizationListQuerySchema>;

export const overlapAuthorizationListResponseSchema = z
  .object({ items: z.array(overlapAuthorizationSchema), nextCursor: z.string().nullable() })
  .strict();
export type OverlapAuthorizationListResponse = z.infer<
  typeof overlapAuthorizationListResponseSchema
>;

const statement = z.string().trim().min(1).max(500);

/** `POST /schedules/overlap-authorizations`. The two assignments may be given in any order. */
export const createOverlapAuthorizationRequestSchema = z
  .strictObject({
    personId: z.uuid(),
    assignmentAId: z.uuid(),
    assignmentBId: z.uuid(),
    kind: overlapAuthorizationKindSchema,
    validFrom: calendarDateSchema.optional(),
    validTo: calendarDateSchema.optional(),
    occurrenceIds: z.array(z.uuid()).min(1).max(OVERLAP_ONE_TIME_LIMIT).optional(),
    /** Batch 3.4B (Q3): coverage assignments a ONE_TIME authorization names. */
    coverageIds: z.array(z.uuid()).min(1).max(OVERLAP_ONE_TIME_LIMIT).optional(),
    /** Why the duties are physically compatible (ARCHITECTURE §7.2, §7.3). */
    compatibilityStatement: statement,
    reason,
  })
  .refine((v) => v.assignmentAId !== v.assignmentBId, {
    path: ['assignmentBId'],
    message: 'must be a different assignment',
  })
  .refine((v) => v.kind !== 'STANDING' || v.validTo === undefined, {
    path: ['validTo'],
    message: 'a standing authorization has no end date',
  })
  .refine((v) => v.kind !== 'TEMPORARY' || (v.validFrom !== undefined && v.validTo !== undefined), {
    path: ['validTo'],
    message: 'a temporary authorization needs validFrom and validTo',
  })
  .refine(
    (v) =>
      v.kind !== 'TEMPORARY' ||
      v.validFrom === undefined ||
      v.validTo === undefined ||
      v.validTo >= v.validFrom,
    { path: ['validTo'], message: 'must not be before validFrom' },
  )
  .refine(
    (v) =>
      v.kind !== 'ONE_TIME' ||
      ((v.occurrenceIds?.length ?? 0) + (v.coverageIds?.length ?? 0) >= 2 &&
        (v.occurrenceIds?.length ?? 0) + (v.coverageIds?.length ?? 0) <= OVERLAP_ONE_TIME_LIMIT &&
        v.validFrom === undefined &&
        v.validTo === undefined),
    {
      path: ['occurrenceIds'],
      message: 'a one-time authorization names at least two duties or coverage, and no dates',
    },
  )
  .refine(
    (v) => v.kind === 'ONE_TIME' || (v.occurrenceIds === undefined && v.coverageIds === undefined),
    {
      path: ['occurrenceIds'],
      message: 'only a one-time authorization names duties or coverage',
    },
  );
export type CreateOverlapAuthorizationRequest = z.infer<
  typeof createOverlapAuthorizationRequestSchema
>;

export const revokeOverlapAuthorizationRequestSchema = z.strictObject({ version, reason });
export type RevokeOverlapAuthorizationRequest = z.infer<
  typeof revokeOverlapAuthorizationRequestSchema
>;

/** The revocation result: future published overlaps it leaves unauthorized (visible ones). */
export const revokeOverlapAuthorizationResponseSchema = z
  .object({
    authorization: overlapAuthorizationSchema,
    affected: z
      .object({ count: z.number().int().min(0), overlaps: z.array(overlapSchema) })
      .strict(),
  })
  .strict();
export type RevokeOverlapAuthorizationResponse = z.infer<
  typeof revokeOverlapAuthorizationResponseSchema
>;

// ---------------------------------------------------------------------------
// Batch 3.5: the Phase 4 contract (ARCHITECTURE §14.1; R12.3; API-CONTRACTS §7)
// ---------------------------------------------------------------------------

/** At most this many days (attribution dates, inclusive) per expected-segments request. */
export const EXPECTED_SEGMENT_MAX_DAYS = 31;

export const expectedSegmentsQuerySchema = z
  .strictObject({ personId: z.uuid(), from: calendarDateSchema, to: calendarDateSchema })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type ExpectedSegmentsQuery = z.infer<typeof expectedSegmentsQuerySchema>;

export const EXPECTED_SEGMENT_ROLES = ['ORIGINAL', 'COVERAGE', 'UNCOVERED'] as const;
export const expectedSegmentRoleSchema = z.enum(EXPECTED_SEGMENT_ROLES);

/**
 * One expected interval, derived from PUBLISHED state only (never stored, never edited). Half
 * open `[startAt, endAt)`. `UNCOVERED`: `personId` and `assignmentId` are null (R12.3).
 * "Scheduled" never implies "present" (§14.1); `coverSought` is informational only.
 */
export const expectedWorkSegmentSchema = z
  .object({
    personId: z.uuid().nullable(),
    assignmentId: z.uuid().nullable(),
    programId: z.uuid(),
    positionId: z.uuid(),
    workLocationId: z.uuid().nullable(),
    occurrenceId: z.uuid(),
    /** The occurrence's published revision. */
    occurrenceRevision: z.number().int().min(1),
    role: expectedSegmentRoleSchema,
    coverageAssignmentId: z.uuid().nullable(),
    /** Duty groups (S33) are not implemented yet: always null. */
    dutyGroupId: z.uuid().nullable(),
    slotId: z.uuid().nullable(),
    coverSought: z.boolean(),
    startAt: z.iso.datetime({ offset: true }),
    endAt: z.iso.datetime({ offset: true }),
    localDate: calendarDateSchema,
    label: z.string().nullable(),
    overlapAuthorizationIds: z.array(z.uuid()),
  })
  .strict();
export type ExpectedWorkSegment = z.infer<typeof expectedWorkSegmentSchema>;

export const expectedSegmentsResponseSchema = z
  .object({
    personId: z.uuid(),
    from: calendarDateSchema,
    to: calendarDateSchema,
    /**
     * `coverSought` comes from working-state `EXPLORING` requests, shown only to readers with
     * working access (P34B-18). False here means it was computed only for those duties (P35-14).
     */
    coverSoughtDisclosed: z.boolean(),
    items: z.array(expectedWorkSegmentSchema),
  })
  .strict();
export type ExpectedSegmentsResponse = z.infer<typeof expectedSegmentsResponseSchema>;
