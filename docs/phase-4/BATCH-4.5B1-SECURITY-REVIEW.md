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
3. Focused re-review of the fixes, which found N1 (Medium), fixed and covered by test C8 (§4).

## 1. Findings and resolutions

| Id  | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                     | Resolution                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | The policy producer could miss a Person-day that an in-flight consumer was deriving: a presence-only day, whose day row was not committed and which had no session. The consumer then acknowledged it under the old policy, and the D+1/D+2 projections stayed stale.                                                                                                                                                                       | **Fixed.** The candidate set includes pending requests dated on or after `effective_from − 2`. The upsert waits for the consumer's row lock, then inserts a NEW pending request. **Test:** C4 commits a binding between the consumer's input read and its acknowledgement on a presence-only day, and asserts the `POLICY_CHANGED` request; it fails with the fix removed. **Mutant:** B22. |
| M2  | Medium   | Test C4 could not fail: with a frozen clock, `processedAt >= createdAt` was always true, and the barrier never reached the window between the consumer's input read and its acknowledgement.                                                                                                                                                                                                                                                | **Fixed.** C4 was rewritten to use the consumer's `beforeAcknowledge` hook (see M1).                                                                                                                                                                                                                                                                                                        |
| M3  | Medium   | **Resolved (Owner option A, §6).** Slot management: the derivation (4.5A, `derivation-inputs.ts`) reads the _working_ `responsibility_slots.management`, while the publication fingerprint reads the _published_ slot revision's. A working-only change (a timetable save, the safeguarding classification) alters a derivation input and enqueues nothing. If the change is later discarded, days derived in between keep the draft value. | **Escalated to the Owner** (it changes an approved 4.5A derivation input). Recorded as residual **PB4**. **Options:** (a) the derivation reads the published slot revision's management, consistent with "published state only" (P4-D14); (b) keep it and document. **Recommendation:** (a), in a small follow-up with its own authorization. Not changed in 4.5B-1.                        |
| L1  | Low      | The PB1 comment said publications lock Persons in ascending order, but `publishLocked` may lock later ascending batches (its M1 and presence rounds). A cycle on Person locks alone is then possible in principle; PostgreSQL aborts one side (40P01), which was not mapped (500). A large KEY SHARE set could also exceed the interactive-transaction limit (P2028).                                                                       | **Fixed.** `mapPolicyDatabaseError` maps 40P01 and P2028 to a retryable `409 CONFLICT` (nothing written). The comment is corrected.                                                                                                                                                                                                                                                         |
| L2  | Low      | The publication hook read presence confirmations before its NOWAIT lock. For a Person nobody pre-locked, a confirmation committed in between could be missed.                                                                                                                                                                                                                                                                               | **Fixed.** Presence rows are re-read after the lock, and newly found Persons are NOWAIT-locked.                                                                                                                                                                                                                                                                                             |
| L3  | Low      | Overlap producers requested only the instant's day ± 1, so later projections or early evidence of a STANDING or TEMPORARY authorization kept the old as-of classification.                                                                                                                                                                                                                                                                  | **Fixed.** Requested from the effective date to `valid_to` (unbounded otherwise), using the Person's own indexed rows.                                                                                                                                                                                                                                                                      |
| L4  | Low      | A slot-only management change enqueues but does not warn (slot subjects are not warned). A narrowed publication computes the warning from the whole working copy (conservative).                                                                                                                                                                                                                                                            | **Documented** (residual PB5). Slot-only changes are rare; the requests are written.                                                                                                                                                                                                                                                                                                        |
| L5  | Low      | The 4.4 races R3–R5 now stop at W2, then republish one after the other; the path of a publication proceeding while a confirmation is committed concurrently moved.                                                                                                                                                                                                                                                                          | **Accepted** (the approved AT60 behaviour). The publication-after-confirmation path is exercised by the 4.4 acceptance tests (AT26, the coverage-only change) and by C7 for locking.                                                                                                                                                                                                        |

