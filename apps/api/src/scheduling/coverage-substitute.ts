import type {
  CoverageEligibility,
  CoverageRefusalCode,
  CoverageWarningCode,
  EligibilityFinding,
} from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type DutyEvaluation,
  type EligibilitySnapshot,
  evaluateSubstitutes,
  findingsOf,
  snapshotOf,
} from './eligibility.js';
import { slotAdmitsProtectedSql, slotNeedsOrganizationSql } from './slot-management.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.4B: whether a substitute may cover a duty (ARCHITECTURE §6.4; R3; S12–S14; R-M3).
 *
 * - **Structural refusals** (always enforced, no override): the substitute assignment is not
 *   ACTIVE, is not current on the duty's attribution date, or is in another program (S12); the
 *   substitute is the duty's holder; a volunteer engagement would cover a non-volunteer duty
 *   (S14); an age-protected Person on a program-managed slot duty (R-M3 / SM4 applied to
 *   coverage).
 * - **Qualifications** (the Batch 3.4A engine, unchanged): once enforcement is active, a
 *   `BLOCKING` or unclassified unmet requirement refuses; `ADVISORY` unmet and expiring
 *   qualifications warn. Before activation they are findings only (P34A-5).
 * - **Position suitability** (S13 tier 3): a substitute assignment in another position warns,
 *   whether or not enforcement is active (P34B-6).
 */
export interface SubstituteFacts {
  readonly assignmentId: string;
  readonly personId: string;
  readonly status: string;
  readonly startDate: Date;
  readonly endDate: Date | null;
  readonly programId: string;
  readonly positionId: string;
  readonly kind: 'REGULAR' | 'SUPPLY_POOL';
  readonly engagementKind: string;
  readonly protectedPerson: boolean;
  readonly displayName: string;
}

export interface DutyFacts {
  readonly id: string;
  readonly personId: string;
  readonly programId: string;
  readonly positionId: string;
  readonly localDate: Date;
  readonly holderEngagementKind: string;
  /**
   * Batch 4.5B-1 (PB11, Owner option B): for the safeguarding check only. `ORGANIZATION` when the
   * duty's slot admits a protected substitute (a valid published ORGANIZATION revision and an
   * ORGANIZATION working management), `PROGRAM` for any other slot (never published, a missing,
   * CANCELLED or inconsistent published revision, or an unpublished promotion or demotion),
   * `null` for a duty without a slot.
   */
  readonly slotManagement: string | null;
}

export interface SubstituteAssessment {
  readonly refusals: CoverageRefusalCode[];
  readonly warnings: CoverageWarningCode[];
  readonly findings: EligibilityFinding[];
  readonly positionDifferent: boolean;
  readonly evaluation: DutyEvaluation | null;
}

/** Facts about substitute assignments (by database clock for age protection, review F6). */
export async function substituteFacts(
  reader: Reader,
  assignmentIds: readonly string[],
): Promise<Map<string, SubstituteFacts>> {
  if (assignmentIds.length === 0) return new Map();
  const rows = await reader.$queryRaw<
    {
      id: string;
      person_id: string;
      status: string;
      start_date: Date;
      end_date: Date | null;
      program_id: string;
      position_id: string;
      kind: 'REGULAR' | 'SUPPLY_POOL';
      engagement_kind: string;
      protected: boolean;
      display_name: string;
    }[]
  >`
    SELECT a.id, a.person_id, a.status::text AS status, a.start_date, a.end_date, a.program_id,
           a.position_id, a.kind::text AS kind, e.kind::text AS engagement_kind,
           coalesce(person_age_protected(p.age_category, pd.date_of_birth, organization_today()), true)
             AS protected,
           person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name)
             AS display_name
    FROM assignments a
    JOIN engagements e ON e.id = a.engagement_id
    JOIN persons p ON p.id = a.person_id
    LEFT JOIN person_protected_details pd ON pd.person_id = p.id
    WHERE a.id = ANY(${[...new Set(assignmentIds)]}::uuid[])`;
  return new Map(
    rows.map((r) => [
      r.id,
      {
        assignmentId: r.id,
        personId: r.person_id,
        status: r.status,
        startDate: r.start_date,
        endDate: r.end_date,
        programId: r.program_id,
        positionId: r.position_id,
        kind: r.kind,
        engagementKind: r.engagement_kind,
        protectedPerson: r.protected,
        displayName: r.display_name,
      },
    ]),
  );
}

