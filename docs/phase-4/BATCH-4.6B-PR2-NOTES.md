# Phase 4, Batch 4.6B PR-2 — Policy recalculation

**Status:** implemented on `feature/phase-4-batch-4.6b-recalculation` (Draft PR). Awaiting review and separate Owner merge approval. **No deployment is authorized.** Phase 4.6C (allocation decisions, AT85), Phase 4.8 and any frontend are **not** started.

**Authority:** OPEN-DECISIONS §0z (D-1) and the Owner's PR-2 authorization (§0ab). **Contract:** API-CONTRACTS §10.1. **Procedure:** ATTENDANCE-POLICY-ENGINE §6. **Deployment:** DEPLOYMENT §4, "Policy recalculation".

## 1. Scope

**In PR-2 (API only):**

1. **Migration** `20261215120000_attendance_recalculations` (forward-only, one transaction, additive): `attendance_recalculations` (one immutable record per committed recalculation) and `attendance_recalculation_days` (the Person-days it requested); five pinned functions; immutability, insert and day guards; a deferred day-count check; and a deferred evidence check on `attendance_policy_revisions`. Function inventory 140 → 145.
2. **Routes:** `POST /attendance/recalculations/preview`, `POST /attendance/recalculations`, `GET /attendance/recalculations`, `GET /attendance/recalculations/:id`.
3. **Service:** `apps/api/src/attendance/attendance-recalculation.service.ts`. The policy producer in `schedule-evidence.ts` is split into `policyRederivationCandidates`, `takePolicyFence` and `requestPolicyRederivationDays`; the existing behavior is unchanged.
4. **Contracts:** `packages/contracts/src/attendance-recalculations.ts`. Six error codes: `RECALCULATION_NOT_ELIGIBLE`, `RECALCULATION_OUT_OF_RANGE`, `RECALCULATION_LIMIT_EXCEEDED`, `RECALCULATION_SESSION_RULES_CHANGED`, `RECALCULATION_PREVIEW_STALE`, `RECALCULATION_BUSY`.

**Not in PR-2:** retroactive bindings (bindings stay prospective, D-1); changing session rules or the attendance mode; allocation decisions (4.6C); any frontend (4.8).

## 2. Rules (D-1)