**Info notes (no change needed):**

- **Q5:** no database check `revoked_at >= approved_at` (the derivation reads them as instants). The column DEFAULT is now always overridden. Application-instance clock skew is residual PB2.
- **Revision numbers:** after a cosmetic republication, stored allocations keep older `occurrence_revision` values. 4.5B-2 staleness logic must not treat a revision mismatch as staleness (noted for 4.5B-2).
- **Privacy:** the warning tells a publisher that a holder or substitute of the duty has overlapping evidence, possibly captured for another program. Approved by Q8 (occurrence ids only); recorded as residual PB6.
- **Move preview:** it runs the hook inside its rolled-back dry run, so it may return the NOWAIT `409` and briefly locks request rows. Acceptable.
- **`attendanceDaysAffected`:** it over-approximates (every holder and substitute day of the affected duties). Informational and outside the token.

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

The focused re-review of `937d622` **verified M1, M2, L1, L2 and L3** and confirmed M3 (not fixed; escalated as PB4). It confirmed:

- the PostgreSQL behaviour M1 relies on: under READ COMMITTED, the upsert waits on the consumer's row lock and then inserts a new pending row because the processed row leaves the partial index;
- the PB1 ordering;
- that no new lock cycle was introduced.

**New findings and resolutions:**

| Id  | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                       | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Medium   | A day outside the policy producer's candidate snapshot could still be derived and acknowledged under the old policy, in this order: the candidates are read; a new capture commits; a consumer derives with the old policy; the policy commits; the consumer acknowledges. The consumer's watermark is read before its store, not at commit. M1's wait made the window wider. | **Fixed** with a policy-change fence: an advisory transaction lock class 7430. The consumer takes it SHARED before its Person lock; the policy producer takes it EXCLUSIVE before reading candidates. A window is therefore derived either wholly before the producer reads (its rows are candidates) or after it commits (the new policy is read). **No cycle:** the consumer takes nothing before the fence, and a producer holding it waits only for consumers that already hold it, which never wait for the producer. **Test:** C8 (a consumer waits while a policy write holds the fence). **Mutant:** B23. |
| N1a | Low      | The pending-request branch scanned the whole pending queue (no date-leading index).                                                                                                                                                                                                                                                                                           | **Fixed.** Partial index `(local_date) WHERE processed_at IS NULL` (migration `20261203120000`); docstring corrected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| N2  | Low      | A policy write waiting on Persons holds the shared access lock, the target lock and KEY SHARE locks; under heavy load it may time out (P2028 → retryable 409). Consumers also pause briefly during a policy write (the fence).                                                                                                                                                | **Accepted**, recorded as residual PB7 (policy writes are rare and administrative).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| N3  | Info     | An upsert resets the backoff of a failing pending request (existing producer behaviour), now somewhat more often.                                                                                                                                                                                                                                                             | Accepted (existing behaviour).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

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
| PB4  | **Resolved** (M3 option A, §6): the derivation reads the published slot revision's management.                                                                                                     | **Owner decision** (options in §1).                  |
| PB5  | Slot-only management changes are not warned (L4).                                                                                                                                                  | None unless the Owner wants a warning.               |
| PB6  | The warning reveals to a publisher that a holder or substitute has overlapping evidence (any program).                                                                                             | None (Q8); revisit with the 4.5B-2 privacy rules.    |

All R-4.5A residuals except R-4.5A-5 (closed by the triggers on merge), and every earlier residual and restriction, are carried forward unchanged (BATCH-4.5B1-NOTES §10).

## 6. M3 correction (Owner decision 2026-11-25, option A)

**Change (`9904d56`, test hardening `ab093e8`):**

- the derivation's organization-managed slot set is read from the slot's **published** revision (`responsibility_slots.published_revision` → `responsibility_slot_revisions.management`);
- the input watermark hashes the slot's published revision instead of its working management and version.

