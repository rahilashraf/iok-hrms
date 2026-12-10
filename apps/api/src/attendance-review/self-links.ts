import type { Prisma } from '../generated/prisma/client.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * D3 with history (Owner decision on Batch 4.6-min A review, item 3): the Persons an account
 * is, or has ever been, linked to.
 *
 * The first evidence is the append-only audit trail: the only two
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
 *
 * Batch 4.6-min B (F2, R-3): the database also keeps `user_person_link_history`, written by a
 * trigger on every change of `users.person_id` (including one made outside the API) and backfilled
 * from the audit trail. Its rows are positive evidence too, read with the same fail-closed rule as
 * `attendance_account_ever_linked`, so the API refuses (audited `403`) exactly what the database
 * guards would, and guards the actions the database does not (reopening an exception).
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
  // The Person comes from `subject_id` (validated, never redacted), not from the JSON details.
  const events = await reader.$queryRaw<{ action: string; person_id: string | null }[]>`
    SELECT a.action,
           CASE WHEN a.subject_type = 'person' AND a.subject_id ~* ${UUID_RE}
                THEN lower(a.subject_id) END AS person_id
    FROM audit_events a
    WHERE a.action IN ('workforce.account.linked', 'workforce.account.unlinked')
      AND a.outcome = 'SUCCESS'
      AND a.details->>'userId' = ${userId}`;
  const recorded = assess(current[0]?.person_id ?? null, events);
  // The database link history: a recorded Person counts as a historical link; a row naming this
  // account but no readable Person (AUDIT_UNATTRIBUTABLE) could be any Person, so fail closed.
  const history = await reader.$queryRaw<{ person_id: string | null }[]>`
    SELECT DISTINCT person_id::text AS person_id
    FROM user_person_link_history
    WHERE user_id = ${userId}::uuid`;
  return withHistory(recorded, history);
}

/** Adds the database link history to an assessment (unit-tested). */
export function withHistory(
  s: SelfLinks,
  history: readonly { person_id: string | null }[],
): SelfLinks {
  const persons = new Set(s.persons);
  let verified = s.verified;
  for (const h of history) {
    if (h.person_id === null) verified = false;
    else persons.add(h.person_id.toLowerCase());
  }
  return { current: s.current, persons, verified };
}

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/**
 * Persons (of `personIds`) with a recorded link or unlink whose account cannot be read: a
 * record whose `details.userId` is not a UUID (for example one stored masked by redaction
 * before review F1 was fixed), or a database link-history row with no account
 * (AUDIT_UNATTRIBUTABLE). Such a record could be the caller's own, so review actions on
 * those Persons fail closed for everyone (`unverified`). Nothing is guessed.
 */
export async function unattributedPersons(
  reader: Reader,
  personIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (personIds.length === 0) return new Set();
  const rows = await reader.$queryRaw<{ person_id: string }[]>`
    SELECT DISTINCT lower(a.subject_id) AS person_id
    FROM audit_events a
    WHERE a.subject_type = 'person'
      AND lower(a.subject_id) = ANY(${personIds.map((p) => p.toLowerCase())}::text[])
      AND a.action IN ('workforce.account.linked', 'workforce.account.unlinked')
      AND a.outcome = 'SUCCESS'
      AND (a.details->>'userId' IS NULL OR NOT (a.details->>'userId' ~* ${UUID_RE}))
    UNION
    SELECT h.person_id::text
    FROM user_person_link_history h
    WHERE h.user_id IS NULL
      AND h.person_id = ANY(${personIds.map((p) => p.toLowerCase())}::uuid[])`;
  return new Set(rows.map((r) => r.person_id));
}

/** Pure assessment of an account's recorded link history (unit-tested). */
export function assess(
  currentLink: string | null,
  events: readonly { action: string; person_id: string | null }[],
): SelfLinks {
  const current = currentLink === null ? null : currentLink.toLowerCase();
  const linked = new Map<string, number>();
  const unlinked = new Map<string, number>();
  let malformed = false;
  for (const e of events) {
    if (e.person_id === null) {
      malformed = true;
      continue;
    }
    const m = e.action === 'workforce.account.linked' ? linked : unlinked;
    const id = e.person_id.toLowerCase();
    m.set(id, (m.get(id) ?? 0) + 1);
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

export type SelfBasis = 'current' | 'history' | 'unverified';

/** Whether a review action on this Person counts as self-review (see {@link selfBasis}). */
export function isSelf(
  s: SelfLinks,
  personId: string,
  unattributed: ReadonlySet<string> = new Set(),
): boolean {
  return selfBasis(s, personId, unattributed) !== null;
}

/**
 * Whether a review action on this Person counts as self-review, and why (fails closed):
 * `current` (linked now), `history` (a recorded earlier link), `unverified` (the caller's
 * history does not account for its current link, or the Person has an unattributable link
 * record). `null` when it is not self-review.
 */
export function selfBasis(
  s: SelfLinks,
  personId: string,
  unattributed: ReadonlySet<string> = new Set(),
): SelfBasis | null {
  const p = personId.toLowerCase();
  if (s.current === p) return 'current';
  if (s.persons.has(p)) return 'history';
  if (!s.verified || unattributed.has(p)) return 'unverified';
  return null;
}

/** Detail text for a refusal on unverifiable history (the code stays SELF_ENTRY / SELF_APPROVAL). */
export const LINK_HISTORY_UNVERIFIED =
  'Your account link history cannot be verified, so you cannot review attendance. An administrator must check the account link.';