| Rule                                                                                                                                                 | Where enforced                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Only the next revision of an ACTIVE policy with no later revision, starting after the latest revision's start                                        | API (`RECALCULATION_NOT_ELIGIBLE`); DB: the record's revision is the policy's latest (`effective_to IS NULL`), revision ≥ 2, created in the same transaction             |
| Effective date ≤ organization today and ≥ today − 62                                                                                                 | API (`RECALCULATION_OUT_OF_RANGE`); DB: `effective_from` between `committed_on − 62` and `committed_on` (the database has no trusted clock: `committed_on` is the API's) |
| At most 500 affected Person-days (provisional)                                                                                                       | API (`RECALCULATION_LIMIT_EXCEEDED`, the count in `detail`); DB: `affected_person_days ≤ 500` and the listed days must match it                                          |
| Session rules unchanged                                                                                                                              | API (`RECALCULATION_SESSION_RULES_CHANGED`, canonical comparison); DB: `rules->'session'` equal to the predecessor's                                                     |
| Attendance mode unchanged (review I1; Owner decision, OPEN-DECISIONS §0ac)                                                                           | API (`RECALCULATION_NOT_ELIGIBLE`); DB guard                                                                                                                             |
| Evidence never changed                                                                                                                               | No write to events or sessions anywhere in the path (tested: every event and session row is byte-identical before and after)                                             |
| Bindings prospective only                                                                                                                            | No binding route changed; the binding rules are unchanged                                                                                                                |
| A revision reaching recorded attendance needs a recalculation                                                                                        | DB: deferred `attendance_policy_revisions_evidence_check` (the prospective route maps it to `400 RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`)                             |
| Records immutable                                                                                                                                    | DB: UPDATE, DELETE and TRUNCATE refused on both tables                                                                                                                   |
| Authority (ORGANIZATION `attendance.policies.manage`, MFA), the token, the 62-day bound against the real date, the completeness of the requested set | **API-only** (B13-5 residual)                                                                                                                                            |

## 3. Preview

1. A short transaction under the access lock checks the session, MFA, ORGANIZATION authority and eligibility (review M1: the long dry run does not hold the access lock).
2. A second transaction (REPEATABLE READ, one snapshot; `lock_timeout` 5 s) takes the recalculation lock (`pg_try_advisory_xact_lock(7431, 1)`, else `RECALCULATION_BUSY`), locks the policy row (`FOR UPDATE`; the policy service's order, review M2), re-checks eligibility, computes the candidates (the policy producer's own query) and the fingerprint, and runs the dry run:
   - inside a SAVEPOINT it closes the latest revision and inserts the proposed one exactly as the commit will;
   - for each candidate it runs the consumer's `loadWindow` and `deriveWindow` and compares the centre date with what is stored: owner day and assignment-day hash and state; APPROVED or REJECTED decisions whose day would no longer be FULL with the decided hash; exceptions the derivation would raise or supersede;
   - `ROLLBACK TO SAVEPOINT`: deferred-trigger events and every row from the dry run are discarded.
3. One audit row (`attendance.recalculation.previewed`, counts only). The response carries counts, `today`, `expiresAt` and the token.

**Counts are estimates** (review L4): they do not count invalidation caused by a newly raised blocking exception, a derivation-version change, presence-prompt supersession, or segment exceptions on dates the consumer skips. The consumer's run decides.

**Token:** `rc1.<expiresAt>.<HMAC-SHA256>`, key = HKDF-SHA256 of the first MFA encryption key with its own label (`iok-hrms recalculation preview token v1`). The MAC covers the actor, the whole proposal, the organization date, the expiry, the counts shown and the fingerprint; comparison is constant-time. TTL 15 minutes.

**Fingerprint** (SHA-256): the policy's status and version; every policy revision and binding in the organization (id and row version); the organization time zone and date; the policy's live bindings; the candidate set; and, per candidate, the stored day, assignment-days, decisions, pending requests and exceptions, plus events, sessions and day rows of the window it is derived with (c−1..c+1, by row version).

## 4. Commit

In **one transaction** (`AccessMutations`, shared access lock, 60 s limit): idempotency (`Idempotency-Key` required; scope `POST /attendance/recalculations`) → recalculation lock → policy row `FOR UPDATE` and eligibility (version check) → **exclusive policy fence** → candidates and the limit → fingerprint and token (any difference: `409 RECALCULATION_PREVIEW_STALE`, audited `attendance.recalculation.preview_stale`, nothing written) → close the latest revision and insert the new one → `requestPolicyRederivationDays` (the existing producer: Persons `FOR KEY SHARE` ascending, then upserts) — its set must equal the fingerprinted set, else stale → the record and its Person-days → policy version + 1 → audit `attendance.policy.revised` (`retroactive: true`, `recalculationId`) and `attendance.recalculation.committed`.

**Why it is safe against concurrent event writes:** the consumer takes the policy fence **shared** before the Person lock (physical-recompute.job.ts), and the commit takes it **exclusive** before it reads the candidates. A consumer that started earlier has finished; one that starts later waits for the commit and then sees the new revision. Event writes always leave a pending request, so a day written during the commit is re-derived afterwards. A write that adds a new candidate Person-day during the commit (first evidence on a new day, or a correction whose recompute dates include one) makes the producer's set differ from the fingerprinted set: the whole commit is refused as stale.

**Approvals:** the derivation hash includes revision ids, so every assignment-day the new revision governs gets a new hash when re-derived; the existing AI16 trigger returns its APPROVED or REJECTED decision to PENDING (`INVALIDATED`, `DERIVATION_CHANGED`). Until the consumer runs, the day has a pending request: the approvals list reports `recomputePending: true, settled: false`, and a repeated decision returns `ATTENDANCE_RECOMPUTE_PENDING` (§0aa decision 5).

**Duplicates:** a replay with the same key returns the stored record (`Idempotency-Replayed: true`); the same preview under another key is `409 CONFLICT` (the policy version moved on). No duplicate revision is possible: the version check, the policy row lock and the revision chain guards.

## 5. Tests

`apps/api/test/attendance-recalculations.int-spec.ts` (21 tests; real API, real publication, real consumer, scratch database, synthetic data):

- **Preview and commit:** exact counts against the observed result (7 Person-days requested, 6 changed, 1 approved and 1 rejected decision invalidated, 1 exception raised); nothing written by the preview; atomic commit (revision, requests, record, days, version, audit); not settled before the drain; evidence byte-identical; decisions PENDING after the drain; the day before the effective date requested but unchanged; idempotent replay; a second commit of the same preview refused; no Person id in any response or audit detail.
- **Historical program scope and protected Persons:** a Person-day of an assignment transferred to another program is still requested and re-derived; a protected Person is requested and counted, never named.
- **Refusals:** after today, more than 62 days back, not after the latest revision, session rules changed, mode changed, stale version, archived and unknown policy, the prospective route for today, missing `Idempotency-Key`, more than 500 Person-days (with the count), a held recalculation lock (`BUSY`), a held policy row (retryable `CONFLICT`, review M2).
- **Stale previews (nothing written):** new evidence; a decision recorded after the preview; a new binding; tampered counts; tampered and malformed tokens; another actor's commit; a changed reason or rules; an expired token; then a fresh preview commits.
- **Concurrency, both orders:** an event committed before the commit reads → stale; an event on an affected day committed while the commit holds its locks → included, and the consumer waits for the fence and derives it with the new revision; first evidence on a new day during the commit → stale, nothing written.
- **Direct SQL:** a retroactive revision without a recalculation; a record for a revision of another transaction; changed session rules; changed mode; a day count mismatch; a listed day without a pending request; UPDATE, DELETE, TRUNCATE and late day inserts.
- **Authorization:** ORGANIZATION policy managers only for writes (`attendance.read`, PROGRAM-scoped grants and outsiders refused); reads need ORGANIZATION `attendance.read` or `attendance.policies.manage`; an unverified MFA-required session is refused.

Inventories updated: route protection, the Phase 2 table allowlist, the Batch 4.1 trigger list, the function inventory (145), and the policies spec (the recalculation routes now exist). Contract unit tests: `packages/contracts/src/attendance-recalculations.spec.ts`.

## 6. Performance diagnostic (development machine, 4 vCPU, local PostgreSQL 17; not reference hardware)

A temporary, uncommitted diagnostic: 25 Persons × 20 days (one published 09:00–12:00 duty and one closed session per day), one PROGRAM-bound TIMED policy, a recalculation effective on the first day: **500 affected Person-days** (the cap).

| Step                                               | Result                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Preview (three runs)                               | 6.7 s, 7.0 s, 7.3 s (≈ 14 ms per Person-day; counts 500 / 500 / 500)           |
| Commit                                             | 0.1 s                                                                          |
| Drain of the 500 requests by the existing consumer | 8.2 s (≈ 61 Person-days/s; the existing derivation gate is ≥ 50 Person-days/s) |
| Without duties (owner-day work only)               | preview 4.7–5.4 s, drain 7.7 s                                                 |

**Assessment:** the commit is cheap at the cap; the preview is the expensive step and is bounded by the 120 s transaction limit with a wide margin. The preview no longer holds the access lock (M1), holds the policy row for its duration (a concurrent change to the same policy waits up to 5 s, then gets a retryable `409`), and only one preview or commit runs at a time. **The 500 limit stays provisional:** these numbers are not reference-hardware evidence and do not close any performance gate.

## 7. Independent security review

An independent review of the actual changes found no Critical or High issues.

| ID  | Severity | Finding                                                                                                                                      | Disposition                                                                                                                                   |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | The preview held the access-control lock for up to 120 s, delaying access mutations (role revocation, deactivation)                          | **Fixed:** authority and MFA are checked in a short transaction; the dry run runs without the access lock                                     |
| M2  | Medium   | Lock-order deadlock between a preview (revision row, then policy row via trigger) and a prospective revision (policy row, then revision row) | **Fixed:** the preview locks the policy row first; `lock_timeout` 5 s; `55P03`, `40001` and `P2034` map to a retryable `409 CONFLICT`. Tested |
| L1  | Low      | The database did not tie listed days to recompute requests                                                                                   | **Fixed:** a listed day needs a pending request; completeness documented as API-only. Tested                                                  |
| L2  | Low      | The fingerprint's global part used aggregates; window neighbours were not fingerprinted                                                      | **Fixed:** row versions of every revision and binding; events, sessions and day rows of c−1..c+1                                              |
| L3  | Low      | Fingerprint and dry run read different snapshots                                                                                             | **Fixed:** REPEATABLE READ preview transaction                                                                                                |
| L4  | Low      | Dry-run counts differ from the consumer in edge cases                                                                                        | **Documented:** the counts are estimates (contract and §3)                                                                                    |
| L5  | Low      | A running preview makes a commit answer `RECALCULATION_BUSY`                                                                                 | **Accepted:** retryable; one recalculation at a time is intended; P38C-L2 (preview rate limiting) stays a production gate                     |
| L6  | Low      | The evidence check is organization-wide: an event dated in the future (clock skew) blocks a prospective revision effective on or before it   | **Accepted, fail-safe:** mapped to `RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`; documented                                                    |
| I1  | Info     | A recalculation could change the attendance mode                                                                                             | **Fail-closed; decided by the Owner** (OPEN-DECISIONS §0ac): a recalculation cannot change the mode; refused in the API and the database      |
| I2  | Info     | Token key separation and binding                                                                                                             | No change needed                                                                                                                              |

## 8. Residual risks and open items

- **R1 (B13-5):** a direct SQL writer with table privileges can still create a recalculation record with an incomplete day set, or bypass the token and the real-date bound. Closed only by the production database-role separation (TF3, D-10).
- **R2:** stale detection is deliberately broad; on a busy organization a preview may need repeating (any consumer run on an affected Person-day changes the fingerprint).
- **R3:** every retroactive revision invalidates every APPROVED or REJECTED decision on the days it governs, even where the rule change has no numeric effect (the hash includes revision ids). The preview shows how many.
- **R4:** the 500 Person-day limit is provisional (§6).
- **Unchanged:** TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open; 4.6C is a mandatory outstanding dependency for Phase 4 acceptance.