No migration; the hash format and `DERIVATION_VERSION` are unchanged.

**Independent re-review: no blockers; the fix is correct and complete for the derivation.**

- **Source:** the published revision is the authoritative source (revisions are append-only, and `published_revision` never decreases).
- **No other working-state reads:** no other derivation input reads working slot state.
- **Unaffected:** interval matching, the canonical hash format and every producer. Publication of a management change is material through the fingerprint; drafts, timetable saves, discarded drafts and the safeguarding reclassification enqueue nothing and do not affect attendance until published.
- **Tests:** both are deterministic and fail when the working value is substituted. A Low test gap (a contrary draft with evidence) was closed in `ab093e8`.

**Escalated by the re-review (not changed; outside M3):**

| Id  | Severity | Finding                                                                                                                                                                                                                                               | Disposition                                                                                                   |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| PB8 | Medium   | Phase 3 overlap-authorization predicates and publish-permission checks still read the working slot management, so with an unpublished management draft, Phase 3 and attendance can disagree about an overlap's authorization (attendance fails safe). | **Owner decision** (Phase 3 follow-up). Recommendation: the post-publication value in Phase 3 overlap checks. |
| PB9 | Low      | A published duty in a slot without a published revision would be program-managed for attendance; unreachable through the API.                                                                                                                         | **Owner decision**: an invariant-view check or fail closed.                                                   |
| —   | Info     | The safeguarding reclassification of a minor's future slot affects attendance only once published (consistent with option A).                                                                                                                         | Recorded.                                                                                                     |

## 7. PB8 and PB9 corrections (Owner decisions 2026-11-26)

**Change:** `d9f5c67` (implementation and tests), `f588c88` (review L3 and a test for a CANCELLED revision). See BATCH-4.5B1-NOTES §10 (PB8, PB9) for the design.

**Inventory of slot-management reads** (`apps/api/src/scheduling`):

| Read                                                                                     | State                                     | Disposition                                        |
| ---------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------- |
| `overlap-detection.ts` classifier (overlap list, revocation, publication, expected work) | per state                                 | **Changed** (state-aware; unknown permits nothing) |
| `publicationOverlapCheck`                                                                | POST_PUBLICATION                          | **Changed** (`slots`; SLOT problem)                |
| `overlap.service.ts` overlap approval                                                    | outside publication                       | **Changed** (working OR published ORGANIZATION)    |
| `coverage-substitute.ts` substitute overlap pre-check                                    | outside publication                       | **Changed** (same)                                 |
| `workforce-impact.service.ts` coverage confirm, successor publish                        | outside publication (slot not published)  | **Changed** (same; successor fails closed for PB9) |
| `publication.service.ts` `publishableDutySql`, slot `publishable`                        | post-publication (= working, by unit)     | Unchanged, documented                              |
| `coverage-substitute.ts` `PROTECTED_PERSON_SLOT`; coverage/impact manage permission      | edit/safeguarding, not overlap or publish | Unchanged: **PB11** (Owner decision)               |
| timetable, scheduling, change-reason and visibility reads                                | working (editing)                         | Unchanged (correct for editing)                    |

**Independent review of `d9f5c67`: no Critical or High findings; the state model, lock order, token stability and hash format were verified.**

