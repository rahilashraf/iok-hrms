import type { KioskAction } from '@iok/contracts';
import { localDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  loadPolicyFacts,
  type PolicyAssignmentRow,
  resolveFromFacts,
} from '../attendance/policy-resolution.js';

type Tx = Prisma.TransactionClient;

export interface KioskEligibility {
  /** At least one current ACTIVE assignment whose policy, at this instant, allows KIOSK capture. */
  readonly eligible: boolean;
  /** The kiosk action categories those policies allow (before the device's own actions). */
  readonly policyActions: readonly KioskAction[];
  /**
   * Batch 4.3A: the policy revisions that allow kiosk capture, recorded on captured evidence for
   * reproducibility (sorted, distinct).
   */
  readonly revisionIds: readonly string[];
  /**
   * Batch 4.4 (4.4-Q6): the subset that are PRESENCE policies allowing the PRESENCE kiosk action,
   * recorded on unscheduled presence evidence (no single revision applies).
   */
  readonly presenceRevisionIds: readonly string[];
}

/** The organization row (`id`, `timezone`); both null when there is none. */
export interface KnownOrganization {
  readonly id: string | null;
  readonly tz: string | null;
}

const NO_ORGANIZATION: KnownOrganization = Object.freeze({ id: null, tz: null });

const NOT_ELIGIBLE: KioskEligibility = Object.freeze({
  eligible: false,
  policyActions: [],
  revisionIds: [],
  presenceRevisionIds: [],
});

/**
 * Attendance eligibility for kiosk identification (KIOSK-SECURITY §4.6; P4-O1 option a; Batch 4.2).
 *
 * Generic and policy-driven: no program, position, job or role name is consulted. A Person is
 * eligible while they are ACTIVE and hold at least one ACTIVE assignment in effect today (in the
 * organization's time zone) under an ACTIVE engagement, whose attendance policy — resolved with
 * the assignment's authoritative context AT `now` (Batch 4.1A instant context; the public
 * date-based resolution is unchanged) — lists KIOSK among its recording methods. A NONE policy
 * never allows kiosk capture. An assignment whose policy cannot be established (unresolved,
 * conflicting, unreliable history) contributes nothing: eligibility fails closed, and the caller
 * reveals nothing about why.
 *
 * Safeguarding enforcement stays inactive in Phase 4 (KIOSK-SECURITY §4.7): restrictions are
 * expressed through device permitted actions and policy recording methods, both applied here or
 * by the caller.
 */
export async function kioskEligibility(
  tx: Tx,
  personId: string,
  now: Date,
  /**
   * The organization row (`id`, `timezone`) when the caller already read it in the same
   * transaction (capture: before the Person lock, for a shorter lock hold). Omitted: read here.
   */
  knownOrganization?: KnownOrganization,
): Promise<KioskEligibility> {
  const org =
    knownOrganization ??
    (
      await tx.$queryRaw<{ id: string; tz: string }[]>`
        SELECT id, timezone AS tz FROM organizations LIMIT 1`
    )[0] ??
    NO_ORGANIZATION;
  const tz = org.tz ?? 'America/Toronto';
  const today = localDate(now, tz);
  // The assignment columns `loadPolicyFacts` needs are read here, in the same statement, so it
  // does not read the same rows again (one statement fewer under the capture's Person lock).
  const rows = await tx.$queryRaw<PolicyAssignmentRow[]>`
    SELECT a.id, a.person_id, a.position_id, a.program_id, a.start_date, a.end_date,
           a.status::text AS status
    FROM persons p
    JOIN assignments a ON a.person_id = p.id
    JOIN engagements e ON e.id = a.engagement_id
    WHERE p.id = ${personId}::uuid AND p.status = 'ACTIVE'
      AND a.status = 'ACTIVE' AND a.start_date <= ${today}::date
      AND (a.end_date IS NULL OR a.end_date >= ${today}::date)
      AND e.status = 'ACTIVE' AND e.start_date <= ${today}::date
      AND (e.end_date IS NULL OR e.end_date >= ${today}::date)
    ORDER BY a.id`;
  if (rows.length === 0) return NOT_ELIGIBLE;
  const facts = await loadPolicyFacts(tx, {
    assignmentIds: rows.map((r) => r.id),
    from: today,
    to: today,
    organization: org,
    assignmentRows: rows,
  });
  const actions = new Set<KioskAction>();
  const revisions = new Set<string>();
  const presence = new Set<string>();
  let eligible = false;
  for (const { id } of rows) {
    const outcome = resolveFromFacts(facts, id, today, now);
    if (!outcome.ok) continue;
    const { mode, rules } = outcome.resolution;
    if (mode === 'NONE' || !rules.recordingMethods.includes('KIOSK')) continue;
    eligible = true;
    revisions.add(outcome.resolution.revisionId);
    for (const a of rules.kioskActions) actions.add(a);
    if (mode === 'PRESENCE' && rules.presence && rules.kioskActions.includes('PRESENCE')) {
      presence.add(outcome.resolution.revisionId);
    }
  }
  if (!eligible) return NOT_ELIGIBLE;
  return {
    eligible: true,
    policyActions: [...actions].sort(),
    revisionIds: [...revisions].sort(),
    presenceRevisionIds: [...presence].sort(),
  };
}

/**
 * The kiosk identity confirmation (P4-D10): the preferred (else first given) name and the last
 * name's initial; for an age-protected Person, the first name only. Nothing else.
 */
export function kioskDisplayName(p: {
  legalGivenNames: string;
  legalFamilyName: string | null;
  preferredName: string | null;
  ageProtected: boolean;
}): string {
  const first =
    p.preferredName?.trim() || p.legalGivenNames.trim().split(/\s+/)[0] || p.legalGivenNames.trim();
  if (p.ageProtected) return first;
  const initial = p.legalFamilyName?.trim().charAt(0).toLocaleUpperCase('en-CA');
  return initial ? `${first} ${initial}.` : first;
}
