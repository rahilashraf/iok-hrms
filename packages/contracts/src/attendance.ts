import { z } from 'zod';
import { calendarDateSchema } from './organization.js';

/**
 * Attendance: Phase 4, Batch 4.1 (attendance domain and policy foundation). Design:
 * docs/phase-4/ATTENDANCE-POLICY-ENGINE.md, DATA-MODEL.md §2, API-CONTRACTS.md §10;
 * OPEN-DECISIONS P4-D1, P4-D2, P4-D11, P4-D12, P4-D13, P4-D14, P4-D15, P4-D16, P4-D29, P4-D34.
 *
 * - Batch 4.1 **stores and validates** policy rules and resolves which policy revision applies
 *   to an assignment on a date. It does not capture attendance: no rule here has any effect on
 *   evidence until the batches that consume it (sessions 4.3, presence 4.4, derivation 4.5,
 *   exceptions and approvals 4.6).
 * - Approved fixed values are the only values the schemas accept (rounding NONE; early arrival
 *   UNSCHEDULED; out-of-window and unscheduled presence FLAG; unscheduled timed time FLAG).
 *   Rejected alternatives are not configurable.
 * - Nothing is defaulted silently. {@link ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS} records the
 *   approved defaults for administrators to choose; the API never fills them in.
 * - Effective dates are organization-local calendar dates (America/Toronto). An effective date
 *   must be after today (P4-D34); today or earlier is `400 RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`.
 */

/** Routes are relative to {@link API_BASE_PATH}. */
export const ATTENDANCE_ROUTES = {
  policies: '/attendance/policies',
  policy: (id: string) => `/attendance/policies/${id}`,
  policyRevisions: (id: string) => `/attendance/policies/${id}/revisions`,
  policyBindings: '/attendance/policy-bindings',
  policyBinding: (id: string) => `/attendance/policy-bindings/${id}`,
  policyResolution: '/attendance/policy-resolution',
} as const;

export const ATTENDANCE_MODES = ['TIMED', 'PRESENCE', 'NONE'] as const;
export const attendanceModeSchema = z.enum(ATTENDANCE_MODES);
export type AttendanceMode = z.infer<typeof attendanceModeSchema>;

export const ATTENDANCE_POLICY_STATUSES = ['ACTIVE', 'ARCHIVED'] as const;
export const attendancePolicyStatusSchema = z.enum(ATTENDANCE_POLICY_STATUSES);
export type AttendancePolicyStatus = z.infer<typeof attendancePolicyStatusSchema>;

/**
 * Binding levels in precedence order (P4-D1 option b): ASSIGNMENT, POSITION, PROGRAM,
 * ORGANIZATION. DEPARTMENT exists in the data model as a reserved level and is always refused
 * (P35: departments do not exist).
 */
export const ATTENDANCE_BINDING_LEVELS = [
  'ASSIGNMENT',
  'POSITION',
  'PROGRAM',
  'ORGANIZATION',
] as const;
export const attendanceBindingLevelSchema = z.enum(ATTENDANCE_BINDING_LEVELS);
export type AttendanceBindingLevel = z.infer<typeof attendanceBindingLevelSchema>;

/** Resolution order: the first level with a binding in force on the date wins, entirely. */
export const ATTENDANCE_PRECEDENCE: readonly AttendanceBindingLevel[] = ATTENDANCE_BINDING_LEVELS;

/** Exception types a policy may list as approval-blocking (ARCHITECTURE §8; P4-D16). */
export const ATTENDANCE_EXCEPTION_TYPES = [
  'MISSING_CLOCK_IN',
  'MISSING_CLOCK_OUT',
  'DUPLICATE_ATTEMPT',
  'UNSCHEDULED_ATTENDANCE',
  'LATE_START',
  'EARLY_DEPARTURE',
  'LONG_SESSION',
  'REQUIRED_BREAK_NOT_TAKEN',
  'BREAK_END_MISSING',
  'PRESENCE_NOT_CONFIRMED',
  'PRESENCE_OUTSIDE_WINDOW',
  'UNSCHEDULED_PRESENCE',
  'AMBIGUOUS_ALLOCATION',
  'UNAUTHORIZED_OVERLAP',
  'SCHEDULE_CHANGED_AFTER_CAPTURE',
  'LOCATION_MISMATCH',
  'NETWORK_UNEXPECTED',
  'INCONSISTENT_EVIDENCE',
] as const;
export const attendanceExceptionTypeSchema = z.enum(ATTENDANCE_EXCEPTION_TYPES);
export type AttendanceExceptionType = z.infer<typeof attendanceExceptionTypeSchema>;

/**
 * Approved defaults, for administrators to choose explicitly (P4-D11, P4-D12). The API never
 * applies them: a policy states every value it uses.
 */
