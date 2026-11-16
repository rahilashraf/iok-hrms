import type {
  EligibilityFinding,
  PublicationProblem,
  PublicationWarning,
  RequirementEnforcement,
} from '@iok/contracts';
import { bestQualification } from '../documents/qualification-standing.js';
import { fromDbDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.4A: scheduling eligibility (ARCHITECTURE §6.4, refinements R3 and R11; Decisions
 * S13, S28, S34, S35).
 *
 * **The evaluation is the Phase 2 derived eligibility** (`bestQualification`: MET,
 * EXPIRING_SOON, UNVERIFIED, EXPIRED, MISSING), evaluated for each duty's dates instead of
 * "today" (R3.3):
 * - a requirement **applies** when the duty's frozen program and position, and its
 *   assignment's engagement kind, match the requirement (a null dimension matches any), and the
 *   duty's attribution date lies within the requirement's dates;
 * - it is **met** when the Person has an active qualification of the type whose latest
 *   verification decision is `VERIFIED`, whose issue date (if known) is on or before the
 *   duty's **start** local date (PP-L4, Owner rule 2026-11-12, Batch 3.8), and whose expiry
 *   (if any) is on or after the duty's **end** local date (an overnight duty must be covered
 *   until it ends);
 * - `EXPIRING_SOON` (within 30 days of that date) is met, with a warning.
 *
 * **Tiers** (R3.2, R11.2), applied only when enforcement is ACTIVE:
 * - `BLOCKING` unmet → `SAFEGUARDING_REQUIREMENT_UNMET` (no override, S35);
 * - `UNCLASSIFIED` unmet → `REQUIREMENT_UNCLASSIFIED` (treated as blocking, explained);
 * - `ADVISORY` unmet → warning `ELIGIBILITY_ADVISORY_UNMET` (acknowledged);
 * - any `EXPIRING_SOON` → warning `QUALIFICATION_EXPIRING` (acknowledged).
 * Before activation nothing blocks or warns; findings are displayed and recorded with
 * `NOT_ACTIVE` (R11.4). A met requirement never blocks, whatever its classification.
 */

export type QualificationState = 'MET' | 'EXPIRING_SOON' | 'UNVERIFIED' | 'EXPIRED' | 'MISSING';

/** One applicable requirement evaluated for one duty (the full record kept in snapshots). */
export interface RequirementEvaluation {
  readonly requirementId: string;
  readonly qualificationTypeId: string;
  readonly qualificationTypeName: string;
  readonly enforcement: RequirementEnforcement;
  readonly state: QualificationState;
  readonly qualificationId: string | null;
  readonly verificationId: string | null;
  readonly expiresOn: string | null;
}

export interface DutyEvaluation {
  readonly occurrenceId: string;
  readonly assignmentId: string;
  readonly personId: string;
  /** The local date the qualification must still be valid on (the duty's end date). */
  readonly evaluatedOn: string;
  readonly requirements: readonly RequirementEvaluation[];
}

/** The immutable record stored with a publication item (S28, S35). */
export interface EligibilitySnapshot {
  readonly enforcement: 'ACTIVE' | 'NOT_ACTIVE';
  readonly evaluatedOn: string;
  readonly requirements: readonly RequirementEvaluation[];
  readonly acknowledged: readonly string[];
  /** Security review M1 (R3.2): the reason given with eligibility acknowledgements. */
  readonly acknowledgementReason: string | null;
}

export const ELIGIBILITY_WARNING_CODES = [
  'ELIGIBILITY_ADVISORY_UNMET',
  'QUALIFICATION_EXPIRING',
] as const;
export type EligibilityWarningCode = (typeof ELIGIBILITY_WARNING_CODES)[number];

/** Whether eligibility enforcement has been activated (R11.3 step 6). */
export async function enforcementActive(reader: Reader): Promise<boolean> {
  const rows = await reader.$queryRaw<{ active: boolean }[]>`
    SELECT eligibility_enforcement_active_at IS NOT NULL AS active FROM scheduling_settings`;
  // Security review L2: fail closed. The singleton is created by the migration and can never
  // be deleted; its absence means a damaged database, not "not active".
  if (rows.length !== 1) throw new Error('scheduling_settings must contain exactly one row');
  return rows[0]?.active === true;
}

interface AppliesRow {
  occurrence_id: string;
  assignment_id: string;
  person_id: string;
  /** The duty's attribution (start) local date: a qualification must be issued by then. */
  start_date: Date;
  end_date: Date;
  requirement_id: string | null;
  enforcement: RequirementEnforcement | null;
  type_id: string | null;
  type_name: string | null;
}

/**
 * Evaluates the holders of `occurrenceIds` at their **working** values (what would be
 * published), one entry per duty in input order. Duties with no applicable requirement get an
 * empty list.
 */
