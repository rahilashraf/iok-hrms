# Phase 4, Batch 4.5B-1 — Lock-order hardening, recompute triggers, publication warning, impact counts

**Status:** implemented on `feature/phase-4-batch-4.5b1-recompute-triggers` from `main` `b0f2a890bf1bd237f83a51a04d5dbae70be1e166` (tree `7b90e1df1008fe2062c8daf60a77a2ec97a130eb`), Draft PR, awaiting review and separate merge approval. **Batch 4.5B-2 (attendance read endpoints), 4.6 and later batches are not authorized. Batch 4.5 is not complete while 4.5B-2 is unimplemented.**

**Decisions:** OPEN-DECISIONS §0j (Q0–Q16) and §0i (4.5A). Verification: BATCH-4.5B1-LOCAL-VERIFICATION.md. Review: BATCH-4.5B1-SECURITY-REVIEW.md.

## 1. Scope

**In 4.5B-1:**

1. The additive reasons `OVERLAP_AUTHORIZED` and `POLICY_CHANGED` (Q4).
2. A shared evidence-or-projection-bearing (EPB) Person-day selection.
3. Publisher superset Person locking (Q1).
4. The workforce-impact late-lock fixes (Q2), an early gate with deadlock reproductions.
5. A generalized publication recompute hook that keeps the 4.4 presence behaviour.
6. `ATTENDANCE_EVIDENCE_AFFECTED` with G7-compatible acknowledgement (Q6, Q7, Q8).
7. Informational `attendanceDaysAffected` counts (Q9).
8. Overlap creation and revocation producers with application-clock instants (Q2, Q5).
9. Assignment and engagement producers (§0i Q7 requirement).
10. The narrow prospective policy producer P1 (Q3).
11. The web warning label.

**Not in 4.5B-1:** the attendance read endpoints, FULL/CLIPPED reads, clipped exceptions, `recomputePending` reads, read performance (4.5B-2: Q10, Q12, Q13, Q15, Q16); approval invalidation and `409 ATTENDANCE_RECOMPUTE_PENDING`, AT85 and allocation decisions (4.6); any new frontend page.

## 2. Material facts, spans and EPB days (`attendance/schedule-evidence.ts`)

- **Material fingerprint** of an occurrence: exactly what the 4.5A derivation reads from the published schedule:
  - published liveness and interval;
  - holder (assignment, Person, frozen program and position, work location);
  - organization-managed slot;
  - published RELEASED requests (EXPLORING never releases);
  - published CONFIRMED coverage (row, substitute, interval).

  Labels, notes and revision numbers are not part of it (R-4.4-1). A cosmetic republication or a discard changes no fingerprint.

- **Spans:** the holder over the occurrence interval while live, and each confirmed substitute over the coverage interval. Old and new spans together cover previous and new holders, substitutes, releases, cancellations and re-timings.
- **EPB Person-days of a span:** the owner dates of the Person's non-void timed sessions overlapping it, plus the dates around it where the Person already has derived assignment-days. The look-back is 24 hours, and that is exact: `horizon_at <= start_at + max_session_minutes` is a database CHECK, and `maxSessionMinutes ≤ 1440`. Only EPB days are requested; an empty day gets no row.
- **Per-Person EPB days** (assignment and overlap producers): any non-void session, live presence confirmation, day row or assignment-day row of the Person in the ranges, widened by one day on each side.

## 3. Lock order (CONCURRENCY rules)

**Actors:**

- Single-Person actors hold one Person (`FOR NO KEY UPDATE`). Capture, presence confirmation, the derivation consumer and the jobs may then wait for a key-share lock on a duty or coverage row through their foreign keys.
- Phase 2, publication and overlap writers hold Persons `FOR UPDATE`.

**Rules:**

- **R1.** No multi-Person writer waits for a Person while it holds a duty, coverage, slot or template row. A Person discovered late is locked with `NOWAIT` (`lockLatePersonsNowait`), and the request is refused with a retryable `409 CONFLICT`, everything rolled back.
- **R2.** Writers under the shared access lock lock Persons in ascending order.
- **R3.** Writers under the exclusive access lock (workforce impact, Move) run alone among writers, so their "subject, then the rest ascending" order forms no cycle.
- **R4.** The policy producer takes no Person serialization lock (§6).

