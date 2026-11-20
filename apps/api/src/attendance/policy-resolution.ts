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
 * 5. **Historical context** (Owner instruction, Batch 4.1 §3). An assignment's position and
 *    program are edited in place; Phase 2 keeps their history only as API-written revisions
 *    (`workforce_revisions`, recorded instants, no effective dates). Unless an ASSIGNMENT
 *    binding wins, the POSITION and PROGRAM levels need the assignment's context on the date. It
 *    is used only when the latest recorded revision matches the current row and no position or
 *    program change was recorded on or after that date; otherwise `POLICY_CONTEXT_UNRELIABLE`.
 *    Current values are never substituted for unknown history.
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
  /** The latest recorded revision has the current position and program. */
  readonly contextRecorded: boolean;
  /** Organization-local date of the latest recorded position or program change, if any. */
  readonly contextChangedOn: string | null;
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
      // POSITION and PROGRAM depend on the assignment's context on the date (rule 5).
      if (!a.contextRecorded) {
        return {
          ok: false,
          code: 'POLICY_CONTEXT_UNRELIABLE',
          detail:
            'The assignment’s recorded position and program history does not match the assignment, so its policy on this date cannot be established.',
          diagnostic: { cause: 'ASSIGNMENT_CONTEXT_UNRECORDED' },
        };
      }
      if (a.contextChangedOn !== null && a.contextChangedOn >= date) {
        return {
          ok: false,
          code: 'POLICY_CONTEXT_UNRELIABLE',
          detail:
            'The assignment’s position or program was changed on or after this date, and the change has no effective date, so its policy on this date cannot be established.',
          diagnostic: { cause: 'ASSIGNMENT_CONTEXT_CHANGED' },
        };
      }
      target = level === 'POSITION' ? a.positionId : a.programId;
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

interface AssignmentRow {
  id: string;
  person_id: string;
  position_id: string;
  program_id: string;
  start_date: Date;
  end_date: Date | null;
  status: string;
  context_recorded: boolean | null;
  context_changed_on: Date | null;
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

/**
 * Load the facts needed to resolve `assignmentIds` (any number) over `[from, to]`, and the
 * organization's own bindings (P4-D29), in four statements.
 */
export async function loadPolicyFacts(
  reader: Reader,
  input: { readonly assignmentIds: readonly string[]; readonly from: string; readonly to: string },
): Promise<PolicyFacts> {
  const org = await reader.$queryRaw<{ id: string; tz: string }[]>`
    SELECT id, timezone AS tz FROM organizations LIMIT 1`;
  const organizationId = org[0]?.id ?? null;
  const tz = org[0]?.tz ?? 'America/Toronto';
  const ids = [...new Set(input.assignmentIds)];

  // Context reliability from the append-only assignment revisions (rule 5).
  const assignmentRows =
    ids.length === 0
      ? []
      : await reader.$queryRaw<AssignmentRow[]>`
      WITH revs AS (
        SELECT w.entity_id, w.recorded_at,
               w.snapshot->>'positionId' AS pos, w.snapshot->>'programId' AS prog,
               lag(w.snapshot->>'positionId') OVER p AS prev_pos,
               lag(w.snapshot->>'programId') OVER p AS prev_prog,
               lag(w.revision) OVER p AS prev_revision,
               row_number() OVER (PARTITION BY w.entity_id ORDER BY w.revision DESC) AS latest
        FROM workforce_revisions w
        WHERE w.entity_type = 'assignment' AND w.entity_id = ANY(${ids}::uuid[])
        WINDOW p AS (PARTITION BY w.entity_id ORDER BY w.revision))
      SELECT a.id, a.person_id, a.position_id, a.program_id, a.start_date, a.end_date,
             a.status::text AS status,
             (SELECT r.pos = a.position_id::text AND r.prog = a.program_id::text
                FROM revs r WHERE r.entity_id = a.id AND r.latest = 1) AS context_recorded,
             (SELECT max((r.recorded_at AT TIME ZONE ${tz})::date) FROM revs r
                WHERE r.entity_id = a.id AND r.prev_revision IS NOT NULL
                  AND (r.pos IS DISTINCT FROM r.prev_pos OR r.prog IS DISTINCT FROM r.prev_prog))
               AS context_changed_on
      FROM assignments a WHERE a.id = ANY(${ids}::uuid[])`;

  const assignments = new Map<string, AssignmentContextFacts>();
  const positions = new Set<string>();
  const programs = new Set<string>();
  for (const row of assignmentRows) {
    assignments.set(row.id, {
      assignmentId: row.id,
      personId: row.person_id,
      positionId: row.position_id,
      programId: row.program_id,
      startDate: fromDbDate(row.start_date),
      endDate: row.end_date ? fromDbDate(row.end_date) : null,
      status: row.status,
      contextRecorded: row.context_recorded === true,
      contextChangedOn: row.context_changed_on ? fromDbDate(row.context_changed_on) : null,
    });
    positions.add(row.position_id);
    programs.add(row.program_id);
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
