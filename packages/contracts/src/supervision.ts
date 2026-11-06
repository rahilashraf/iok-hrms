import { z } from 'zod';
import { calendarDateSchema, effectivePhaseSchema } from './organization.js';
import { effectiveStatusSchema } from './work.js';

/**
 * Supervision and program oversight (Phase 2, Batch 2.7). Design: ARCHITECTURE.md §7,
 * API-CONTRACTS.md §6; decisions P21 (D3), P33, P41 and P45 (approved 2026-11-06).
 *
 * - **Assignment supervision:** a Person supervises one specific assignment of another Person.
 * - **Person (general) supervision:** a Person supervises another Person across all their work.
 * - **Program oversight:** a Person is designated COORDINATOR or SUPERVISOR of a program.
 *
 * All three are effective-dated (calendar dates in America/Toronto, inclusive end; D5),
 * ACTIVE or CANCELLED (entered in error), and kept forever. **None of them confers any access**
 * (P21, P45): access comes only from role grants (scoped grants arrive in Batch 2.8).
 *
 * Safeguards: nobody supervises themselves or their own assignment; nobody creates, ends or
 * cancels a relationship or designation that involves their own Person (`403`); overlapping
 * person-level cycles and same-program mutual assignment supervision are refused (`409`), and
 * cross-program mutual assignment supervision is allowed with a warning (P41). The supervisor or
 * designated Person must be ACTIVE with a current engagement of any kind (P33).
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const SUPERVISION_ROUTES = {
  assignmentSupervision: (assignmentId: string) => `/assignments/${assignmentId}/supervision`,
  personSupervision: (personId: string) => `/people/${personId}/supervision`,
  endSupervision: (id: string) => `/supervision/${id}/end`,
  cancelSupervision: (id: string) => `/supervision/${id}/cancel`,
  programOversight: (programId: string) => `/organization/programs/${programId}/oversight`,
  endOversight: (id: string) => `/oversight/${id}/end`,
  cancelOversight: (id: string) => `/oversight/${id}/cancel`,
} as const;

export const SUPERVISION_KINDS = ['PRIMARY', 'SECONDARY'] as const;
export const supervisionKindSchema = z.enum(SUPERVISION_KINDS);
export type SupervisionKind = z.infer<typeof supervisionKindSchema>;

/** `assignment`: one assignment is supervised; `person`: general (person-level) supervision. */
export const SUPERVISION_TYPES = ['assignment', 'person'] as const;
export const supervisionTypeSchema = z.enum(SUPERVISION_TYPES);
export type SupervisionType = z.infer<typeof supervisionTypeSchema>;

export const OVERSIGHT_ROLES = ['COORDINATOR', 'SUPERVISOR'] as const;
export const oversightRoleSchema = z.enum(OVERSIGHT_ROLES);
export type OversightRole = z.infer<typeof oversightRoleSchema>;

/**
 * Warnings returned with a successful create. `cross_program_mutual_supervision`: the
 * assignment holder also supervises one of the new supervisor's assignments in another
 * program over overlapping dates (allowed, P41).
 */
export const SUPERVISION_WARNINGS = ['cross_program_mutual_supervision'] as const;
export const supervisionWarningSchema = z.enum(SUPERVISION_WARNINGS);
export type SupervisionWarning = z.infer<typeof supervisionWarningSchema>;

const isoDateTime = z.iso.datetime({ offset: true });
const version = z.number().int().min(1);
const reason = z.string().trim().min(1).max(1000);
const personRef = z.object({ personId: z.uuid(), displayName: z.string() }).strict();

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/**
 * One supervision relationship (tier 1). `assignment` is set for assignment supervision and
 * null for general supervision; `supervisee` is the assignment holder or the generally
 * supervised Person. `phase` is null when CANCELLED.
 */
export const supervisionRelationshipSchema = z
  .object({
    id: z.uuid(),
    type: supervisionTypeSchema,
    supervisor: personRef,
    supervisee: personRef,
    assignment: z
      .object({
        id: z.uuid(),
        program: z.object({ id: z.uuid(), name: z.string() }).strict(),
        position: z.object({ id: z.uuid(), title: z.string() }).strict(),
      })
      .strict()
      .nullable(),
    kind: supervisionKindSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema.nullable(),
    status: effectiveStatusSchema,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
  })
  .strict();
export type SupervisionRelationship = z.infer<typeof supervisionRelationshipSchema>;

