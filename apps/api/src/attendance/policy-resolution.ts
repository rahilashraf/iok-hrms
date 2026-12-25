import {
  ATTENDANCE_PRECEDENCE,
  type AttendanceBindingLevel,
  type AttendanceMode,
  type AttendancePolicyDiagnostic,
  type AttendancePolicyResolutionDetail,
  attendancePolicyRulesSchema,
  attendanceRulesProblems,
  type AttendancePolicyRules,
  type ErrorCode,
} from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import {
  type ContextInterval,
  contextAt,
  dayContext,
  loadContextIntervals,
} from './assignment-context.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Attendance policy resolution (Phase 4, Batch 4.1; ATTENDANCE-POLICY-ENGINE §3–§5; P4-D1,
 * P4-D29). Pure decision over facts loaded in one consistent snapshot:
 *
 * 1. The assignment must be ACTIVE and in effect on the date.
 * 2. Precedence ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION (DEPARTMENT is inactive and
 *    never consulted). The first level with a binding in force on the date wins, **entirely**:
 *    fields are never merged across policies.
 * 3. The winning policy's content is the revision effective on that date, never its newest.
 * 4. Two bindings of one level and target on the same date are an invariant violation (AI7):
 *    `POLICY_RESOLUTION_CONFLICT`, never an arbitrary choice.
 * 5. **Historical context** (Batch 4.1A, Owner decisions H1–H3). Unless an ASSIGNMENT binding
 *    wins, the POSITION and PROGRAM levels need the assignment's context **on the date**, read
 *    from `assignment_context_history` (recorded transition instants). A date with exactly one
 *    reliable context uses it. A date touched by two contexts (a transition during the day) is
 *    ambiguous for date-only resolution (H2), and a date with any unknown legacy interval has no
 *    reliable context: both are `POLICY_CONTEXT_UNRELIABLE`. Nothing is chosen at midnight or at
 *    either end of the day, and current values are never substituted for unknown history.
 * 6. No binding at any level: `POLICY_UNRESOLVED`. Nothing is substituted.
 */

export interface AssignmentContextFacts {
  readonly assignmentId: string;
  readonly personId: string;
  readonly positionId: string;
  readonly programId: string;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly status: string;
  /** Batch 4.1A: the recorded context intervals touching the loaded date range. */
  readonly intervals: readonly ContextInterval[];
}

