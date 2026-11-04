import { z } from 'zod';

/**
 * Organization and program structure (Phase 2, Batch 2.1). Design:
 * `docs/phase-2/ARCHITECTURE.md` §2 and `docs/phase-2/API-CONTRACTS.md` §2.
 *
 * Every request schema is strict: unknown fields are rejected. In particular the ordinary
 * update routes do not accept the protected legal-identity fields (`legalName`, `timezone`,
 * `status`); those change only through the Owner-only identity routes or by migration.
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const ORGANIZATION_ROUTES = {
  organization: '/organization',
  identity: '/organization/identity',
  legalEmployers: '/organization/legal-employers',
  legalEmployer: (id: string) => `/organization/legal-employers/${id}`,
  legalEmployerIdentity: (id: string) => `/organization/legal-employers/${id}/identity`,
  programs: '/organization/programs',
  program: (id: string) => `/organization/programs/${id}`,
  programWorkLocations: (id: string) => `/organization/programs/${id}/work-locations`,
  endProgramWorkLocation: (linkId: string) => `/organization/program-work-locations/${linkId}/end`,
  positions: '/organization/positions',
  position: (id: string) => `/organization/positions/${id}`,
  workLocations: '/organization/work-locations',
  workLocation: (id: string) => `/organization/work-locations/${id}`,
  deactivate: (kind: OrganizationEntityKind, id: string) =>
    `/organization/${kind}/${id}/deactivate`,
  reactivate: (kind: OrganizationEntityKind, id: string) =>
    `/organization/${kind}/${id}/reactivate`,
  reference: '/organization/reference',
} as const;

export const ORGANIZATION_ENTITY_KINDS = ['programs', 'positions', 'work-locations'] as const;
export type OrganizationEntityKind = (typeof ORGANIZATION_ENTITY_KINDS)[number];

export const RECORD_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export const recordStatusSchema = z.enum(RECORD_STATUSES);
export type RecordStatus = z.infer<typeof recordStatusSchema>;

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
/** An ordinary administrative reason (redacted like every audit reason). */
const reason = z.string().trim().min(1).max(500);
/** Protected identity changes need a meaningful explanation, not a token word. */
const identityReason = z.string().trim().min(10).max(500);

/** A calendar date `YYYY-MM-DD` that exists (no 2026-02-30). */
export const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (YYYY-MM-DD)')
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, 'must be a real calendar date')
  .refine((value) => value >= '1900-01-01' && value <= '2999-12-31', 'is out of range');

const name = z.string().trim().min(2).max(200);
const legalName = z.string().trim().min(2).max(200);
const code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,20}$/, 'must be 1–20 letters, digits or hyphens');
const description = z.string().trim().min(1).max(1000);
const shortText = (max: number) => z.string().trim().min(1).max(max);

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

const hasChange = (body: Record<string, unknown>) =>
  Object.keys(body).some((key) => key !== 'version' && key !== 'reason');

// ---------------------------------------------------------------------------
// Organization (singleton) and its protected identity
// ---------------------------------------------------------------------------

export const organizationSchema = z
  .object({
    id: z.uuid(),
    /** Protected: changed only by an Owner through `PUT /organization/identity`. */
    legalName: z.string(),
    displayName: z.string(),
    shortName: z.string().nullable(),
    /** Protected: changed only by a reviewed migration. */
    timezone: z.string(),
    version,
    updatedAt: isoDateTime,
  })
  .strict();
export type Organization = z.infer<typeof organizationSchema>;

/** `PATCH /organization`: ordinary fields only. */
export const updateOrganizationRequestSchema = z
  .object({
    version,
    displayName: name.optional(),
    shortName: shortText(50).nullable().optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['displayName'] });
export type UpdateOrganizationRequest = z.infer<typeof updateOrganizationRequestSchema>;

/**
 * Owner-only change of a protected legal name (organization or legal employer). The new
 * name must be typed twice (`confirmLegalName`) and a meaningful reason given.
 */
