import { z } from 'zod';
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

export const OCCURRENCE_ORIGINS = ['TEMPLATE', 'ONE_OFF'] as const;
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
export const scheduleImpactSchema = z
  .object({
    change: z.enum(['END', 'START_LATER', 'CANCEL', 'TRANSFER']),
    occurrences: z.number().int().min(0),
    templates: z.number().int().min(0),
    earliestDate: calendarDateSchema.nullable(),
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
    /** No visible responsible holder: no expected work. */
    unstaffed: z.boolean(),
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