export interface BindingFacts {
  readonly id: string;
  readonly policyId: string;
  readonly level: AttendanceBindingLevel;
  readonly targetId: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

export interface RevisionFacts {
  readonly id: string;
  readonly policyId: string;
  readonly revision: number;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly mode: AttendanceMode;
  readonly rules: AttendancePolicyRules;
  /** False when the stored rules do not parse or do not fit the mode (direct SQL writes). */
  readonly valid?: boolean;
}

export interface PolicyFacts {
  readonly organizationId: string | null;
  readonly assignments: ReadonlyMap<string, AssignmentContextFacts>;
  /** Keyed by `${level}:${targetId}`. */
  readonly bindings: ReadonlyMap<string, readonly BindingFacts[]>;
  /** Keyed by policy id, ordered by revision. */
  readonly revisions: ReadonlyMap<string, readonly RevisionFacts[]>;
}

export interface ResolutionFailure {
  readonly ok: false;
  readonly code: Extract<
    ErrorCode,
    | 'ASSIGNMENT_NOT_IN_EFFECT'
    | 'POLICY_UNRESOLVED'
    | 'POLICY_CONTEXT_UNRELIABLE'
    | 'POLICY_RESOLUTION_CONFLICT'
  >;
  readonly detail: string;
  readonly diagnostic?: AttendancePolicyDiagnostic;
}

export type ResolutionOutcome =
  { readonly ok: true; readonly resolution: AttendancePolicyResolutionDetail } | ResolutionFailure;

export interface OrganizationRevisionOutcome {
  readonly ok: boolean;
  readonly binding?: BindingFacts;
  readonly revision?: RevisionFacts;
  readonly failure?: ResolutionFailure;
}

const inForce = (from: string, to: string | null, date: string) =>
  from <= date && (to === null || date <= to);

/** The bindings of one target in force on `date` (more than one is an invariant violation). */
function bindingsOn(
  facts: PolicyFacts,
  level: AttendanceBindingLevel,
  targetId: string,
  date: string,
): readonly BindingFacts[] {
  return (facts.bindings.get(`${level}:${targetId}`) ?? []).filter((b) =>
    inForce(b.effectiveFrom, b.effectiveTo, date),
  );
}

function revisionOn(facts: PolicyFacts, policyId: string, date: string): RevisionFacts | undefined {
  return (facts.revisions.get(policyId) ?? []).find((r) =>
    inForce(r.effectiveFrom, r.effectiveTo, date),
  );
}

function conflict(
  level: AttendanceBindingLevel,
  found: readonly BindingFacts[],
): ResolutionFailure {
  return {
    ok: false,
    code: 'POLICY_RESOLUTION_CONFLICT',
    detail: `More than one ${level} policy binding is in force on this date. This is a data integrity problem: no policy was chosen.`,
    diagnostic: { cause: 'EQUAL_SPECIFICITY', level, bindingIds: found.map((b) => b.id).sort() },
  };
}

/** Resolve the whole policy revision for one assignment on one organization-local date. */
export function resolveFromFacts(
  facts: PolicyFacts,
  assignmentId: string,
  date: string,
  /**
   * Batch 4.2 (kiosk eligibility): resolve the POSITION and PROGRAM levels with the assignment's
   * authoritative context AT this instant (on `date`) instead of the whole date. Omitted: the
   * date-only rules above, unchanged (H2: a transfer day stays ambiguous for date resolution).
   */
  instant?: Date,
): ResolutionOutcome {
  const a = facts.assignments.get(assignmentId);
  if (
    !a ||
    a.status !== 'ACTIVE' ||
    date < a.startDate ||
    (a.endDate !== null && date > a.endDate)
  ) {
    return {
      ok: false,
      code: 'ASSIGNMENT_NOT_IN_EFFECT',
      detail: 'The assignment is cancelled or not in effect on this date.',
    };
  }

  let winner: BindingFacts | undefined;
  for (const level of ATTENDANCE_PRECEDENCE) {
    let target: string | null;
    if (level === 'ASSIGNMENT') {
      target = a.assignmentId;
    } else if (level === 'ORGANIZATION') {
      target = facts.organizationId;
    } else {
      // POSITION and PROGRAM depend on the assignment's context on the date (rule 5), or at the
      // instant when one is given (an unknown or unreliable instant context fails closed).
      if (instant !== undefined) {
        const at = contextAt(a.intervals, instant);
        if (at.kind === 'UNKNOWN') {
          return {
            ok: false,
            code: 'POLICY_CONTEXT_UNRELIABLE',
            detail:
              'The assignment’s position and program at this instant are not reliably recorded, so its policy cannot be established.',
            diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
          };
        }
        target = level === 'POSITION' ? at.positionId : at.programId;
        if (target === null) continue;
        const foundAt = bindingsOn(facts, level, target, date);
        if (foundAt.length > 1) return conflict(level, foundAt);
        if (foundAt.length === 1) {
          winner = foundAt[0];
          break;
        }
        continue;
      }
      const day = dayContext(a.intervals, date);
      if (day.kind === 'UNKNOWN') {
        return {
          ok: false,
          code: 'POLICY_CONTEXT_UNRELIABLE',
          detail:
            'The assignment’s position and program on this date are not reliably recorded, so its policy on this date cannot be established.',
          diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
        };
      }
      if (day.kind === 'AMBIGUOUS') {
        return {
          ok: false,
          code: 'POLICY_CONTEXT_UNRELIABLE',
          detail:
            'The assignment’s position or program changed during this date, so a policy for the date as a whole cannot be established.',
          diagnostic: { cause: 'ASSIGNMENT_CONTEXT_CHANGED' },
        };
      }
      target = level === 'POSITION' ? day.positionId : day.programId;
    }
    if (target === null) continue;
    const found = bindingsOn(facts, level, target, date);
    if (found.length > 1) return conflict(level, found);
    if (found.length === 1) {
      winner = found[0];
      break;
    }
  }

  if (!winner) {
    return {
      ok: false,
      code: 'POLICY_UNRESOLVED',
      detail:
        'No attendance policy applies on this date: no binding is in force at any level, including the organization default.',
      diagnostic: { cause: 'NO_ORGANIZATION_BINDING' },
    };
  }
  const revision = revisionOn(facts, winner.policyId, date);
  if (!revision) {
    return {
      ok: false,
      code: 'POLICY_UNRESOLVED',
      detail: 'The bound policy has no revision in effect on this date.',
      diagnostic: { cause: 'NO_REVISION_ON_DATE', level: winner.level, bindingIds: [winner.id] },
    };
  }
  if (revision.valid === false) {
    return {
      ok: false,
      code: 'POLICY_UNRESOLVED',
      detail: 'The applicable policy revision has invalid stored rules, so it is not used.',
      diagnostic: { cause: 'INVALID_STORED_RULES', level: winner.level, bindingIds: [winner.id] },
    };
  }
  return {
    ok: true,
    resolution: {
      assignmentId,
      date,
      level: winner.level,
      targetId: winner.targetId,
      bindingId: winner.id,
      policyId: winner.policyId,
      revisionId: revision.id,
      revision: revision.revision,
      mode: revision.mode,
      rules: revision.rules,
    },
  };
}

/**
 * P4-D29: the ORGANIZATION policy revision in force on `date` (whole-session rules), chosen
 * independently of any assignment's winning policy.
 */
export function organizationRevisionFromFacts(
  facts: PolicyFacts,
  date: string,
): OrganizationRevisionOutcome {
  const unresolved = (diagnostic: AttendancePolicyDiagnostic): OrganizationRevisionOutcome => ({
    ok: false,
    failure: {
      ok: false,
      code: 'POLICY_UNRESOLVED',
      detail: 'No organization attendance policy is in force on this date.',
      diagnostic,
    },
  });
  if (facts.organizationId === null) return unresolved({ cause: 'NO_ORGANIZATION_BINDING' });
  const found = bindingsOn(facts, 'ORGANIZATION', facts.organizationId, date);
  if (found.length > 1) return { ok: false, failure: conflict('ORGANIZATION', found) };
  const binding = found[0];
  if (!binding) return unresolved({ cause: 'NO_ORGANIZATION_BINDING' });
  const revision = revisionOn(facts, binding.policyId, date);
  if (!revision) {
    return unresolved({
      cause: 'NO_REVISION_ON_DATE',
      level: 'ORGANIZATION',
      bindingIds: [binding.id],
    });
  }
  if (revision.valid === false) {
    return unresolved({
      cause: 'INVALID_STORED_RULES',
      level: 'ORGANIZATION',
      bindingIds: [binding.id],
    });
  }
  return { ok: true, binding, revision };
}

// ---------------------------------------------------------------------------------------------
// Fact loading: a fixed number of statements whatever the number of assignments or dates
// (no N+1). Callers pass a transaction so every statement reads the same snapshot.
// ---------------------------------------------------------------------------------------------

type Reader = Prisma.TransactionClient | PrismaService;

/** An `assignments` row as `loadPolicyFacts` reads it (`status` as text). */
export interface PolicyAssignmentRow {
  id: string;
  person_id: string;
  position_id: string;
  program_id: string;
  start_date: Date;
  end_date: Date | null;
  status: string;
}

interface BindingRow {
  id: string;
  policy_id: string;
  level: AttendanceBindingLevel;
  target_id: string;
  effective_from: Date;
  effective_to: Date | null;
}

interface RevisionRow {
  id: string;
  policy_id: string;
  revision: number;
  effective_from: Date;
  effective_to: Date | null;
  mode: AttendanceMode;
  rules: AttendancePolicyRules;
}

/** The `assignments` rows `loadPolicyFacts` reads for `ids`. */
export async function loadPolicyAssignmentRows(
  reader: Reader,
  ids: readonly string[],
): Promise<PolicyAssignmentRow[]> {
  if (ids.length === 0) return [];
  return reader.$queryRaw<PolicyAssignmentRow[]>`
    SELECT a.id, a.person_id, a.position_id, a.program_id, a.start_date, a.end_date,
           a.status::text AS status
    FROM assignments a WHERE a.id = ANY(${[...ids]}::uuid[])`;
}

/**
 * Load the facts needed to resolve `assignmentIds` (any number) over `[from, to]`, and the
 * organization's own bindings (P4-D29), in five statements.
 */
export async function loadPolicyFacts(
  reader: Reader,
  input: {
    readonly assignmentIds: readonly string[];
    readonly from: string;
    readonly to: string;
    /**
     * Batch 4.5P (C3): the organization row (`id`, `timezone`) the caller already read in the
     * same transaction (the derivation window). Omitted: read here, as before.
     */
    readonly organization?: { readonly id: string | null; readonly tz: string | null };
    /**
     * The `assignments` rows of exactly `assignmentIds` that the caller already read in the same
     * transaction (kiosk eligibility, under the Person lock). Omitted, or not exactly those ids:
     * read here, as before.
     */
    readonly assignmentRows?: readonly PolicyAssignmentRow[];
  },
): Promise<PolicyFacts> {
  const org = input.organization
    ? [input.organization]
    : await reader.$queryRaw<{ id: string; tz: string }[]>`
        SELECT id, timezone AS tz FROM organizations LIMIT 1`;
  const organizationId = org[0]?.id ?? null;
  const tz = org[0]?.tz ?? 'America/Toronto';
  const ids = [...new Set(input.assignmentIds)];

  const given = input.assignmentRows;
  const assignmentRows =
    ids.length === 0
      ? []
      : given &&
          given.length === ids.length &&
          new Set(given.map((r) => r.id)).size === ids.length &&
          given.every((r) => ids.includes(r.id))
        ? given
        : await loadPolicyAssignmentRows(reader, ids);
  // Rule 5: the recorded context intervals touching the range (Batch 4.1A).
  const intervals = await loadContextIntervals(reader, tz, ids, {
    from: input.from,
    to: input.to,
  });

  const assignments = new Map<string, AssignmentContextFacts>();
  const positions = new Set<string>();
  const programs = new Set<string>();
  for (const row of assignmentRows) {
    const own = intervals.get(row.id) ?? [];
    assignments.set(row.id, {
      assignmentId: row.id,
      personId: row.person_id,
      positionId: row.position_id,
      programId: row.program_id,
      startDate: fromDbDate(row.start_date),
      endDate: row.end_date ? fromDbDate(row.end_date) : null,
      status: row.status,
      intervals: own,
    });
    for (const i of own) {
      if (i.positionId !== null) positions.add(i.positionId);
      if (i.programId !== null) programs.add(i.programId);
    }
  }

  const bindingRows = await reader.$queryRaw<BindingRow[]>`
    SELECT id, policy_id, level, target_id, effective_from, effective_to
    FROM attendance_policy_bindings
    WHERE daterange(effective_from, effective_to, '[]') && daterange(${input.from}::date, ${input.to}::date, '[]')
      AND ((level = 'ASSIGNMENT' AND target_id = ANY(${ids}::uuid[]))
        OR (level = 'POSITION' AND target_id = ANY(${[...positions]}::uuid[]))
        OR (level = 'PROGRAM' AND target_id = ANY(${[...programs]}::uuid[]))
        OR (level = 'ORGANIZATION' AND target_id = ${organizationId}::uuid))`;
  const bindings = new Map<string, BindingFacts[]>();
  const policyIds = new Set<string>();
  for (const row of bindingRows) {
    const key = `${row.level}:${row.target_id}`;
    const list = bindings.get(key) ?? [];
    list.push({
      id: row.id,
      policyId: row.policy_id,
      level: row.level,
      targetId: row.target_id,
      effectiveFrom: fromDbDate(row.effective_from),
      effectiveTo: row.effective_to ? fromDbDate(row.effective_to) : null,
    });
    bindings.set(key, list);
    policyIds.add(row.policy_id);
  }

  const revisionRows =
    policyIds.size === 0
      ? []
      : await reader.$queryRaw<RevisionRow[]>`
      SELECT id, policy_id, revision, effective_from, effective_to, mode::text AS mode, rules
      FROM attendance_policy_revisions
      WHERE policy_id = ANY(${[...policyIds]}::uuid[])
        AND daterange(effective_from, effective_to, '[]') && daterange(${input.from}::date, ${input.to}::date, '[]')
      ORDER BY policy_id, revision`;
  const revisions = new Map<string, RevisionFacts[]>();
  for (const row of revisionRows) {
    const list = revisions.get(row.policy_id) ?? [];
    list.push({
      id: row.id,
      policyId: row.policy_id,
      revision: row.revision,
      effectiveFrom: fromDbDate(row.effective_from),
      effectiveTo: row.effective_to ? fromDbDate(row.effective_to) : null,
      mode: row.mode,
      rules: row.rules,
      valid: storedRulesValid(row.mode, row.rules),
    });
    revisions.set(row.policy_id, list);
  }

  return { organizationId, assignments, bindings, revisions };
}

/** Every calendar date from `from` to `to` inclusive (`YYYY-MM-DD`; no time zone involved). */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** The calendar date after `date`. */
export function nextDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** The calendar date before `date`. */
export function previousDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Stored rules are re-validated on every load; anything else fails closed (review finding 5). */
export function storedRulesValid(mode: AttendanceMode, rules: unknown): boolean {
  const parsed = attendancePolicyRulesSchema.safeParse(rules);
  return parsed.success && attendanceRulesProblems(mode, parsed.data).length === 0;
}