export const legalIdentityChangeRequestSchema = z
  .object({
    version,
    legalName,
    confirmLegalName: z.string(),
    reason: identityReason,
  })
  .strict()
  .refine((body) => body.confirmLegalName.trim() === body.legalName, {
    message: 'must repeat the new legal name exactly',
    path: ['confirmLegalName'],
  });
export type LegalIdentityChangeRequest = z.infer<typeof legalIdentityChangeRequestSchema>;

// ---------------------------------------------------------------------------
// Legal employer
// ---------------------------------------------------------------------------

export const legalEmployerSchema = z
  .object({
    id: z.uuid(),
    /** Protected (Owner-only identity route). */
    legalName: z.string(),
    operatingName: z.string().nullable(),
    /** Protected (migration only). */
    status: recordStatusSchema,
    version,
    updatedAt: isoDateTime,
  })
  .strict();
export type LegalEmployer = z.infer<typeof legalEmployerSchema>;

export const legalEmployerListResponseSchema = z
  .object({ legalEmployers: z.array(legalEmployerSchema) })
  .strict();
export type LegalEmployerListResponse = z.infer<typeof legalEmployerListResponseSchema>;

/** `PATCH /organization/legal-employers/:id`: the operating name only. */
export const updateLegalEmployerRequestSchema = z
  .object({
    version,
    operatingName: shortText(200).nullable(),
    reason,
  })
  .strict();
export type UpdateLegalEmployerRequest = z.infer<typeof updateLegalEmployerRequestSchema>;

// ---------------------------------------------------------------------------
// Shared list query and lifecycle
// ---------------------------------------------------------------------------

export const ORGANIZATION_PAGE_SIZE_MAX = 100;

/** `GET /organization/{programs|positions|work-locations}`. Stable order: field, then id. */
export const organizationListQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(100).optional(),
    status: recordStatusSchema.optional(),
    sort: z.enum(['name', 'createdAt']).default('name'),
    order: z.enum(['asc', 'desc']).default('asc'),
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, ORGANIZATION_PAGE_SIZE_MAX, 25),
  })
  .strict();
export type OrganizationListQuery = z.infer<typeof organizationListQuerySchema>;

/** Deactivate or reactivate a program, position or work location. */
export const recordLifecycleRequestSchema = z.object({ version, reason }).strict();
export type RecordLifecycleRequest = z.infer<typeof recordLifecycleRequestSchema>;

const pageFields = {
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  total: z.number().int().min(0),
};

// ---------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------

export const programSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    code: z.string().nullable(),
    description: z.string().nullable(),
    /** Informational only; never affects access or assignments. */
    operationalStartDate: calendarDateSchema.nullable(),
    operationalEndDate: calendarDateSchema.nullable(),
    status: recordStatusSchema,
    version,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type Program = z.infer<typeof programSchema>;

/** What currently references a program (later batches add assignments and oversight). */
export const programUsageSchema = z
  .object({
    /** Program–location links that are current or upcoming. */
    openWorkLocationLinks: z.number().int().min(0),
    /** Unrevoked PROGRAM-scoped role grants (grantable from Batch 2.8). */
    unrevokedProgramGrants: z.number().int().min(0),
    /** Current or upcoming non-cancelled assignments in the program (Batch 2.4). */
    currentOrUpcomingAssignments: z.number().int().min(0),
  })
  .strict();

export const programDetailSchema = programSchema.extend({ usage: programUsageSchema }).strict();
export type ProgramDetail = z.infer<typeof programDetailSchema>;

export const programListResponseSchema = z
  .object({ items: z.array(programSchema), ...pageFields })
  .strict();
export type ProgramListResponse = z.infer<typeof programListResponseSchema>;

const datesInOrder = (start: string | null | undefined, end: string | null | undefined) =>
  !start || !end || end >= start;

export const createProgramRequestSchema = z
  .object({
    name,
    code: code.optional(),
    description: description.optional(),
    operationalStartDate: calendarDateSchema.optional(),
    operationalEndDate: calendarDateSchema.optional(),
  })
  .strict()
  .refine((b) => datesInOrder(b.operationalStartDate, b.operationalEndDate), {
    message: 'must not be before the operational start date',
    path: ['operationalEndDate'],
  });