export const ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS = Object.freeze({
  maxSessionMinutes: 960,
  presenceWindowBeforeMinutes: 30,
  // Owner decision 2027-01-01 (Imam PRESENCE exception): 30 before, 10 after, inclusive.
  presenceWindowAfterMinutes: 10,
});

const minutes = (min: number, max: number) => z.number().int().min(min).max(max);
const reason = z.string().trim().min(1).max(500);

function uniqueList<T extends z.ZodType>(item: T, max: number) {
  return z
    .array(item)
    .max(max)
    .refine((values) => new Set(values).size === values.length, 'must not repeat a value');
}

/** TIMED classification settings (P4-D13, P4-D15). Classification only; never durations. */
export const attendanceTimedRulesSchema = z
  .object({
    graceLateMinutes: minutes(0, 240).nullable(),
    graceEarlyDepartureMinutes: minutes(0, 240).nullable(),
    /** P4-D13/P4-D15: early time is never attributed automatically. */
    earlyArrival: z.literal('UNSCHEDULED'),
    /** Approved: unscheduled timed time is recorded and flagged, never discarded. */
    unscheduledTimed: z.literal('FLAG'),
  })
  .strict();

/** Kiosk breaks and their classification (P4-D14; applied per allocation, ARCHITECTURE §5). */
export const attendanceBreakRulesSchema = z
  .object({
    kioskBreaksEnabled: z.boolean(),
    classification: z.enum(['PAID', 'UNPAID']),
  })
  .strict();

/** Presence confirmation windows (P4-D11): outside and unscheduled are always flagged. */
export const attendancePresenceRulesSchema = z
  .object({
    windowBeforeMinutes: minutes(0, 720),
    windowAfterMinutes: minutes(0, 720),
    outsideWindow: z.literal('FLAG'),
    unscheduled: z.literal('FLAG'),
    notConfirmedException: z.boolean(),
  })
  .strict();

/**
 * Whole-session rules (P4-D29): read only from the ORGANIZATION policy revision in force when a
 * physical session starts, never from an assignment's own policy. Required-break rules produce
 * exceptions only, never deductions (P4-D14).
 */
export const attendanceSessionRulesSchema = z
  .object({
    maxSessionMinutes: minutes(60, 1440),
    longSessionMinutes: minutes(1, 1440).nullable(),
    requiredBreaks: z
      .array(
        z.object({ afterMinutes: minutes(1, 1440), minUnpaidMinutes: minutes(1, 480) }).strict(),
      )
      .max(5),
  })
  .strict()
  .refine((s) => s.longSessionMinutes === null || s.longSessionMinutes < s.maxSessionMinutes, {
    path: ['longSessionMinutes'],
    message: 'must be shorter than the maximum session length',
  });

export const attendancePolicyRulesSchema = z
  .object({
    /** KIOSK: kiosk capture allowed. MANUAL: authorized administrators may record entries. */
    recordingMethods: uniqueList(z.enum(['KIOSK', 'MANUAL']), 2).min(1),
    kioskActions: uniqueList(z.enum(['CLOCK', 'BREAK', 'PRESENCE']), 3),
    timed: attendanceTimedRulesSchema.optional(),
    breaks: attendanceBreakRulesSchema.optional(),
    presence: attendancePresenceRulesSchema.optional(),
    session: attendanceSessionRulesSchema.optional(),
    /** P4-D13: no rounding in Phase 4. */
    rounding: z.literal('NONE'),
    approval: z
      .object({
        required: z.boolean(),
        blockingExceptionTypes: uniqueList(attendanceExceptionTypeSchema, 32),
      })
      .strict(),
    corrections: z.object({ employeeRequestsEnabled: z.boolean() }).strict(),
  })
  .strict();
export type AttendancePolicyRules = z.infer<typeof attendancePolicyRulesSchema>;

/**
 * Field compatibility with the mode (ATTENDANCE-POLICY-ENGINE §2). Returns the problems as
 * `[path, message]` pairs; empty when compatible.
 */
