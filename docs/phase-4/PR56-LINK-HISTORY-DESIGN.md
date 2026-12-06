# Database-maintained account-to-Person link history — technical design

**Status: design for Owner approval (OPEN-DECISIONS §0q item 3). Nothing here is implemented; no migration exists.** It replaces the short proposal in BATCH-4.6MIN-A-NOTES §7.1.

## 1. Problem

The self-action rule (D3, `apps/api/src/attendance-review/self-links.ts`) must know every Person an account **is or was** linked to. Today:

- `users.person_id` holds only the current link;
- the history is read from the append-only `audit_events` rows `workforce.account.linked` / `.unlinked`, written by `AccountLinkService` in the same transaction as the change;
- nothing in the database ties a change of `users.person_id` to an audit row. A change made outside the API (direct SQL, a restore, a future code path) leaves no record. The current code detects most such changes as an inconsistency and fails closed (`unverified`), but **a link and a later unlink both made outside the API leave no trace at all**;
- the history depends on audit retention (no purge exists or is approved, but none is excluded either).

## 2. Goals and non-goals

Goals:

- every change of `users.person_id`, by any path, is recorded in the same transaction;
- the record is append-only for the application role;
- a change made outside the approved API path is still recorded, and the account is treated as unverified (fail closed);
- D3 reads one indexed table instead of scanning audit rows.

Non-goals:

- protection against a database owner or superuser. Such a principal can disable triggers or drop tables (§6);
- inferring history from names, emails or anything other than recorded facts;
- changing any API contract, permission or existing row.

## 3. Schema (one additive migration)

```sql
CREATE TYPE user_person_link_source AS ENUM ('API', 'DIRECT', 'BACKFILL_AUDIT', 'BACKFILL_CURRENT');

CREATE TABLE user_person_links (
  id              uuid PRIMARY KEY,                    -- random (v4): no timing in identifiers
  user_id         uuid NOT NULL REFERENCES users(id)   ON DELETE RESTRICT ON UPDATE RESTRICT,
  person_id       uuid NOT NULL REFERENCES persons(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  linked_at       timestamptz,                         -- NULL only for BACKFILL_CURRENT (unknown)
  unlinked_at     timestamptz,
  link_source     user_person_link_source NOT NULL,
  unlink_source   user_person_link_source,
  link_txid       xid8,                                -- pg_current_xact_id() of the change
  unlink_txid     xid8,
  CONSTRAINT upl_unlink_pair CHECK ((unlinked_at IS NULL) = (unlink_source IS NULL)),
  CONSTRAINT upl_order CHECK (unlinked_at IS NULL OR linked_at IS NULL OR unlinked_at >= linked_at)
);
CREATE UNIQUE INDEX upl_one_open_per_user   ON user_person_links(user_id)   WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX upl_one_open_per_person ON user_person_links(person_id) WHERE unlinked_at IS NULL;
CREATE INDEX upl_user ON user_person_links(user_id);
CREATE INDEX upl_person ON user_person_links(person_id);

-- Accounts whose history before the cut-over could not be proven (§5): fail closed for ever.
CREATE TABLE user_link_history_cutover (
  user_id   uuid PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  verified  boolean NOT NULL,
  reason    text NOT NULL   -- a fixed code, never free text: 'AUDIT_CONSISTENT', 'AUDIT_INCONSISTENT', ...
);
```

The two open-row indexes mirror the existing `users_person_id_key` and the "unlink before relink" guard (`user_person_link_guard`).

## 4. Maintenance (triggers)