export type CreateProgramRequest = z.infer<typeof createProgramRequestSchema>;

/** `null` clears an optional field. Date order is re-checked against stored values. */
export const updateProgramRequestSchema = z
  .object({
    version,
    name: name.optional(),
    code: code.nullable().optional(),
    description: description.nullable().optional(),
    operationalStartDate: calendarDateSchema.nullable().optional(),
    operationalEndDate: calendarDateSchema.nullable().optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['name'] })
  .refine((b) => datesInOrder(b.operationalStartDate, b.operationalEndDate), {
    message: 'must not be before the operational start date',
    path: ['operationalEndDate'],
  });
export type UpdateProgramRequest = z.infer<typeof updateProgramRequestSchema>;

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

export const positionSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    code: z.string().nullable(),
    /** Optional free text (decision P3). */
    category: z.string().nullable(),
    description: z.string().nullable(),
    status: recordStatusSchema,
    version,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type Position = z.infer<typeof positionSchema>;

export const positionListResponseSchema = z
  .object({ items: z.array(positionSchema), ...pageFields })
  .strict();
export type PositionListResponse = z.infer<typeof positionListResponseSchema>;

export const createPositionRequestSchema = z
  .object({
    title: name,
    code: code.optional(),
    category: shortText(100).optional(),
    description: description.optional(),
  })
  .strict();
export type CreatePositionRequest = z.infer<typeof createPositionRequestSchema>;

export const updatePositionRequestSchema = z
  .object({
    version,
    title: name.optional(),
    code: code.nullable().optional(),
    category: shortText(100).nullable().optional(),
    description: description.nullable().optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['title'] });
export type UpdatePositionRequest = z.infer<typeof updatePositionRequestSchema>;

// ---------------------------------------------------------------------------
// Work locations (spec "Location", renamed: deviation D1)
// ---------------------------------------------------------------------------

const addressFields = {
  addressLine1: shortText(200),
  addressLine2: shortText(200),
  city: shortText(100),
  province: shortText(50),
  postalCode: shortText(20),
};

export const workLocationSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    addressLine1: z.string().nullable(),
    addressLine2: z.string().nullable(),
    city: z.string().nullable(),
    province: z.string().nullable(),
    postalCode: z.string().nullable(),
    status: recordStatusSchema,
    version,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type WorkLocation = z.infer<typeof workLocationSchema>;