| Id    | Severity | Finding                                                                                                                                                                           | Disposition                                                                                       |
| ----- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| PB8-1 | Medium   | Policy: a slot-only promotion (including a safeguarding reclassification) that withdraws a program-scope authorization is now blocked until an organization-wide approval exists. | **Escalated: PB10** (Owner decision). Kept fail closed meanwhile.                                 |
| PB8-2 | Medium   | Working-management reads remain in the substitutes' `PROTECTED_PERSON_SLOT` check and the coverage/impact manage-permission checks.                                               | **Escalated: PB11** (outside PB8's approved scope; not changed).                                  |
| PB8-3 | Low      | A SLOT problem could be misattributed when a co-published subject's new interval breaks the overlap's approval.                                                                   | **Fixed** (`f588c88`): the baseline is the same publication without the management change.        |
| PB8-4 | Low      | The SLOT problem's extras are not filtered by visibility (no other duty or Person is named).                                                                                      | Recorded: **PB12**.                                                                               |
| PB8-5 | Low      | Two correlated scalar subqueries per candidate authorization (indexed point lookups).                                                                                             | Accepted; the performance stages pass (LOCAL-VERIFICATION §1.0a).                                 |
| PB8-6 | Low      | Test gaps: CANCELLED revision, published coverage as an extra, the lock backstop, the successor publish, the substitute and confirm paths.                                        | CANCELLED revision **added**; the others are recorded (the shared SQL helper is tested directly). |
| PB8-7 | Info     | `SLOT_PUBLICATION_INCONSISTENT` is a free-text code (no contract label exists for UNDERIVABLE codes).                                                                             | Recorded.                                                                                         |

**Re-review of `f588c88`: no Critical, High or Medium findings.** The baseline (the same POST_PUBLICATION state with `slots: []`) sees identical rows and intervals, so a SLOT problem can only come from the management change. It cannot hide a real withdrawal. The pair key is consistent, and there is no new lock, token or disclosure. The trigger-disabling fixture is transactional and confined to the suite's scratch database.

| Id    | Severity | Finding                                                                                                                                    | Disposition                                                 |
| ----- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| PB8-8 | Low      | When two already-published duties of two changed slots overlap and only one slot's change withdraws the approval, both slots are reported. | Recorded (blocking is correct; the attribution is broader). |
| PB8-9 | Info     | The CANCELLED-revision test leaves its synthetic slot corrupted (each test uses a fresh member and date).                                  | Recorded.                                                   |

## 8. PB10 and PB11 (Owner decisions 2026-11-26)

**PB10:** option A. The publication block stays. A test now asserts that the refusal is transactional (`422 PUBLICATION_BLOCKED`, the slot's published revision and its publication items unchanged) and non-sensitive (only the publisher's own slot is named; neither the overlapping duty nor the Person appears in the response).

**PB11 change:**

- `c647b3a`: implementation, tests and PB10 assertions;
- `9996223`: test hardening (`99962234c440674a74d4c459e05435ea2d00a474`, the final executable commit).

**Inventory and disposition:**

| Read                                                                | Authorization context          | New rule                                                                       |
| ------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------ |
| `coverage-substitute.ts` `dutyFactsMany` → `PROTECTED_PERSON_SLOT`  | safeguarding (R-M3)            | organization-managed in working AND valid published (`slotAdmitsProtectedSql`) |
| `coverage-substitute.ts` substitute overlap pre-check               | overlap authorization (PB8)    | working OR published ORGANIZATION; inconsistent fails closed                   |
| `coverage.service.ts` `loadDuty` → `withDuty`, candidates           | coverage management permission | working OR published ORGANIZATION; inconsistent fails closed                   |
| `workforce-impact.service.ts` duty `slot_management` → `canResolve` | impact management permission   | same                                                                           |
| `workforce-impact.service.ts` provided-coverage covered duties      | impact management permission   | same                                                                           |
| `workforce-impact.service.ts` REASSIGN_COVERAGE confirm `org_slot`  | coverage publish permission    | same                                                                           |

"Inconsistent" means a missing or CANCELLED published revision on a slot that is not a never-published DRAFT without published duties.

**Independent re-review of `c647b3a`: no Critical, High or Medium findings; the change meets the PB11 requirements.** The reviewer verified:

- consistent published slots behave exactly as before;
- NULL handling and slot-less duties are correct;
- the draft exception is safe: `status = 'DRAFT'` ⇔ no published revision (CHECK), a duty's slot cannot change (trigger), and only organization managers set ORGANIZATION;
- no locks were added and the lock order is unchanged;
- the subqueries use the `shift_occurrences(slot_id)` and revision primary-key indexes.