export function attendanceRulesProblems(
  mode: AttendanceMode,
  rules: AttendancePolicyRules,
): [string[], string][] {
  const problems: [string[], string][] = [];
  const kiosk = rules.recordingMethods.includes('KIOSK');
  const actions = new Set(rules.kioskActions);
  const forbid = (key: 'timed' | 'breaks' | 'presence', why: string) => {
    if (rules[key] !== undefined) problems.push([[key], why]);
  };
  if (!kiosk && actions.size > 0) {
    problems.push([['kioskActions'], 'must be empty unless KIOSK is a recording method']);
  }
  if (mode === 'TIMED') {
    if (!rules.timed) problems.push([['timed'], 'is required for a TIMED policy']);
    if (!rules.breaks) problems.push([['breaks'], 'is required for a TIMED policy']);
    if (!rules.session) problems.push([['session'], 'is required for a TIMED policy']);
    forbid('presence', 'is only for a PRESENCE policy');
    if (actions.has('PRESENCE')) {
      problems.push([['kioskActions'], 'PRESENCE is only for a PRESENCE policy']);
    }
    if (kiosk && !actions.has('CLOCK')) {
      problems.push([['kioskActions'], 'must include CLOCK when kiosk capture is allowed']);
    }
    if (actions.has('BREAK') !== (rules.breaks?.kioskBreaksEnabled === true)) {
      problems.push([['kioskActions'], 'BREAK must match breaks.kioskBreaksEnabled']);
    }
  } else if (mode === 'PRESENCE') {
    if (!rules.presence) problems.push([['presence'], 'is required for a PRESENCE policy']);
    forbid('timed', 'is only for a TIMED policy');
    forbid('breaks', 'is only for a TIMED policy');
    if (actions.has('CLOCK') || actions.has('BREAK')) {
      problems.push([['kioskActions'], 'CLOCK and BREAK are only for a TIMED policy']);
    }
    if (kiosk && !actions.has('PRESENCE')) {
      problems.push([['kioskActions'], 'must include PRESENCE when kiosk capture is allowed']);
    }
  } else {
    forbid('timed', 'is not used by a NONE policy');
    forbid('breaks', 'is not used by a NONE policy');
    forbid('presence', 'is not used by a NONE policy');
    if (kiosk) problems.push([['recordingMethods'], 'a NONE policy has no kiosk capture']);
  }
  return problems;
}

/** A revision's mode and rules, with the compatibility check (paths relative to the object). */
export const attendanceRevisionContent = {
  mode: attendanceModeSchema,
  rules: attendancePolicyRulesSchema,
  effectiveFrom: calendarDateSchema,
};

export function checkAttendanceRevision(
  value: { mode: AttendanceMode; rules: AttendancePolicyRules },
  ctx: z.RefinementCtx,
): void {
  for (const [path, message] of attendanceRulesProblems(value.mode, value.rules)) {
    ctx.addIssue({ code: 'custom', path: ['rules', ...path], message });
  }
}

const policyName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (v) => [...v].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f),
    'must not contain control characters',
  );

export const createAttendancePolicyRequestSchema = z
  .object({
    name: policyName,
    reason,
    revision: z.object(attendanceRevisionContent).strict().superRefine(checkAttendanceRevision),
  })
  .strict();
export type CreateAttendancePolicyRequest = z.infer<typeof createAttendancePolicyRequestSchema>;

export const createAttendancePolicyRevisionRequestSchema = z
  .object({
    /** The policy's `version` the change is based on (optimistic concurrency). */
    version: z.number().int().min(1),
    ...attendanceRevisionContent,
    reason,
  })
  .strict()
  .superRefine(checkAttendanceRevision);
export type CreateAttendancePolicyRevisionRequest = z.infer<
  typeof createAttendancePolicyRevisionRequestSchema
>;

/** DEPARTMENT is accepted by the parser only to be refused with a clear message (P35). */
const requestLevel = z
  .enum([...ATTENDANCE_BINDING_LEVELS, 'DEPARTMENT'])
  .refine((level) => level !== 'DEPARTMENT', {
    message: 'DEPARTMENT is reserved and inactive: departments do not exist',
  });

export const createAttendancePolicyBindingRequestSchema = z
  .object({
    policyId: z.uuid(),
    level: requestLevel,
    /** Required except for ORGANIZATION, whose target is always the organization. */
    targetId: z.uuid().optional(),
    effectiveFrom: calendarDateSchema,
    reason,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.level !== 'ORGANIZATION' && value.targetId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['targetId'], message: 'is required for this level' });
    }
  });
export type CreateAttendancePolicyBindingRequest = z.infer<
  typeof createAttendancePolicyBindingRequestSchema
>;

/** Replace the target's current binding from `effectiveFrom` (append-only; review F11). */
export const replaceAttendancePolicyBindingRequestSchema = z
  .object({
    version: z.number().int().min(1),
    policyId: z.uuid(),
    effectiveFrom: calendarDateSchema,
    reason,
  })
  .strict();
export type ReplaceAttendancePolicyBindingRequest = z.infer<
  typeof replaceAttendancePolicyBindingRequestSchema
>;

