# Phase 4, Batch 4.5B-1 — Independent Security and Correctness Review

**Scope:** `main` `b0f2a89`..the 4.5B-1 branch. The review was read-only and independent of the implementation. It covered:

- lock order and deadlocks;
- missed or duplicate recompute requests;
- the material fingerprint;
- the W2 token;
- the P1 policy producer;
- Q5 instants;
- privacy of the warning and the counts;
- regressions to 4.4 and 4.5A;
- query cost.

The decisions are in OPEN-DECISIONS §0j and the design in BATCH-4.5B1-NOTES.

**Process:**

1. First review: no Critical or High findings; 3 Medium, 5 Low, Info notes.
2. Fixes in commit `937d622`.
3. Focused re-review of the fixes (§2).

## 1. Findings and resolutions

| Id  | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                  | Resolution                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | The policy producer could miss a Person-day that an in-flight consumer was deriving: a presence-only day, whose day row was not committed and which had no session. The consumer then acknowledged it under the old policy, and the D+1/D+2 projections stayed stale.                                                                                                                                    | **Fixed.** The candidate set includes pending requests dated on or after `effective_from − 2`. The upsert waits for the consumer's row lock, then inserts a NEW pending request. **Test:** C4 commits a binding between the consumer's input read and its acknowledgement on a presence-only day, and asserts the `POLICY_CHANGED` request; it fails with the fix removed. **Mutant:** B22. |
| M2  | Medium   | Test C4 could not fail: with a frozen clock, `processedAt >= createdAt` was always true, and the barrier never reached the window between the consumer's input read and its acknowledgement.                                                                                                                                                                                                             | **Fixed.** C4 was rewritten to use the consumer's `beforeAcknowledge` hook (see M1).                                                                                                                                                                                                                                                                                                        |
| M3  | Medium   | Slot management: the derivation (4.5A, `derivation-inputs.ts`) reads the _working_ `responsibility_slots.management`, while the publication fingerprint reads the _published_ slot revision's. A working-only change (a timetable save, the safeguarding classification) alters a derivation input and enqueues nothing. If the change is later discarded, days derived in between keep the draft value. | **Escalated to the Owner** (it changes an approved 4.5A derivation input). Recorded as residual **PB4**. **Options:** (a) the derivation reads the published slot revision's management, consistent with "published state only" (P4-D14); (b) keep it and document. **Recommendation:** (a), in a small follow-up with its own authorization. Not changed in 4.5B-1.                        |
| L1  | Low      | The PB1 comment said publications lock Persons in ascending order, but `publishLocked` may lock later ascending batches (its M1 and presence rounds). A cycle on Person locks alone is then possible in principle; PostgreSQL aborts one side (40P01), which was not mapped (500). A large KEY SHARE set could also exceed the interactive-transaction limit (P2028).                                    | **Fixed.** `mapPolicyDatabaseError` maps 40P01 and P2028 to a retryable `409 CONFLICT` (nothing written). The comment is corrected.                                                                                                                                                                                                                                                         |
| L2  | Low      | The publication hook read presence confirmations before its NOWAIT lock. For a Person nobody pre-locked, a confirmation committed in between could be missed.                                                                                                                                                                                                                                            | **Fixed.** Presence rows are re-read after the lock, and newly found Persons are NOWAIT-locked.                                                                                                                                                                                                                                                                                             |
| L3  | Low      | Overlap producers requested only the instant's day ± 1, so later projections or early evidence of a STANDING or TEMPORARY authorization kept the old as-of classification.                                                                                                                                                                                                                               | **Fixed.** Requested from the effective date to `valid_to` (unbounded otherwise), using the Person's own indexed rows.                                                                                                                                                                                                                                                                      |
| L4  | Low      | A slot-only management change enqueues but does not warn (slot subjects are not warned). A narrowed publication computes the warning from the whole working copy (conservative).                                                                                                                                                                                                                         | **Documented** (residual PB5). Slot-only changes are rare; the requests are written.                                                                                                                                                                                                                                                                                                        |
| L5  | Low      | The 4.4 races R3–R5 now stop at W2, then republish one after the other; the path of a publication proceeding while a confirmation is committed concurrently moved.                                                                                                                                                                                                                                       | **Accepted** (the approved AT60 behaviour). The publication-after-confirmation path is exercised by the 4.4 acceptance tests (AT26, the coverage-only change) and by C7 for locking.                                                                                                                                                                                                        |

**Info notes (no change needed):**

