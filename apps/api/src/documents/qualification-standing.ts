import { ELIGIBILITY_EXPIRING_DAYS, type EligibilityState } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';

/*
 * The Phase 2 derived standing of a Person's qualifications of one type, as a dependency-free
 * module. Batch 3.4A's scheduling eligibility (`scheduling/eligibility.ts`) reuses it; importing
 * it from `qualifications.service.ts` created a runtime import cycle
 * (people.service → … → scheduling.service → eligibility → qualifications.service →
 * documents.service → people.service) that left Nest providers undefined. Moved unchanged.
 */

const RANK: Record<Exclude<EligibilityState, 'MISSING'>, number> = {
  MET: 0,
  EXPIRING_SOON: 1,
  UNVERIFIED: 2,
  EXPIRED: 3,
};

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The best standing among a Person's active qualifications of one type. */
export function bestQualification(
  candidates: readonly {
    id: string;
    expires_on: Date | null;
    decision: 'VERIFIED' | 'REJECTED' | 'REVOKED' | null;
    verification_id: string | null;
  }[],
  today: string,
): {
  id: string;
  state: Exclude<EligibilityState, 'MISSING'>;
  expiresOn: string | null;
  verificationId: string | null;
} | null {
  let best: ReturnType<typeof bestQualification> = null;
  for (const q of candidates) {
    const expiresOn = q.expires_on ? fromDbDate(q.expires_on) : null;
    const verified = q.decision === 'VERIFIED';
    const state: Exclude<EligibilityState, 'MISSING'> =
      expiresOn !== null && expiresOn < today
        ? 'EXPIRED'
        : !verified
          ? 'UNVERIFIED'
          : expiresOn !== null && expiresOn <= addDays(today, ELIGIBILITY_EXPIRING_DAYS)
            ? 'EXPIRING_SOON'
            : 'MET';
    if (best === null || RANK[state] < RANK[best.state]) {
      best = { id: q.id, state, expiresOn, verificationId: verified ? q.verification_id : null };
    }
  }
  return best;
}