1. **Recording trigger.** An `AFTER INSERT OR UPDATE OF person_id ON users FOR EACH ROW` trigger, owned by the migration role and `SECURITY DEFINER` with a fixed `search_path`:
   - `NULL → P`: insert an open row (`linked_at = clock_timestamp()`, `link_txid = pg_current_xact_id()`);
   - `P → NULL`: close the open row for `(user, P)` (`unlinked_at = clock_timestamp()`). `clock_timestamp()`, not `now()`: `now()` is the transaction start, so an unlink whose transaction began before the link it waited for (on the lock) would otherwise get `unlinked_at < linked_at` and fail `upl_order` (review F7);
   - `P → P` (an `UPDATE OF person_id` that does not change the value): no-op (review F8);
   - `P → Q`: the existing guard already refuses this. If it ever happens, the trigger closes P's row and opens Q's;
   - a closing step that finds no open row raises an exception, so the `users` change rolls back. No silent gap is possible.
2. **Source marking (informational only; review F1).** `AccountLinkService` sets a transaction-local setting (`SET LOCAL iok.link_path = 'api'`) before it writes, and the trigger records `API` when it is present and `DIRECT` otherwise. **This cannot prove that the API made the change.** Any session of the runtime role can set the same custom setting, and it can also insert a matching audit row. So a direct write by that role (an operator using its credentials, an injection, a future code path) can look exactly like an API change. Inside the database, no mechanism distinguishes the API from another client of the same role without a secret, and a new server secret is excluded (§0q item 1). Consequences:
   - a `DIRECT` row is a **reliable negative signal**. It makes the account unverified (§7). A careless or unintentional direct change is caught;
   - an `API` row is **not** proof of provenance. The guarantee against a deliberate direct change by the runtime role comes only from the role separation in §6;
   - the audit-trail cross-check (§7) is kept **permanently**, not for one release. A link that is in the table but missing from the audit trail (or the reverse) makes the account unverified.
3. **Append-only guard.** A `BEFORE UPDATE` trigger on `user_person_links` allows exactly one change: setting `unlinked_at`, `unlink_source` and `unlink_txid` from NULL, and only from inside the recording trigger (checked with `pg_trigger_depth() > 1` together with a transaction-local flag that the recording function sets and clears). `BEFORE DELETE` and `BEFORE TRUNCATE` triggers always raise, the same pattern as `audit_events`.
4. **Privileges.** `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON user_person_links, user_link_history_cutover FROM PUBLIC` and from the runtime role. Only the `SECURITY DEFINER` function writes.

## 5. Historical completeness (backfill in the same migration)

Only proven facts are backfilled. Nothing is inferred.

1. For each account, the recorded `workforce.account.linked` / `.unlinked` events (`details.userId` a UUID, Person from `subject_id`) are paired in `occurred_at` order. Each pair becomes a closed row with source `BACKFILL_AUDIT`. A trailing link becomes an open row.
2. A current link (`users.person_id`) not explained by an open audit-derived row becomes an open row with source `BACKFILL_CURRENT` and `linked_at` NULL.
3. Every account with any link fact gets a `user_link_history_cutover` row:
   - `verified = true` only when the audit history is consistent by the same rule as today's `assess()`;
   - otherwise `false`, permanently. The history before the migration cannot be proven, so that account stays fail-closed (§7). Remediation: PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md.
4. Unattributable audit records (a link or unlink whose `details.userId` is not a UUID) cannot be assigned to an account. They are **not** backfilled. D3 keeps treating those Persons as unverified for everyone, as it does today.
5. The migration fails, and makes no change, if the backfill cannot satisfy the open-row indexes. That means data inconsistent with `users.person_id`. An operator then investigates; nothing is guessed.

## 6. Direct database modification

| Path                                                                                                             | Outcome                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API link/unlink                                                                                                  | Row recorded with source `API`, plus the existing audit event.                                                                                                                                                                                                                              |
| Direct `UPDATE users SET person_id` by the runtime role                                                          | Recorded with source `DIRECT`. The account is unverified from then on.                                                                                                                                                                                                                      |
| Direct write to `user_person_links` by the runtime role                                                          | Refused by the triggers. Refused by privileges **only with the role separation below**: today the runtime role owns the tables, so it can re-grant itself privileges and disable triggers, and `SECURITY DEFINER` adds nothing when the owner and the caller are the same role (review F6). |
| A restore of an older backup                                                                                     | The history goes back with the data. Out of scope; covered by the operational restore procedure.                                                                                                                                                                                            |
| Owner or superuser disabling triggers (`ALTER TABLE … DISABLE TRIGGER`), or `session_replication_role = replica` | **Not prevented.** Needs a role separation (below) and is outside application control.                                                                                                                                                                                                      |