export const attendancePolicyListQuerySchema = z
  .object({
    status: attendancePolicyStatusSchema.optional(),
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type AttendancePolicyListQuery = z.infer<typeof attendancePolicyListQuerySchema>;

export const attendancePolicyResolutionQuerySchema = z
  .object({ assignmentId: z.uuid(), date: calendarDateSchema })
  .strict();
export type AttendancePolicyResolutionQuery = z.infer<typeof attendancePolicyResolutionQuerySchema>;

const isoDateTime = z.iso.datetime({ offset: true });

export const attendancePolicyRevisionSchema = z
  .object({
    id: z.uuid(),
    policyId: z.uuid(),
    revision: z.number().int().min(1),
    effectiveFrom: calendarDateSchema,
    effectiveTo: calendarDateSchema.nullable(),
    mode: attendanceModeSchema,
    /**
     * Null when the stored rules fail validation (only possible through a write outside the
     * API); such a revision is never used by resolution (`INVALID_STORED_RULES`).
     */
    rules: attendancePolicyRulesSchema.nullable(),
    rulesValid: z.boolean(),
    reason: z.string(),
    createdById: z.uuid(),
    createdAt: isoDateTime,
  })
  .strict();
export type AttendancePolicyRevision = z.infer<typeof attendancePolicyRevisionSchema>;

export const attendancePolicyBindingSchema = z
  .object({
    id: z.uuid(),
    bindingKey: z.uuid(),
    policyId: z.uuid(),
    level: attendanceBindingLevelSchema,
    targetId: z.uuid(),
    effectiveFrom: calendarDateSchema,
    effectiveTo: calendarDateSchema.nullable(),
    supersedesId: z.uuid().nullable(),
    reason: z.string(),
    createdById: z.uuid(),
    createdAt: isoDateTime,
    /** 1 while current (open-ended); 2 once replaced. */
    version: z.number().int().min(1),
  })
  .strict();
export type AttendancePolicyBinding = z.infer<typeof attendancePolicyBindingSchema>;

export const attendancePolicySummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    status: attendancePolicyStatusSchema,
    version: z.number().int().min(1),
    /** The latest revision (which may start in the future). */
    latestRevision: attendancePolicyRevisionSchema,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();
export type AttendancePolicySummary = z.infer<typeof attendancePolicySummarySchema>;

export const attendancePolicySchema = attendancePolicySummarySchema
  .extend({
    revisions: z.array(attendancePolicyRevisionSchema),
    /** Every binding of this policy, current and replaced (history is never removed). */
    bindings: z.array(attendancePolicyBindingSchema),
  })
  .strict();
export type AttendancePolicy = z.infer<typeof attendancePolicySchema>;

export const attendancePolicyListResponseSchema = z
  .object({ items: z.array(attendancePolicySummarySchema), nextCursor: z.uuid().nullable() })
  .strict();
export type AttendancePolicyListResponse = z.infer<typeof attendancePolicyListResponseSchema>;

/**
 * `GET /attendance/policy-resolution` (API-CONTRACTS §10): exactly `{revisionId, policyId, level,
 * targetId}` plus the echoed query. The policy's content stays visible only to organization-wide
 * readers (`GET /attendance/policies/:id`).
 */
export const attendancePolicyResolutionSchema = z
  .object({
    assignmentId: z.uuid(),
    date: calendarDateSchema,
    level: attendanceBindingLevelSchema,
    targetId: z.uuid(),
    policyId: z.uuid(),
    revisionId: z.uuid(),
  })
  .strict();
export type AttendancePolicyResolution = z.infer<typeof attendancePolicyResolutionSchema>;

/** Internal resolvers (later batches): the whole winning revision (no field merge). */
export const attendancePolicyResolutionDetailSchema = attendancePolicyResolutionSchema
  .extend({
    bindingId: z.uuid(),
    revision: z.number().int().min(1),
    mode: attendanceModeSchema,
    rules: attendancePolicyRulesSchema,
  })
  .strict();
export type AttendancePolicyResolutionDetail = z.infer<
  typeof attendancePolicyResolutionDetailSchema
>;

/**
 * Diagnostic extension of `POLICY_UNRESOLVED`, `POLICY_CONTEXT_UNRELIABLE` and
 * `POLICY_RESOLUTION_CONFLICT` problems: ids and levels only.
 */
export const attendancePolicyDiagnosticSchema = z
  .object({
    cause: z.enum([
      'NO_ORGANIZATION_BINDING',
      'NO_REVISION_ON_DATE',
      'ASSIGNMENT_CONTEXT_CHANGED',
      'ASSIGNMENT_CONTEXT_UNRECORDED',
      'EQUAL_SPECIFICITY',
      'INVALID_STORED_RULES',
    ]),
    level: attendanceBindingLevelSchema.optional(),
    bindingIds: z.array(z.uuid()).optional(),
  })
  .strict();
export type AttendancePolicyDiagnostic = z.infer<typeof attendancePolicyDiagnosticSchema>;