export const workLocationDetailSchema = workLocationSchema
  .extend({
    usage: z
      .object({
        openProgramLinks: z.number().int().min(0),
        /** Current or upcoming non-cancelled assignments at the location (Batch 2.4). */
        currentOrUpcomingAssignments: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type WorkLocationDetail = z.infer<typeof workLocationDetailSchema>;

export const workLocationListResponseSchema = z
  .object({ items: z.array(workLocationSchema), ...pageFields })
  .strict();
export type WorkLocationListResponse = z.infer<typeof workLocationListResponseSchema>;

export const createWorkLocationRequestSchema = z
  .object({
    name,
    addressLine1: addressFields.addressLine1.optional(),
    addressLine2: addressFields.addressLine2.optional(),
    city: addressFields.city.optional(),
    province: addressFields.province.optional(),
    postalCode: addressFields.postalCode.optional(),
  })
  .strict();
export type CreateWorkLocationRequest = z.infer<typeof createWorkLocationRequestSchema>;

export const updateWorkLocationRequestSchema = z
  .object({
    version,
    name: name.optional(),
    addressLine1: addressFields.addressLine1.nullable().optional(),
    addressLine2: addressFields.addressLine2.nullable().optional(),
    city: addressFields.city.nullable().optional(),
    province: addressFields.province.nullable().optional(),
    postalCode: addressFields.postalCode.nullable().optional(),
  })
  .strict()
  .refine(hasChange, { message: 'must change at least one field', path: ['name'] });
export type UpdateWorkLocationRequest = z.infer<typeof updateWorkLocationRequestSchema>;

// ---------------------------------------------------------------------------
// Program–work-location links (effective calendar dates, America/Toronto)
// ---------------------------------------------------------------------------

export const EFFECTIVE_PHASES = ['UPCOMING', 'CURRENT', 'ENDED'] as const;
export const effectivePhaseSchema = z.enum(EFFECTIVE_PHASES);

export const programWorkLocationSchema = z
  .object({
    id: z.uuid(),
    programId: z.uuid(),
    workLocation: z.object({ id: z.uuid(), name: z.string(), status: recordStatusSchema }).strict(),
    startDate: calendarDateSchema,
    /** Inclusive; null while open. */
    endDate: calendarDateSchema.nullable(),
    /** Derived from the dates and today's date in the organization time zone. */
    phase: effectivePhaseSchema,
    version,
    createdAt: isoDateTime,
  })
  .strict();
export type ProgramWorkLocation = z.infer<typeof programWorkLocationSchema>;

export const programWorkLocationListQuerySchema = z
  .object({
    page: queryInt(1, 10_000, 1),
    pageSize: queryInt(1, ORGANIZATION_PAGE_SIZE_MAX, 50),
  })
  .strict();
export type ProgramWorkLocationListQuery = z.infer<typeof programWorkLocationListQuerySchema>;

export const programWorkLocationListResponseSchema = z
  .object({ items: z.array(programWorkLocationSchema), ...pageFields })
  .strict();
export type ProgramWorkLocationListResponse = z.infer<typeof programWorkLocationListResponseSchema>;

export const linkWorkLocationRequestSchema = z
  .object({ workLocationId: z.uuid(), startDate: calendarDateSchema })
  .strict();
export type LinkWorkLocationRequest = z.infer<typeof linkWorkLocationRequestSchema>;

export const endProgramWorkLocationRequestSchema = z
  .object({ version, endDate: calendarDateSchema, reason })
  .strict();
export type EndProgramWorkLocationRequest = z.infer<typeof endProgramWorkLocationRequestSchema>;

export const linkIdParamsSchema = z.object({ linkId: z.uuid() }).strict();

// ---------------------------------------------------------------------------
// Reference lists for pickers
// ---------------------------------------------------------------------------

export const REFERENCE_KINDS = [
  'programs',
  'positions',
  'workLocations',
  'legalEmployers',
] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

/** `GET /organization/reference?kinds=programs,positions&status=ACTIVE`. */
export const organizationReferenceQuerySchema = z
  .object({
    kinds: z
      .string()
      .max(100)
      .transform((value) => value.split(','))
      .pipe(
        z
          .array(z.enum(REFERENCE_KINDS))
          .min(1)
          .refine((kinds) => new Set(kinds).size === kinds.length, 'must not repeat a kind'),
      )
      .optional()
      .transform((value) => value ?? [...REFERENCE_KINDS]),
    status: recordStatusSchema.default('ACTIVE'),
  })
  .strict();
export type OrganizationReferenceQuery = z.infer<typeof organizationReferenceQuerySchema>;

const referenceItem = z
  .object({
    id: z.uuid(),
    name: z.string(),
    code: z.string().nullable(),
    status: recordStatusSchema,
  })
  .strict();

/** Minimal lists only: no counts, addresses or descriptions. Omitted kinds are absent. */
export const organizationReferenceResponseSchema = z
  .object({
    programs: z.array(referenceItem).optional(),
    positions: z.array(referenceItem).optional(),
    workLocations: z.array(referenceItem).optional(),
    legalEmployers: z.array(referenceItem).optional(),
  })
  .strict();
export type OrganizationReferenceResponse = z.infer<typeof organizationReferenceResponseSchema>;

/** Upper bound on each reference list (pickers; IOK has a handful of each). */
export const REFERENCE_LIST_MAX = 500;

export const organizationKindParamsSchema = z
  .object({ kind: z.enum(ORGANIZATION_ENTITY_KINDS), id: z.uuid() })
  .strict();