**Role separation (infrastructure decision, not part of this design's migration):** run the API as a runtime role that does not own the tables, with migrations applied by a separate owner role. Without it, the runtime role is the owner, so it can disable triggers, and the guarantees above hold only against the application's own code paths. This needs a Railway configuration change. That is a deployment decision; it needs no paid resources but is listed for Owner approval.

## 7. D3 after the change

`selfLinks(user)` reads `user_person_links` for the user. The basis is:

- `current`: the open row's Person;
- `history`: any other row's Person;
- `unverified` for every Person when any of these holds:
  - the account's cut-over row says `verified = false`;
  - any row has source `DIRECT`;
  - the open row disagrees with `users.person_id` (the consistency check stays);
- `unverified` for a Person that has an unattributable audit record, for everyone (unchanged).

The audit-trail reading is kept as a **permanent** cross-check (see §4.2: the table alone cannot prove provenance). Any disagreement between the table and the audit trail fails closed and is logged.

## 8. Concurrency

- The recording trigger runs in the same transaction as the `users` change: the row and the link commit or roll back together.
- `AccountLinkService` already takes the access-control lock exclusively. D3 readers take it shared (review, manual entry, reject), so a reader sees a complete before or after state, never half of a change.
- The open-row unique indexes serialize two concurrent links of the same user or Person, even on a path without the lock: one waits, then fails.
- The backfill runs inside the migration transaction while holding `LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`, so no link change interleaves with it.

## 9. Compatibility

- No API, contract or permission change. No existing row changes. `AccountLinkService` gains one `SET LOCAL`.
- Test fixtures that link with raw SQL (`fixtureLink`) would record `DIRECT`. They would switch to setting `iok.link_path` the way the API does, or use the real API. The "unverifiable" tests then use an explicit `DIRECT` row.
- Performance: one insert or update per link change, which is rare. The D3 read becomes an index lookup instead of a scan of link audit rows (`audit_events_action_idx`). No measured performance path is affected.
- Prisma: the tables are added to `schema.prisma` read-only. Triggers and the function live in the SQL migration, as the existing guards do.

## 10. Rollback

- **Code rollback (preferred):** revert the D3 reader to the audit-trail path. Both sources are always read (§7), so this is a code-only change. The table keeps recording, and no data is lost.
- **Schema rollback:** Prisma has no down migrations. A forward migration would drop the triggers, the function and the tables. The recorded history must first be exported, in an audited way, because it is security evidence. That rollback needs its own Owner approval.
- The migration is a single transaction: if any backfill or guard step fails, nothing is applied.

## 11. Verification plan (when approved)

- Migration tests:
  - triggers record API and direct links and unlinks;
  - a closing step with no open row rolls back;
  - append-only refusals for UPDATE, DELETE and TRUNCATE;
  - open-row uniqueness;
  - backfill cases (consistent, inconsistent, unattributable, current-only);
  - the migration fails on contradictory data.
- D3 tests, extending today's: currently linked, formerly linked, relinked, direct, unverified at cut-over, unattributable, and concurrent link, unlink and relink races.
- Drift, redeploy and status checks. A paired performance comparison of the link and D3 paths against `main`. Independent review.

## 12. Decisions requested

1. Approve the table, triggers and backfill rules (§3–§5).
2. Approve the rule that a `DIRECT` row, or any disagreement with the audit trail, makes the account unverified (§4.2, §7). Note that `API` marking is informational, not proof (review F1).
3. Note the role separation (§6) as a separate deployment decision.
4. Approve the rollback approach (§10).
