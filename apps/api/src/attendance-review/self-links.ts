import type { Prisma } from '../generated/prisma/client.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * D3 with history (Owner decision on Batch 4.6-min A review, item 3): the Persons an account
 * is, or has ever been, linked to.
 *
 * There is no link-history table. The evidence is the append-only audit trail: the only two
 * writers of `users.person_id` (`AccountLinkService.link` and `.unlink`) record
 * `workforce.account.linked` / `.unlinked` with `details.userId` and `details.personId` in the
 * same transaction, and `audit_events` rejects UPDATE, DELETE and TRUNCATE for every role.
 *
 * Positive evidence (a recorded link) is reliable and always counts. The absence of evidence
 * is trusted only when the account's recorded history agrees with its current link:
 * the number of links minus unlinks equals the current link count (0 or 1), every unlink
 * follows a recorded link to that Person, and a current link was recorded. Otherwise the
 * history is **unverifiable** (for example, a link written outside the API) and the caller
 * is treated as possibly linked to anyone: every review action fails closed. Nothing is
 * inferred from names, emails or other data. Callers run this under the shared access lock,
 * which link changes take exclusively, so the history cannot change during the transaction.
 */
export interface SelfLinks {
  /** The Person linked now, or null. */
  readonly current: string | null;
  /** Every Person the account is or was linked to (current included). */
  readonly persons: ReadonlySet<string>;
  /** False when the recorded history does not account for the current state. */
  readonly verified: boolean;
}

export async function selfLinks(reader: Reader, userId: string): Promise<SelfLinks> {
  const current = await reader.$queryRaw<{ person_id: string | null }[]>`
    SELECT person_id FROM users WHERE id = ${userId}::uuid`;
  const events = await reader.$queryRaw<{ action: string; person_id: string | null }[]>`
    SELECT a.action, a.details->>'personId' AS person_id
    FROM audit_events a
    WHERE a.action IN ('workforce.account.linked', 'workforce.account.unlinked')
      AND a.outcome = 'SUCCESS'
      AND a.details->>'userId' = ${userId}`;
  return assess(current[0]?.person_id ?? null, events);
}

/** Pure assessment of an account's recorded link history (unit-tested). */
export function assess(
  current: string | null,
  events: readonly { action: string; person_id: string | null }[],
): SelfLinks {
  const linked = new Map<string, number>();
  const unlinked = new Map<string, number>();
  let malformed = false;
  for (const e of events) {
    if (e.person_id === null) {
      malformed = true;
      continue;
    }
    const m = e.action === 'workforce.account.linked' ? linked : unlinked;
    m.set(e.person_id, (m.get(e.person_id) ?? 0) + 1);
  }
  const persons = new Set(linked.keys());
  if (current !== null) persons.add(current);
  let open = 0;
  let consistent = !malformed;
  for (const [p, n] of linked) {
    const u = unlinked.get(p) ?? 0;
    const still = n - u;
    if (still < 0 || still > 1) consistent = false;
    if (still === 1 && p !== current) consistent = false;
    open += Math.max(still, 0);
  }
  for (const p of unlinked.keys()) if (!linked.has(p)) consistent = false;
  if (open !== (current === null ? 0 : 1)) consistent = false;
  return { current, persons, verified: consistent };
}

/** Whether a review action on this Person counts as self-review (fails closed). */
export function isSelf(s: SelfLinks, personId: string): boolean {
  return !s.verified || s.persons.has(personId);
}

/** Why it counts (minimal audit metadata; no Person ids beyond the subject). */
export function selfBasis(s: SelfLinks, personId: string): 'current' | 'history' | 'unverified' {
  if (s.current === personId) return 'current';
  if (s.persons.has(personId)) return 'history';
  return 'unverified';
}

/** Detail text for a refusal on unverifiable history (the code stays SELF_ENTRY / SELF_APPROVAL). */
export const LINK_HISTORY_UNVERIFIED =
  'Your account link history cannot be verified, so you cannot review attendance. An administrator must check the account link.';