/** Facts about the covered duty. */
export async function dutyFacts(reader: Reader, occurrenceId: string): Promise<DutyFacts | null> {
  return (await dutyFactsMany(reader, [occurrenceId])).get(occurrenceId) ?? null;
}

/** Facts about many covered duties in one query (publication, S31). */
export async function dutyFactsMany(
  reader: Reader,
  occurrenceIds: readonly string[],
): Promise<Map<string, DutyFacts>> {
  if (occurrenceIds.length === 0) return new Map();
  const rows = await reader.$queryRaw<
    {
      id: string;
      person_id: string;
      program_id: string;
      position_id: string;
      local_date: Date;
      holder_engagement_kind: string;
      slot_management: string | null;
    }[]
  >`
    SELECT o.id, o.person_id, o.program_id, o.position_id, o.local_date,
           e.kind::text AS holder_engagement_kind,
           -- Batch 4.5B-1 (PB11, Owner option B): ORGANIZATION only when the slot admits a protected
           -- substitute (valid published ORGANIZATION revision, working ORGANIZATION).
           CASE WHEN o.slot_id IS NULL THEN NULL
                WHEN ${slotAdmitsProtectedSql(Prisma.raw('o.slot_id'))} THEN 'ORGANIZATION'
                ELSE 'PROGRAM' END AS slot_management
    FROM shift_occurrences o
    JOIN assignments a ON a.id = o.assignment_id
    JOIN engagements e ON e.id = a.engagement_id
    WHERE o.id = ANY(${[...new Set(occurrenceIds)]}::uuid[])`;
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        personId: r.person_id,
        programId: r.program_id,
        positionId: r.position_id,
        localDate: r.local_date,
        holderEngagementKind: r.holder_engagement_kind,
        slotManagement: r.slot_management,
      },
    ]),
  );
}

/** The structural refusals (pure; unit-tested). */
export function structuralRefusals(duty: DutyFacts, sub: SubstituteFacts): CoverageRefusalCode[] {
  const out: CoverageRefusalCode[] = [];
  const date = fromDbDate(duty.localDate);
  if (sub.status !== 'ACTIVE') out.push('ASSIGNMENT_NOT_ACTIVE');
  if (
    date < fromDbDate(sub.startDate) ||
    (sub.endDate !== null && date > fromDbDate(sub.endDate))
  ) {
    out.push('ASSIGNMENT_NOT_CURRENT');
  }
  if (sub.programId !== duty.programId) out.push('WRONG_PROGRAM');
  if (sub.personId === duty.personId) out.push('SELF_COVERAGE');
  if (sub.engagementKind === 'VOLUNTEER' && duty.holderEngagementKind !== 'VOLUNTEER') {
    out.push('VOLUNTEER_FOR_PAID');
  }
  if (duty.slotManagement === 'PROGRAM' && sub.protectedPerson) out.push('PROTECTED_PERSON_SLOT');
  return out;
}