- **Q5:** no database check `revoked_at >= approved_at` (the derivation reads them as instants). The column DEFAULT is now always overridden. Application-instance clock skew is residual PB2.
- **Revision numbers:** after a cosmetic republication, stored allocations keep older `occurrence_revision` values. 4.5B-2 staleness logic must not treat a revision mismatch as staleness (noted for 4.5B-2).
- **Privacy:** the warning tells a publisher that a holder or substitute of the duty has overlapping evidence, possibly captured for another program. Approved by Q8 (occurrence ids only); recorded as residual PB6.
- **Move preview:** it runs the hook inside its rolled-back dry run, so it may return the NOWAIT `409` and briefly locks request rows. Acceptable.
- **`attendanceDaysAffected`:** it over-approximates (every holder and substitute day of the affected duties). Informational and outside the token.

## 2. Re-review of the fixes

See §4. The re-review result is recorded there when it completes.

## 3. Verified as correct (first review)

- **Late Person locks (Q1/Q2):** no Person is locked late while duty, coverage, slot or template rows are held:
  - the publication superset includes slot duties;
  - workforce-impact `resolutionPersons`;
  - Move's `occurrencePersons`;
  - NOWAIT backstops at the former late-lock sites;
  - a shift's holder never changes.
- **P1 and KEY SHARE:**
  - KEY SHARE never conflicts with the attendance actors' `FOR NO KEY UPDATE`;
  - schedule writers pre-lock the Persons of the rows they hold;
  - request upserts are distinct, sorted, one statement per producer.
- **Queue semantics:**
  - one generation step per statement;
  - a concurrently processed request yields a new pending row (the partial unique index);
  - a NOWAIT refusal rolls back the whole transaction, published state included.
- **Overnight:** the 24-hour look-back is exact (CHECK `horizon_at <= start_at + max_session_minutes`, maximum 1440), and owner-date and assignment-day selection is correct.
- **Fingerprint:** it covers what the derivation reads (except M3). Discards and label-only changes enqueue nothing.
- **W2:**
  - only the whole-state HMAC authorizes; the second only selects between two refusals;
  - comparisons are timing-safe with a length check;
  - `pp1` never matches;
  - mixing parts of tokens cannot authorize;
  - nothing is disclosed beyond a fresh preview.
- **Assignment producer:** the prior snapshot is read before the new revision, the ranges are correct, and every assignment update goes through `reviseAssignment`.
- **Migration:** additive enum values only, and the new queries use existing indexes.
- **Changed tests:** the SA60 allowlist is one key, the token tests cover `pp2`, and the Q5 revocation-race update is correct.

## 4. Re-review result

(Recorded after the focused re-review of `937d622`.)

## 5. Residuals (new)

| Id   | Residual                                                                                                                                                                                           | Owner action                                         |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| N-B1 | The Person-day hash does not list the ambiguity-candidate assignments; the outputs are hashed (Q14).                                                                                               | A separate hash-version review.                      |
| N-B2 | A request's reason and source record only its first cause.                                                                                                                                         | None (audit holds the rest).                         |
| N-B3 | Assignment dates, status, kind and location have no effective-time history; correct-mode context changes are recorded at the correction instant (§0i Q7). Re-derived, never historically verified. | A historical assignment schema needs Owner approval. |
| N-B4 | The late-lock defect is fixed and regression-tested (G1–G4).                                                                                                                                       | Closed on merge.                                     |
| PB1  | The P1 implicit key-share ordering.                                                                                                                                                                | Resolved (ordered KEY SHARE, C6).                    |
| PB2  | Application/database clock skew. Overlap instants and evidence now share the application clock; publication request `created_at` remains database time; application-clock lease (existing).        | Production time synchronization (4.9).               |
| PB3  | The attendance warning is shown for manual publication only (Q7); impact and Move changes are recomputed but not warned.                                                                           | None (approved).                                     |
| PB4  | Slot management: working value in the derivation, published value in the fingerprint (M3).                                                                                                         | **Owner decision** (options in §1).                  |
| PB5  | Slot-only management changes are not warned (L4).                                                                                                                                                  | None unless the Owner wants a warning.               |
| PB6  | The warning reveals to a publisher that a holder or substitute has overlapping evidence (any program).                                                                                             | None (Q8); revisit with the 4.5B-2 privacy rules.    |

All R-4.5A residuals except R-4.5A-5 (closed by the triggers on merge), and every earlier residual and restriction, are carried forward unchanged (BATCH-4.5B1-NOTES §10).
