import { AccessRefusal } from '../access/access-mutation.js';
import { historicalProgramCoveredSql } from '../attendance/assignment-context.js';
import {
  loadPolicyFacts,
  organizationRevisionFromFacts,
  resolveFromFacts,
} from '../attendance/policy-resolution.js';
import { AppException } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { assignmentCoveredSql, type Coverage } from '../workforce/scope-coverage.js';

type Tx = Prisma.TransactionClient;

/**
 * Authorization and eligibility rules shared by manual entry (Batch 4.3B) and by corrections,
 * voids and correction-request acceptance (Batch 4.6-min B, BATCH-4.6MIN-B-DESIGN §5.1): one
 * definition, so every route applies exactly the same coverage, eligibility and rules lookup.
 */

export const NOT_FOUND = 'Person not found.';

export async function timeZone(tx: Tx): Promise<string> {
  const org = await tx.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return org[0]?.tz ?? 'America/Toronto';
}

/**
 * `attendance.manage` over every assignment of the Person in effect on each date, or
 * ORGANIZATION scope (4.3-Q6). PROGRAM scope counts through the program recorded on that date
 * (exactly one reliable program; Batch 4.1A S4, conservative); ASSIGNED_PEOPLE through
 * supervision on that date. No assignment in effect: ORGANIZATION only. Nothing covered: 404
 * (nothing is revealed); partly covered: 403.
 */
export async function authorizeDates(
  tx: Tx,
  manage: Coverage,
  personId: string,
  tz: string,
  dates: readonly string[],
  refusal: {
    readonly required: 'attendance.manage' | 'attendance.read';
    readonly where: string;
    readonly detail: string;
  } = {
    required: 'attendance.manage',
    where: 'attendance_event_all_assignments',
    detail:
      'This entry affects assignments outside your authority. It needs attendance authority over every affected assignment, or organization-wide.',
  },
  /** Only the `404` reach check (some assignment covered on some date); no `403`. */
  options: { readonly reachOnly?: boolean } = {},
): Promise<void> {
  if (manage.org) return;
  let total = 0;
  let covered = 0;
  // A date with no assignment in effect needs ORGANIZATION scope (4.3-Q6).
  let unassignedDate = false;
  for (const d of new Set(dates)) {
    const rows = await tx.$queryRaw<{ covered: boolean }[]>`
      SELECT (${assignmentCoveredSql({ ...manage, programs: [] }, 'a', d)}
              OR ${historicalProgramCoveredSql(manage.programs, 'a', tz, d)}) AS covered
      FROM assignments a JOIN engagements e ON e.id = a.engagement_id
      WHERE a.person_id = ${personId}::uuid AND a.status = 'ACTIVE' AND e.status = 'ACTIVE'
        AND a.start_date <= ${d}::date AND (a.end_date IS NULL OR a.end_date >= ${d}::date)
        AND e.start_date <= ${d}::date AND (e.end_date IS NULL OR e.end_date >= ${d}::date)`;
    if (rows.length === 0) unassignedDate = true;
    total += rows.length;
    covered += rows.filter((r) => r.covered).length;
  }
  if (covered === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
  if (options.reachOnly) return;
  if (covered < total || unassignedDate) {
    throw new AccessRefusal('FORBIDDEN', refusal.detail, {
      action: 'access.denied',
      details: { required: [refusal.required], where: refusal.where },
      subject: { type: 'workforce.person', id: personId },
    });
  }
}

/**
 * The Person may have manual TIMED evidence at that instant: at least one assignment in effect
 * on its date whose policy (resolved with the assignment's context at the instant) is TIMED and
 * lists MANUAL among its recording methods. Returns those policy revisions.
 */
export async function manualEligibility(
  tx: Tx,
  personId: string,
  date: string,
  at: Date,
): Promise<string[]> {
  const revisions = await resolvedRevisions(tx, personId, date, at, 'MANUAL');
  if (revisions.length === 0) {
    throw new AppException('ACTION_NOT_PERMITTED', {
      detail:
        'No assignment of this Person allowed manually recorded timed attendance at that time.',
    });
  }
  return revisions;
}

/**
 * The policy revisions a session captured by `method` would record at that instant, resolved
 * as its capture resolves them: MANUAL keeps TIMED revisions listing MANUAL (manual entry);
 * KIOSK keeps every non-NONE revision listing KIOSK (kiosk eligibility, KIOSK-SECURITY §4).
 * Never throws; the caller decides what an empty set means.
 */
export async function resolvedRevisions(
  tx: Tx,
  personId: string,
  date: string,
  at: Date,
  method: 'MANUAL' | 'KIOSK',
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM assignments a JOIN engagements e ON e.id = a.engagement_id
    WHERE a.person_id = ${personId}::uuid AND a.status = 'ACTIVE' AND e.status = 'ACTIVE'
      AND a.start_date <= ${date}::date AND (a.end_date IS NULL OR a.end_date >= ${date}::date)
      AND e.start_date <= ${date}::date AND (e.end_date IS NULL OR e.end_date >= ${date}::date)
    ORDER BY a.id`;
  const revisions = new Set<string>();
  if (rows.length > 0) {
    const facts = await loadPolicyFacts(tx, {
      assignmentIds: rows.map((r) => r.id),
      from: date,
      to: date,
    });
    for (const { id } of rows) {
      const outcome = resolveFromFacts(facts, id, date, at);
      if (!outcome.ok) continue;
      const { mode, rules } = outcome.resolution;
      const keep =
        method === 'MANUAL'
          ? mode === 'TIMED' && rules.recordingMethods.includes('MANUAL')
          : mode !== 'NONE' && rules.recordingMethods.includes('KIOSK');
      if (keep) revisions.add(outcome.resolution.revisionId);
    }
  }
  return [...revisions].sort();
}

/** P4-D29 / 4.3-Q3: ORGANIZATION session rules on the start date; fail closed. */
export async function sessionRules(
  tx: Tx,
  date: string,
): Promise<{ revisionId: string; maxSessionMinutes: number; longSessionMinutes: number | null }> {
  const facts = await loadPolicyFacts(tx, { assignmentIds: [], from: date, to: date });
  const outcome = organizationRevisionFromFacts(facts, date);
  const session = outcome.ok ? outcome.revision?.rules.session : undefined;
  if (!outcome.ok || !outcome.revision || !session) {
    throw new AppException('SESSION_RULES_UNAVAILABLE', {
      detail: 'The organization attendance policy for that date has no session rules.',
    });
  }
  return {
    revisionId: outcome.revision.id,
    maxSessionMinutes: session.maxSessionMinutes,
    longSessionMinutes: session.longSessionMinutes,
  };
}