export const supervisionListResponseSchema = z
  .object({ items: z.array(supervisionRelationshipSchema) })
  .strict();
export type SupervisionListResponse = z.infer<typeof supervisionListResponseSchema>;

/**
 * `GET /people/:id/supervision`: who supervises this Person (generally, and per assignment),
 * and whom this Person supervises. Relationships involving a Person the caller cannot see
 * (age protection) are omitted.
 */
export const personSupervisionResponseSchema = z
  .object({
    asSupervisee: z
      .object({
        general: z.array(supervisionRelationshipSchema),
        assignments: z.array(supervisionRelationshipSchema),
      })
      .strict(),
    asSupervisor: z.array(supervisionRelationshipSchema),
  })
  .strict();
export type PersonSupervisionResponse = z.infer<typeof personSupervisionResponseSchema>;

/** A create's result: the new relationship and any warnings (never a role grant). */
export const supervisionCreateResponseSchema = z
  .object({
    supervision: supervisionRelationshipSchema,
    warnings: z.array(supervisionWarningSchema),
  })
  .strict();
export type SupervisionCreateResponse = z.infer<typeof supervisionCreateResponseSchema>;

/** One program oversight designation (tier 1, informational only). */
export const programOversightSchema = z
  .object({
    id: z.uuid(),
    program: z.object({ id: z.uuid(), name: z.string() }).strict(),
    person: z.object({ id: z.uuid(), displayName: z.string() }).strict(),
    role: oversightRoleSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
    phase: effectivePhaseSchema.nullable(),
    status: effectiveStatusSchema,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    version,
    /**
     * Batch 2.8, `grants.read` organization-wide holders only (omitted otherwise): whether the
     * designated Person's linked account holds an effective PROGRAM grant for this program.
     * A reconciliation hint: the designation itself never confers access (P45).
     */
    hasProgramGrant: z.boolean().optional(),
  })
  .strict();
export type ProgramOversight = z.infer<typeof programOversightSchema>;

export const programOversightListResponseSchema = z
  .object({ items: z.array(programOversightSchema) })
  .strict();
export type ProgramOversightListResponse = z.infer<typeof programOversightListResponseSchema>;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** Lists: cancelled records only on request. */
export const supervisionListQuerySchema = z
  .object({ includeCancelled: z.enum(['true', 'false']).default('false') })
  .strict();
export type SupervisionListQuery = z.infer<typeof supervisionListQuerySchema>;

const datesInOrder = (b: { startDate: string; endDate?: string | null | undefined }) =>
  !b.endDate || b.endDate >= b.startDate;
const endAfterStart = { message: 'must not be before the start date', path: ['endDate'] };

/**
 * `POST /assignments/:id/supervision`. The dates must lie within the assignment's; the reason
 * is optional (API-CONTRACTS §6). Requires an `Idempotency-Key`.
 */
export const createAssignmentSupervisionRequestSchema = z
  .object({
    supervisorPersonId: z.uuid(),
    kind: supervisionKindSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable().optional(),
    reason: reason.optional(),
  })
  .strict()
  .refine(datesInOrder, endAfterStart);
export type CreateAssignmentSupervisionRequest = z.infer<
  typeof createAssignmentSupervisionRequestSchema
>;

/** `POST /people/:id/supervision` (general supervision; organization-wide only). */
export const createPersonSupervisionRequestSchema = z
  .object({
    supervisorPersonId: z.uuid(),
    kind: supervisionKindSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable().optional(),
    reason,
  })
  .strict()
  .refine(datesInOrder, endAfterStart);
export type CreatePersonSupervisionRequest = z.infer<typeof createPersonSupervisionRequestSchema>;

/** `POST /organization/programs/:id/oversight`. */
export const createProgramOversightRequestSchema = z
  .object({
    personId: z.uuid(),
    role: oversightRoleSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable().optional(),
    reason,
  })
  .strict()
  .refine(datesInOrder, endAfterStart);
export type CreateProgramOversightRequest = z.infer<typeof createProgramOversightRequestSchema>;

/**
 * `POST /supervision/:id/end` and `POST /oversight/:id/end`: the inclusive last day. It can
 * only bring the end forward (never extend), and not before the start (cancel instead).
 */
export const endRelationshipRequestSchema = z
  .object({ version, endDate: calendarDateSchema, reason })
  .strict();
export type EndRelationshipRequest = z.infer<typeof endRelationshipRequestSchema>;