**Q1 superset (publication `lockPersons`):** adds every holder (working and published) and every substitute of each occurrence with a pending change in the range, including duties of pending slots.

**Q2 fixes (workforce impact):**

- `apply` locks, in one ascending statement and **before any duty lock**:
  - the REASSIGN, slot and partly-covered REASSIGN targets;
  - the REASSIGN_COVERAGE target;
  - the substitutes of the affected duties' confirmed coverage (ATTRIBUTE successors);
  - the holders and every substitute of the affected and covered duties;
  - the presence Persons (`resolutionPersons`, `lockPresencePersons({personIds})`).
- The former late locks are now NOWAIT backstops, granted at once because the Persons are already held:
  - `applyProvided` (the REASSIGN_COVERAGE target);
  - `successorPublication`.
- `executeMove` pre-locks the holders and substitutes of the movable duties as well.

**Reproduced before the fix** (`attendance-triggers-concurrency.int-spec.ts` G1, G2): PostgreSQL logged `deadlock detected` twice on the unfixed code. One trace shows the late `persons … FOR UPDATE` of `applyProvided`. After the fix both pass, with zero deadlocks. G3 (clock-in) and G4 (Move) passed before and after, as the analysis predicted.

## 4. Generalized publication hook

`writePublication` reads the material facts of every touched occurrence (direct, through requests, coverage and slots) before it writes, and again after. `requestPublicationRederivation`, which replaces the 4.4 presence-only hook, then:

1. **Presence (4.4, unchanged):** requests every Person-day with a live confirmation of anything touched, except for a discard.
2. **Timed and projections:** for each occurrence whose fingerprint changed, requests the EPB days of its old and new spans.
3. **Locks first:** locks every Person involved with NOWAIT before reading evidence. Callers have pre-locked them, so normally this is a no-op re-lock. Holding them, the evidence read cannot change before commit.
4. **One write:** a single sorted, distinct upsert, so there is one pending request per Person-day and the generation advances exactly once.

**Results:**

- `WrittenPublication.attendanceDaysRequested` carries the count.
- A publication interrupted after commit leaves the requests durable for the existing job consumer.

## 5. `ATTENDANCE_EVIDENCE_AFFECTED` and W2

**When it is raised (`assess`, preview and publish):**

- **Subjects:** the touched occurrences whose working copy would change their material facts, and that have evidence for an old or new span: a non-void timed session of any status overlapping it, or a live presence confirmation of the occurrence.
- **Content:** occurrence ids only.
- **Recheck:** at publish it is recomputed under the superset Person locks, so evidence cannot appear between the recheck and commit.
- **Scope:** manual publication only (Q7). Impact and Move keep their `UNDELIVERABLE_RECIPIENTS`-only acknowledgement.

**Token (`pp2.<whole>.<base>`):**

- Only the whole-state HMAC (the full token) authorizes a publication.
- The second HMAC covers the same state without this warning. When the full token mismatches, the base matches, and the warning stands, the refusal is `409 WARNINGS_UNACKNOWLEDGED` with the current warning. Every other difference stays `PUBLICATION_PREVIEW_STALE`.
- `pp1` tokens remain well-formed input and never match.
- Acknowledging the code twice is accepted (the array is a set of codes).

**Behaviour change (approved, AT60):** a publication racing a capture on the same duty is now refused (W2), where 4.4 let it through. The 4.4 races R3–R5 now assert the refusal and a reviewed republication. The 4.4 and 4.5A suites acknowledge the new code (`ackAttendance`) where the acknowledgement is not their subject.

## 6. Producers