| Id     | Severity | Finding                                                                                                                                                                  | Disposition                                                                                                               |
| ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| PB11-1 | Low      | Overlap approval (`overlap.service.ts`, outside the PB11 list) does not fail closed for an inconsistent slot; the approval grants nothing (the classifier fails closed). | Recorded: **PB13**.                                                                                                       |
| PB11-2 | Low      | A program-scope publisher may publish an organization-drafted demotion; the pending count and history visibility read working management (existing design).              | Recorded: **PB14**.                                                                                                       |
| PB11-3 | Low      | Test A's promotion assertions for cover and impact also pass with working-only reads; only the safeguarding assertion catches it there.                                  | **Fixed** (comments corrected; the demotion case B and the REASSIGN test are the discriminating ones, mutants N1–N3, N8). |
| PB11-4 | Low      | The REASSIGN test has no explicit positive control.                                                                                                                      | Addressed: mutant N8 (working-only read) makes the replacement CONFIRMED in the same test, which is the control.          |
| PB11-5 | Low      | The protected-substitute draft branch was untested.                                                                                                                      | **Fixed**: an organization-managed never-published draft admits a protected substitute; mutant N9 killed.                 |
| PB11-6 | Info     | `DutyFacts.slotManagement` now means "admits a protected substitute"; test C leaves a synthetic corrupt slot (fresh dates per test).                                     | Recorded.                                                                                                                 |

## 9. Protected substitutes: Owner option B (2026-11-28)

**Change (`6318a3d`):** `slotAdmitsProtectedSql` now requires a published revision row (inner join). That revision must have management ORGANIZATION and status other than CANCELLED, and the working management must be ORGANIZATION.

The never-published-draft branch is removed from the protected check only. `INCONSISTENT_PUBLISHED` and `slotNeedsOrganizationSql` (the management-permission exception) are unchanged. No schema, hash, derivation, overlap, publication or threshold change.

**Every eligibility path uses it.** `dutyFactsMany` → `structuralRefusals` (`PROTECTED_PERSON_SLOT`) → `assessmentOf`, reached from:

- `assessSubstitutes`: coverage stage and cover, the board, candidates, the REASSIGN_COVERAGE target check;
- `assessCoverageItems`: the publication coverage gate, the publication snapshot, the REASSIGN_COVERAGE confirm.

**Independent review: no Critical, High or Medium findings; the change matches option B.**

- Every column involved is NOT NULL, so the predicate cannot fail open.
- No other path places a substitute on a duty.
- The management-permission exception is intact; case D asserts both behaviours.

| Id  | Severity | Finding                                                                                                                                                                                                                                      | Disposition                                                                                        |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| B-1 | Low      | Workflow: a protected substitute cannot be staged on a first-time organization slot (nor published together with it). The slot must be published first, then the coverage staged and confirmed.                                              | Accepted under the decision; recorded as **PB16** (document for users).                            |
| B-2 | Low      | Test gaps: the "missing revision" case (DRAFT with published duties) was refused by the old code too; a pointer to a nonexistent revision is not tested; the never-published negatives check the predicate, not the API 422.                 | Recorded (test gaps). The never-published allowance itself is detected (mutant B1).                |
| B-3 | Low      | REASSIGN_COVERAGE is covered only through the shared predicate. `assertTargets` skips a duty with no facts (`if (!duty) continue`), while the publication gate fails closed.                                                                 | Recorded: **PB17** (an end-to-end protected REASSIGN test and fail-closed handling as follow-ups). |
| B-4 | Info     | Not re-checked later: coverage already CONFIRMED when a slot is later demoted, or when the substitute later becomes protected. Duties without a slot never get the protected check (pre-existing). Timetable holders follow R-M3 separately. | Recorded.                                                                                          |