/** The qualification tiers and position suitability (pure; unit-tested). */
export function assessmentOf(
  duty: DutyFacts,
  sub: SubstituteFacts,
  evaluation: DutyEvaluation | null,
  active: boolean,
): SubstituteAssessment {
  const refusals = structuralRefusals(duty, sub);
  const warnings = new Set<CoverageWarningCode>();
  for (const r of evaluation?.requirements ?? []) {
    if (!active || r.state === 'MET') continue;
    if (r.state === 'EXPIRING_SOON') {
      warnings.add('QUALIFICATION_EXPIRING');
    } else if (r.enforcement === 'BLOCKING') {
      if (!refusals.includes('SAFEGUARDING_REQUIREMENT_UNMET')) {
        refusals.push('SAFEGUARDING_REQUIREMENT_UNMET');
      }
    } else if (r.enforcement === 'UNCLASSIFIED') {
      if (!refusals.includes('REQUIREMENT_UNCLASSIFIED')) refusals.push('REQUIREMENT_UNCLASSIFIED');
    } else {
      warnings.add('ELIGIBILITY_ADVISORY_UNMET');
    }
  }
  const positionDifferent = sub.positionId !== duty.positionId;
  if (positionDifferent) warnings.add('POSITION_DIFFERENT');
  return {
    refusals,
    warnings: (
      ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING', 'POSITION_DIFFERENT'] as const
    ).filter((w) => warnings.has(w)),
    findings: evaluation ? findingsOf(evaluation, false) : [],
    positionDifferent,
    evaluation,
  };
}

/** Assesses several substitutes for one duty (one engine query). */
export async function assessSubstitutes(
  reader: Reader,
  duty: DutyFacts,
  subs: readonly SubstituteFacts[],
  active: boolean,
): Promise<Map<string, SubstituteAssessment>> {
  const evaluations = await evaluateSubstitutes(
    reader,
    subs.map((s) => ({
      key: s.assignmentId,
      occurrenceId: duty.id,
      substituteAssignmentId: s.assignmentId,
    })),
  );
  const byKey = new Map(evaluations.map((e) => [e.occurrenceId, e]));
  return new Map(
    subs.map((s) => [
      s.assignmentId,
      assessmentOf(duty, s, byKey.get(s.assignmentId) ?? null, active),
    ]),
  );
}

export function eligibilityView(a: SubstituteAssessment, active: boolean): CoverageEligibility {
  return {
    enforcement: active ? 'ACTIVE' : 'NOT_ACTIVE',
    refusals: [...a.refusals],
    warnings: [...a.warnings],
    findings: a.findings,
    positionDifferent: a.positionDifferent,
  };
}

/**
 * The immutable record stored at confirmation (S28): the 3.4A snapshot of the substitute's
 * requirements plus the position check and the acknowledgements given by the publisher.
 */
export interface CoverageSnapshot extends EligibilitySnapshot {
  readonly substituteAssignmentId: string;
  readonly substitutePersonId: string;
  readonly positionDifferent: boolean;
}

export function coverageSnapshot(
  a: SubstituteAssessment,
  sub: { assignmentId: string; personId: string },
  active: boolean,
  acknowledged: readonly string[],
  reason: string | null,
  evaluatedOn: string,
): CoverageSnapshot {
  const base = a.evaluation
    ? snapshotOf(a.evaluation, active, acknowledged, reason)
    : {
        enforcement: active ? ('ACTIVE' as const) : ('NOT_ACTIVE' as const),
        evaluatedOn,
        requirements: [],
        acknowledged: [],
        acknowledgementReason: null,
      };
  const codes = acknowledged.filter((c) =>
    ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING', 'POSITION_DIFFERENT'].includes(c),
  );
  return {
    ...base,
    acknowledged: codes,
    acknowledgementReason: codes.length > 0 ? reason : null,
    substituteAssignmentId: sub.assignmentId,
    substitutePersonId: sub.personId,
    positionDifferent: a.positionDifferent,
  };
}

// ---------------------------------------------------------------------------
// Conflicts (I5, I7) for a substitute at an interval, working state
// ---------------------------------------------------------------------------

export interface SubstituteConflicts {
  /** The substitute assignment itself is busy (its own duty or DRAFT/CONFIRMED coverage): I5. */
  readonly sameAssignment: boolean;
  /**
   * Overlaps with the Person's other assignments (duties and coverage), I7. `kind` and `id`
   * name the commitment for the D-5 read audit only; responses carry the times and
   * `authorized` alone.
   */
  readonly others: {
    start: Date;
    end: Date;
    authorized: boolean;
    kind: 'OCCURRENCE' | 'COVERAGE';
    id: string;
  }[];
}