| Trigger                                                                                                   | Transaction and locks                                                                           | Persons and days                                                                                                                                                                   | Reason                                   |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Publication (manual, impact, Move)                                                                        | `writePublication`; callers pre-lock (Q1, Q2); NOWAIT backstop                                  | §4                                                                                                                                                                                 | `PUBLICATION`                            |
| Discard                                                                                                   | no material change → nothing                                                                    | —                                                                                                                                                                                  | —                                        |
| Overlap create / revoke                                                                                   | Person `FOR UPDATE` first (unchanged); instant = application clock after it (Q5)                | the Person; EPB days of `localDate(T)` ± 1 (pieces at or after T; never retroactive)                                                                                               | `OVERLAP_AUTHORIZED` / `OVERLAP_REVOKED` |
| Assignment create / correct / transfer / end / cancel, engagement end / cancel (each cascaded assignment) | `forPerson` (Person first); in `reviseAssignment`, compared with the previous revision snapshot | ranges from `assignmentChangeRanges`: moved start or end, cancellation (old period), context change (from its instant), create (whole period); EPB days ± 1                        | `ASSIGNMENT_CHANGED`                     |
| Policy revision, binding create / replace                                                                 | policy transaction (access lock shared → 7102 → policy → binding); **P1**                       | day rows dated ≥ `effective_from − 2`, sessions ≥ `effective_from − 1`, Persons with an assignment (current or in context history) the target resolves through (ORGANIZATION: all) | `POLICY_CHANGED`                         |

**P1 safety argument and finding PB1.** Inserting a request takes a KEY SHARE lock on its Person through the foreign key. Taken implicitly, row by row, it can interleave with request rows the policy transaction already holds. Example:

1. The policy transaction updates P1's pending request.
2. It then needs P2's KEY SHARE, which a publication holds `FOR UPDATE` (holding P1 and P2).
3. The publication's hook upserts P1's request, which the policy transaction holds.

That is a cycle. So the producer takes every Person's KEY SHARE first, ascending, in one statement, before any request row.

- **The attendance actors are never blocked:** KEY SHARE never conflicts with their `FOR NO KEY UPDATE`.
- **It waits only for `FOR UPDATE` writers**, which lock in ascending order under the shared access lock (R2) or run alone under the exclusive one (R3), and never wait for policy rows: evidence rows reference only policy _revisions_, by key share, compatible with the writer's non-key update of `effective_to`.
- **Request rows:**
  - an upsert waits on a request row the consumer holds, then inserts a NEW pending request (a processed one is final);
  - a policy change committed while a window is read is caught by the consumer's input watermark, which includes bindings and revisions (`DERIVATION_INPUT_CHANGED`: nothing written, retried);
  - a failure rolls back the policy change and its requests together.
- **Tests:**
  - **Q3 acceptance:** a holder of `FOR NO KEY UPDATE` never blocks the policy write.
  - **C4 barrier, both orders against a `FOR UPDATE` holder and the consumer:** no deadlock, and the change is never hidden.

## 7. Informational counts (Q9)

- **Workforce-impact preview:** `counts.attendanceDaysAffected` is the distinct EPB Person-days of the changed assignment's own date or context ranges, plus the spans of the affected and covered duties as published now. It is read without locks.
- **Move preview:** `attendanceDaysAffected` is the hook's own count from the move it executes and rolls back.
- **In both:** the count is outside the tokens, carries no identities, and is not a gate.
- **SA60:** the Phase 3 accounting-boundary test allowlists this one approved count field (a number of days; no attendance record, hours, rates or identities).

## 8. Behaviour changes and updated tests

All approved; the test changes follow the decisions and weaken no unchanged rule.

| Change          | Tests updated                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AT60/Q6 warning | 4.4 races R3–R5 assert the W2 refusal and a reviewed republication. 4.4 and 4.5A acceptance suites acknowledge the code.                                      |
| Q5 instants     | The 4.5A revocation race expected the retroactive database-time stamp; it now asserts the application-clock instant (after the session) and no retroactivity. |
| Token v2        | The G7 token shape tests (API, contracts, web e2e expectation) use `pp2`.                                                                                     |
| Q9 count        | The contracts' strict preview schemas gain the field (web fixtures updated); the SA60 allowlist.                                                              |
| Consolidation   | `requestPresenceReconciliation` was replaced by the generalized hook (same presence semantics; the 4.4 suites pass).                                          |

## 9. Documentation corrected