export async function evaluateDuties(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<DutyEvaluation[]> {
  if (occurrenceIds.length === 0) return [];
  const ids = [...new Set(occurrenceIds)];
  const rows = await reader.$queryRaw<AppliesRow[]>`
    WITH d AS (
      SELECT o.id, o.assignment_id, o.person_id, o.program_id, o.position_id, o.local_date,
             (o.local_date + o.end_day_offset) AS end_date, e.kind AS engagement_kind
      FROM shift_occurrences o
      JOIN assignments a ON a.id = o.assignment_id
      JOIN engagements e ON e.id = a.engagement_id
      WHERE o.id = ANY(${ids}::uuid[]))
    SELECT d.id AS occurrence_id, d.assignment_id, d.person_id, d.local_date AS start_date, d.end_date,
           r.id AS requirement_id, r.enforcement::text AS enforcement,
           t.id AS type_id, t.name::text AS type_name
    FROM d
    LEFT JOIN eligibility_requirements r
      ON (r.program_id IS NULL OR r.program_id = d.program_id)
     AND (r.position_id IS NULL OR r.position_id = d.position_id)
     AND (r.engagement_kind IS NULL OR r.engagement_kind = d.engagement_kind)
     AND d.local_date >= r.start_date
     AND d.local_date <= coalesce(r.end_date, 'infinity'::date)
    LEFT JOIN qualification_types t ON t.id = r.qualification_type_id
    ORDER BY d.id, t.name, r.id`;
  return evaluateRows(reader, rows, ids);
}

/** One substitute evaluated for one duty (Batch 3.4B): `key` identifies the result. */
export interface SubstituteSubject {
  readonly key: string;
  readonly occurrenceId: string;
  readonly substituteAssignmentId: string;
}

/**
 * Batch 3.4B (S13, R3.3): evaluates **substitutes** with the same engine as the holders. A
 * requirement applies by the covered duty's frozen program and position and the duty's
 * attribution date, and by the **substitute's** engagement kind; it is met by the
 * **substitute Person**'s qualifications valid on the duty's end local date (P34A-4). One entry
 * per subject in input order; `occurrenceId` of each result carries the subject's `key`.
 * The Phase 2 and 3.4A semantics are unchanged, apart from the PP-L4 issue-date rule.
 */
export async function evaluateSubstitutes(
  reader: Reader,
  subjects: readonly SubstituteSubject[],
): Promise<DutyEvaluation[]> {
  if (subjects.length === 0) return [];
  const keys = subjects.map((x) => x.key);
  const rows = await reader.$queryRaw<AppliesRow[]>`
    WITH x AS (
      SELECT * FROM unnest(${keys}::text[], ${subjects.map((x) => x.occurrenceId)}::uuid[],
                           ${subjects.map((x) => x.substituteAssignmentId)}::uuid[])
        AS x(key, occurrence_id, assignment_id)),
    d AS (
      SELECT x.key AS id, a.id AS assignment_id, a.person_id, o.program_id, o.position_id,
             o.local_date, (o.local_date + o.end_day_offset) AS end_date,
             e.kind AS engagement_kind
      FROM x
      JOIN shift_occurrences o ON o.id = x.occurrence_id
      JOIN assignments a ON a.id = x.assignment_id
      JOIN engagements e ON e.id = a.engagement_id)
    SELECT d.id AS occurrence_id, d.assignment_id, d.person_id, d.local_date AS start_date, d.end_date,
           r.id AS requirement_id, r.enforcement::text AS enforcement,
           t.id AS type_id, t.name::text AS type_name
    FROM d
    LEFT JOIN eligibility_requirements r
      ON (r.program_id IS NULL OR r.program_id = d.program_id)
     AND (r.position_id IS NULL OR r.position_id = d.position_id)
     AND (r.engagement_kind IS NULL OR r.engagement_kind = d.engagement_kind)
     AND d.local_date >= r.start_date
     AND d.local_date <= coalesce(r.end_date, 'infinity'::date)
    LEFT JOIN qualification_types t ON t.id = r.qualification_type_id
    ORDER BY d.id, t.name, r.id`;
  return evaluateRows(reader, rows, [...new Set(keys)]);
}

/** The qualification step shared by duties and substitutes (unchanged from Batch 3.4A). */
async function evaluateRows(
  reader: Reader,
  rows: AppliesRow[],
  ids: readonly string[],
): Promise<DutyEvaluation[]> {
  const persons = [...new Set(rows.map((r) => r.person_id))];
  const types = [...new Set(rows.flatMap((r) => (r.type_id ? [r.type_id] : [])))];
  const quals =
    types.length === 0
      ? []
      : await reader.$queryRaw<
          {
            id: string;
            person_id: string;
            type_id: string;
            issued_on: Date | null;
            expires_on: Date | null;
            decision: 'VERIFIED' | 'REJECTED' | 'REVOKED' | null;
            verification_id: string | null;
          }[]
        >`
          SELECT q.id, q.person_id, q.qualification_type_id AS type_id, q.issued_on, q.expires_on, lv.decision,
                 lv.id AS verification_id
          FROM person_qualifications q
          LEFT JOIN LATERAL (
            SELECT v.id, v.decision FROM qualification_verifications v
            WHERE v.qualification_id = q.id AND v.qualification_version = q.version
            ORDER BY v.decided_at DESC, v.id DESC LIMIT 1) lv ON TRUE
          WHERE q.person_id = ANY(${persons}::uuid[])
            AND q.qualification_type_id = ANY(${types}::uuid[]) AND q.status = 'ACTIVE'`;
  const byDuty = new Map<string, DutyEvaluation & { requirements: RequirementEvaluation[] }>();
  for (const r of rows) {
    const evaluatedOn = fromDbDate(r.end_date);
    let duty = byDuty.get(r.occurrence_id);
    if (!duty) {
      duty = {
        occurrenceId: r.occurrence_id,
        assignmentId: r.assignment_id,
        personId: r.person_id,
        evaluatedOn,
        requirements: [],
      };
      byDuty.set(r.occurrence_id, duty);
    }
    if (!r.requirement_id || !r.type_id || !r.enforcement) continue;
    // PP-L4 (Owner rule 2026-11-12): a qualification issued after the duty's start date never
    // satisfies a requirement for that duty (every tier; the duty is evaluated as if the Person
    // did not hold it). An unknown issue date is not "later". Expiry stays checked against the
    // duty's end date (`evaluatedOn`). The Phase 2 "today" display is unchanged.
    const startDate = fromDbDate(r.start_date);
    const best = bestQualification(
      quals.filter(
        (q) =>
          q.person_id === r.person_id &&
          q.type_id === r.type_id &&
          (q.issued_on === null || fromDbDate(q.issued_on) <= startDate),
      ),
      evaluatedOn,
    );
    duty.requirements.push({
      requirementId: r.requirement_id,
      qualificationTypeId: r.type_id,
      qualificationTypeName: r.type_name ?? '',
      enforcement: r.enforcement,
      state: best?.state ?? 'MISSING',
      qualificationId: best?.id ?? null,
      verificationId: best?.verificationId ?? null,
      expiresOn: best?.expiresOn ?? null,
    });
  }
  return ids.flatMap((id) => {
    const d = byDuty.get(id);
    return d ? [d] : [];
  });
}

/** Unmet (MISSING, UNVERIFIED, EXPIRED) or expiring requirements of a duty, for display. */
export function findingsOf(d: DutyEvaluation, occurrence = true): EligibilityFinding[] {
  return d.requirements
    .filter((r) => r.state !== 'MET')
    .map((r) => ({
      occurrenceId: occurrence ? d.occurrenceId : null,
      assignmentId: d.assignmentId,
      requirementId: r.requirementId,
      qualificationTypeName: r.qualificationTypeName,
      enforcement: r.enforcement,
      outcome: r.state === 'EXPIRING_SOON' ? ('EXPIRING_SOON' as const) : ('UNMET' as const),
    }));
}

/**
 * The tiers (R3.2, R11.2): blocking problems and acknowledgeable warnings for the duties, when
 * enforcement is active. Pure; unit-tested.
 */
export function eligibilityOutcome(
  duties: readonly DutyEvaluation[],
  active: boolean,
): { problems: PublicationProblem[]; warnings: PublicationWarning[] } {
  const problems: PublicationProblem[] = [];
  const advisory = new Set<string>();
  const expiring = new Set<string>();
  if (!active) return { problems, warnings: [] };
  for (const d of duties) {
    for (const r of d.requirements) {
      if (r.state === 'MET') continue;
      if (r.state === 'EXPIRING_SOON') {
        expiring.add(d.occurrenceId);
        continue;
      }
      if (r.enforcement === 'BLOCKING' || r.enforcement === 'UNCLASSIFIED') {
        problems.push({
          code:
            r.enforcement === 'BLOCKING'
              ? 'SAFEGUARDING_REQUIREMENT_UNMET'
              : 'REQUIREMENT_UNCLASSIFIED',
          subjectType: 'OCCURRENCE',
          subjectId: d.occurrenceId,
          requirementId: r.requirementId,
        });
      } else {
        advisory.add(d.occurrenceId);
      }
    }
  }
  const warnings: PublicationWarning[] = [];
  if (advisory.size > 0) {
    warnings.push({ code: 'ELIGIBILITY_ADVISORY_UNMET', subjectIds: [...advisory].sort() });
  }
  if (expiring.size > 0) {
    warnings.push({ code: 'QUALIFICATION_EXPIRING', subjectIds: [...expiring].sort() });
  }
  return { problems, warnings };
}

export function snapshotOf(
  d: DutyEvaluation,
  active: boolean,
  acknowledged: readonly string[],
  reason: string | null = null,
): EligibilitySnapshot {
  const codes = acknowledged.filter((c) =>
    (ELIGIBILITY_WARNING_CODES as readonly string[]).includes(c),
  );
  return {
    enforcement: active ? 'ACTIVE' : 'NOT_ACTIVE',
    evaluatedOn: d.evaluatedOn,
    requirements: d.requirements,
    acknowledged: codes,
    acknowledgementReason: codes.length > 0 ? reason : null,
  };
}