/**
 * The substitute's working-state commitments overlapping `[start, end)`. `coverageId` is the
 * coverage being assessed (excluded; and named ONE_TIME authorizations apply to it, Q3); for a
 * candidate (no coverage yet) only STANDING/TEMPORARY authorizations can apply. Times only:
 * another program's commitment is reported as busy with its time range (S29).
 */
export async function substituteConflicts(
  reader: Reader,
  q: {
    personId: string;
    assignmentId: string;
    programId: string;
    localDate: Date;
    slotId: string | null;
    start: Date;
    end: Date;
    coverageId: string | null;
  },
): Promise<SubstituteConflicts> {
  const rows = await reader.$queryRaw<
    {
      kind: 'OCCURRENCE' | 'COVERAGE';
      id: string;
      assignment_id: string;
      program_id: string;
      local_date: Date;
      slot_id: string | null;
      s: Date;
      e: Date;
    }[]
  >`
    SELECT 'OCCURRENCE' AS kind, o.id, o.assignment_id, o.program_id, o.local_date, o.slot_id,
           o.start_at AS s, o.end_at AS e
    FROM shift_occurrences o
    WHERE o.person_id = ${q.personId}::uuid AND o.status <> 'CANCELLED'
      AND tstzrange(o.start_at, o.end_at, '[)') && tstzrange(${q.start}::timestamptz, ${q.end}::timestamptz, '[)')
    UNION ALL
    SELECT 'COVERAGE', c.id, c.substitute_assignment_id, c.program_id, o.local_date, o.slot_id,
           c.start_at, c.end_at
    FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
    WHERE c.substitute_person_id = ${q.personId}::uuid AND c.status IN ('DRAFT', 'CONFIRMED')
      AND c.id IS DISTINCT FROM ${q.coverageId}::uuid
      AND tstzrange(c.start_at, c.end_at, '[)') && tstzrange(${q.start}::timestamptz, ${q.end}::timestamptz, '[)')
    ORDER BY s, id`;
  let sameAssignment = false;
  const others: SubstituteConflicts['others'] = [];
  for (const r of rows) {
    if (r.assignment_id === q.assignmentId) {
      sameAssignment = true;
      continue;
    }
    // Batch 4.5B-1 (PB8): a program-scope authorization counts only when neither slot is
    // organization-managed in its working OR published management (this check precedes the
    // publication, which re-checks against the post-publication state).
    const auth = await reader.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM overlap_authorizations a
        WHERE a.status = 'ACTIVE' AND a.person_id = ${q.personId}::uuid
          AND ((a.assignment_a_id = ${q.assignmentId}::uuid AND a.assignment_b_id = ${r.assignment_id}::uuid
                AND a.program_a_id = ${q.programId}::uuid AND a.program_b_id = ${r.program_id}::uuid)
            OR (a.assignment_b_id = ${q.assignmentId}::uuid AND a.assignment_a_id = ${r.assignment_id}::uuid
                AND a.program_b_id = ${q.programId}::uuid AND a.program_a_id = ${r.program_id}::uuid))
          AND (a.approver_scope = 'ORGANIZATION' OR NOT (
                ${slotNeedsOrganizationSql(Prisma.sql`${q.slotId}::uuid`, { failClosed: true })}
                OR ${slotNeedsOrganizationSql(Prisma.sql`${r.slot_id}::uuid`, { failClosed: true })}))
          AND CASE a.kind
                WHEN 'STANDING' THEN a.valid_from IS NULL
                  OR (${q.localDate}::date >= a.valid_from AND ${r.local_date}::date >= a.valid_from)
                WHEN 'TEMPORARY' THEN ${q.localDate}::date BETWEEN a.valid_from AND a.valid_to
                  AND ${r.local_date}::date BETWEEN a.valid_from AND a.valid_to
                ELSE ${q.coverageId}::uuid IS NOT NULL
                  AND EXISTS (SELECT 1 FROM overlap_authorization_coverages cx
                              WHERE cx.authorization_id = a.id AND cx.coverage_id = ${q.coverageId}::uuid
                                AND ${q.start}::timestamptz >= cx.approved_start_at
                                AND ${q.end}::timestamptz <= cx.approved_end_at)
                  AND (CASE WHEN ${r.kind} = 'OCCURRENCE'
                       THEN EXISTS (SELECT 1 FROM overlap_authorization_occurrences ox
                              WHERE ox.authorization_id = a.id AND ox.occurrence_id = ${r.id}::uuid
                                AND ${r.s}::timestamptz >= ox.approved_start_at
                                AND ${r.e}::timestamptz <= ox.approved_end_at)
                       ELSE EXISTS (SELECT 1 FROM overlap_authorization_coverages cy
                              WHERE cy.authorization_id = a.id AND cy.coverage_id = ${r.id}::uuid
                                AND ${r.s}::timestamptz >= cy.approved_start_at
                                AND ${r.e}::timestamptz <= cy.approved_end_at) END)
              END) AS ok`;
    others.push({
      start: r.s > q.start ? r.s : q.start,
      end: r.e < q.end ? r.e : q.end,
      authorized: auth[0]?.ok === true,
      kind: r.kind,
      id: r.id,
    });
  }
  return { sameAssignment, others };
}

// ---------------------------------------------------------------------------
// Publication: the coverage being confirmed, assessed at once (S28, S35 applied to coverage)
// ---------------------------------------------------------------------------

export interface CoverageItemAssessment {
  readonly coverageId: string;
  readonly occurrenceId: string;
  readonly substituteAssignmentId: string;
  readonly substitutePersonId: string;
  readonly evaluatedOn: string;
  readonly assessment: SubstituteAssessment;
}

/**
 * Assesses coverage rows (by id) as they would be confirmed now, with one engine query. Every
 * assessment is fresh: nothing decided when the coverage was drafted is reused.
 */
export async function assessCoverageItems(
  reader: Reader,
  coverageIds: readonly string[],
  active: boolean,
): Promise<CoverageItemAssessment[]> {
  if (coverageIds.length === 0) return [];
  const rows = await reader.$queryRaw<
    {
      id: string;
      occurrence_id: string;
      substitute_assignment_id: string;
      substitute_person_id: string;
      end_date: Date;
    }[]
  >`
    SELECT c.id, c.occurrence_id, c.substitute_assignment_id, c.substitute_person_id,
           (o.local_date + o.end_day_offset) AS end_date
    FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
    WHERE c.id = ANY(${[...coverageIds]}::uuid[]) ORDER BY c.id`;
  const subs = await substituteFacts(
    reader,
    rows.map((r) => r.substitute_assignment_id),
  );
  const duties = await dutyFactsMany(
    reader,
    rows.map((r) => r.occurrence_id),
  );
  const evaluations = await evaluateSubstitutes(
    reader,
    rows.map((r) => ({
      key: r.id,
      occurrenceId: r.occurrence_id,
      substituteAssignmentId: r.substitute_assignment_id,
    })),
  );
  const byKey = new Map(evaluations.map((e) => [e.occurrenceId, e]));
  const out: CoverageItemAssessment[] = [];
  for (const r of rows) {
    const duty = duties.get(r.occurrence_id);
    const sub = subs.get(r.substitute_assignment_id);
    if (!duty || !sub) continue;
    const ev = byKey.get(r.id) ?? null;
    out.push({
      coverageId: r.id,
      occurrenceId: r.occurrence_id,
      substituteAssignmentId: r.substitute_assignment_id,
      substitutePersonId: r.substitute_person_id,
      evaluatedOn: fromDbDate(r.end_date),
      // The finding's subject is the substitute's assignment, never the coverage key.
      assessment: assessmentOf(
        duty,
        sub,
        ev ? { ...ev, occurrenceId: r.occurrence_id } : null,
        active,
      ),
    });
  }
  return out;
}