- PHASE-3-INTEGRATION: discard enqueues nothing without a material change.
- CONCURRENCY-AND-INVARIANTS: R1–R4, the Q2 fixes; attendance foreign keys DO key-share duty and coverage rows (only allocations have none).
- DATA-MODEL: the queue index and the generation columns.
- API-CONTRACTS: the warning, the `pp2` token, the counts.
- ROADMAP, TEST-AND-ACCEPTANCE-PLAN.

## 10. Residuals

**New (N-B and PB):**

- **N-B1** (Q14, open): the Person-day hash does not list the assignments that are candidates for unscheduled ambiguity (`derive.ts` candidates versus the hashed segment assignments); the ambiguity _outputs_ are hashed. Not resolved; a hash-version change needs separate review.
- **N-B2** (open): a request's reason and source record only its first cause; later causes are in the audit trail.
- **N-B3** (open): assignment dates, status, kind and location have no effective-time history; a correct-mode program or position change is recorded at the correction instant. Days are re-derived (the trigger), but never historically verified (§0i Q7).
- **N-B4** (resolved by this batch): the late-lock defect. Fixed and regression-tested (G1–G4); closed only on merge.
- **PB1** (resolved): the P1 implicit-key-share ordering (§6).
- **PB2** (open): application/database clock skew. Overlap instants and evidence now share the application clock; request `created_at` from a publication is still the database transaction start, and the queue lease uses the application clock (existing residuals).
- **PB4** (**resolved**, Owner decision M3 option A, 2026-11-25): the derivation reads the management of the slot's PUBLISHED revision (`derivation-inputs.ts`, `orgManagedSlots`), and the input watermark hashes the slot's published revision instead of its working management and version. Draft changes, timetable saves, discarded drafts and the safeguarding reclassification (which writes a working revision) do not affect attendance until published. Publication of a management change is material (the fingerprint) and re-derives the affected days. The hash format and `DERIVATION_VERSION` are unchanged. Tests: the two M3 integration tests; mutants M3a and M3b are killed.
- **PB8** (open, **Owner decision**, a Phase 3 follow-up outside M3): Phase 3's own overlap-authorization predicates (`overlap-detection.ts`, `coverage-substitute.ts`) and publish-permission checks (`publication.service.ts`) still read the WORKING slot management. With an unpublished management draft, Phase 3 and attendance can disagree about whether an overlap is authorized. (a) Published ORGANIZATION with a PROGRAM draft: Phase 3 accepts a program-scope authorization; attendance classifies the overlap UNAUTHORIZED (fail-safe). (b) The reverse: Phase 3 is stricter than attendance. Suggested follow-up: Phase 3 overlap checks use the post-publication value (working for slots in the unit being published, published for the others).
- **PB9** (open, Low, not reachable through the API): a published live duty whose slot has no published revision would be treated as program-managed by the derivation. `planUnits` publishes a slot and its duties together, so the API cannot produce it; no database check forbids it. Options: an invariant-view check, or fail closed.
- **PB7** (open): a policy write under load may time out (retryable 409), and consumers pause briefly during it (the N1 policy-change fence, advisory class 7430: consumer SHARED before its Person lock, policy producer EXCLUSIVE before its candidate read).
- **PB5** (open): a slot-only management change enqueues requests but raises no warning (review L4).
- **PB6** (open): the warning reveals to a publisher that a holder or substitute has overlapping evidence, in any program (Q8: occurrence ids only); revisit with the 4.5B-2 privacy rules.
- **PB3** (open): `ATTENDANCE_EVIDENCE_AFFECTED` is evaluated for manual publication only (Q7). An impact or Move change to a duty with evidence is recomputed but not warned; only unstarted duties move, so the evidence is early confirmations or an open early session.

**Carried forward unchanged:** R-4.5A-1…8 except R-4.5A-5, which is closed by these triggers on merge (Phase 2/3 changes now enqueue). Plus the 4.3B L2 wording, N09, the session-rules prefetch race, the application-clock lease, the meanings of 409 (now also the W2 and NOWAIT refusals), today's-age protection, preservation holds, attendance-evidence retention, safeguarding, direct/session database connections, F8 role separation, the bundled dependencies, kiosk nonce-bootstrap replay and IPv6 throttling, the 4.4 publication NOWAIT limitation, historical-context limitations, and every production restriction.
