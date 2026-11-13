# Batch 3.4B — Independent Security Review (supply coverage)

**Reviewer:** an independent, read-only review agent. It made no edits, ran no state-changing commands and ran no tests.

**Date:** 2026-11-13.

**Scope:** `git diff 815a013 -- apps packages` at `aa186fb`. That covers:

- the migrations `20261123120000_coverage_enums` and `20261123130000_supply_coverage`;
- the coverage service, controller, substitute assessment, intervals and projection;
- the coverage changes to publication, the publication planner and writer;
- overlap detection and Q3 overlap authorizations;
- workforce impact (H2, H3, S1);
- the coverage cascade on duty cancellation;
- the contracts.

**The review focused on:**

- authorization re-checks and scope;
- R6 self-involvement;
- privacy: minors, S29 busy-only, S15 pay terms, notes, P34A-2 disclosure;
- eligibility bypass;
- database integrity and lock order;
- publication atomicity;
- Q3 authorizations;
- the P32-10/F1 exception;
- SQL injection.

**Result:** **no Critical or High findings**, **2 Medium** and **6 Low**.

**Remediation:** fixes were made in `24c1ee1`, each with a regression test.

| Finding                | Severity        | Status                                      |
| ---------------------- | --------------- | ------------------------------------------- |
| M1, M2, L1, L3, L4, L6 | 2 Medium, 4 Low | Fixed in `24c1ee1`                          |
| L2                     | Low             | Documented                                  |
| L5                     | Low             | Already enforced by the database; no change |

## Findings and remediation

| ID  | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Remediation (`24c1ee1`)                                                                                                                                                                                                                                                     | Regression evidence                                                                                                                                                                                                            |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1  | Medium   | **Withheld substitutes were still evaluated in responses.** A coverage response nulls the substitute when the reader may not see them, but still returned the substitute's eligibility and conflicts. That included the substitute's assignment id in the findings, `PROTECTED_PERSON_SLOT` (which reveals an age-protected Person), qualification gaps and busy times. Example: a program scheduler without `read_minors` releasing a request that the Owner had staffed with a minor. | Eligibility and conflicts are computed and returned only when the caller has **working access to the substitute's assignment** (`scheduleWorkingSql` on it, minors included). Otherwise both are `null`.                                                                    | The minors test: the program scheduler releases a request with a minor proposed. The coverage entry is `substituteWithheld`, with eligibility and conflicts `null`, and the response never contains the minor's assignment id. |
| M2  | Medium   | **Raw free text was written to the audit log.** The request note was stored redacted and capped at 300 characters (S22). But the coverage audit events stored `input.note`, the withdrawal and cancellation reasons, and the acknowledgement reason raw. The 3.4A publication audit did the same with its acknowledgement reason.                                                                                                                                                       | `auditCoverage` redacts and bounds every reason (`redactFreeText`, 500). The publication audit reason is redacted too, as the snapshot already was.                                                                                                                         | The idempotency/audit test: a note containing a credential URL is redacted in both the row and the audit reason.                                                                                                               |
| L1  | Low      | **The S1 `REASSIGN_COVERAGE` confirmation path checked only the program scope of `schedules.publish`.** It skipped the organization-managed slot rule that `publishableDutySql` and `publishableSuccessors` apply.                                                                                                                                                                                                                                                                      | The same rule is applied: an organization-managed slot duty needs an organization-wide publisher. Otherwise the replacement stays `DRAFT` (P34B-9).                                                                                                                         | Covered by mutation runs; B13-4 probably ties the scopes, so the case may be unreachable. Defence in depth.                                                                                                                    |
| L2  | Low      | **A holder's own duty cancellation cascades their confirmed coverage to `RELEASED`.** The release route refuses an involved person even staging a release.                                                                                                                                                                                                                                                                                                                              | **Documented, not changed.** Cancelling one's own duty is an R6 "prepare" action; the duty is `self_prepared`. The cascade is pending, and its unit is `SELF_INVOLVED` for the holder at publication, so a different publisher decides. Nothing is published by the holder. | The existing R6 tests (publication of involved items is blocked).                                                                                                                                                              |
| L3  | Low      | **Existence oracle.** Id lookups ran before the reach check and gave different 404 messages: a missing request versus a request on a hidden duty, and a missing substitute assignment.                                                                                                                                                                                                                                                                                                  | Request routes and coverage routes return one 404 message each, whether the id is missing or hidden. The substitute assignment is resolved only after the duty's reach check.                                                                                               | Idempotency/audit test: a random request id gets "No coverage request with this ID.", the same message as a hidden request.                                                                                                    |
| L4  | Low      | **Lenient board cursor.** The cursor accepted strings that PostgreSQL rejects as `timestamptz`, which caused a 500.                                                                                                                                                                                                                                                                                                                                                                     | The cursor timestamp must match the exact ISO form the API emits; otherwise `400`.                                                                                                                                                                                          | A crafted cursor (`t: "1"`) gets `400 VALIDATION_FAILED`.                                                                                                                                                                      |
| L5  | Low      | **The database "does not refuse self-coverage".**                                                                                                                                                                                                                                                                                                                                                                                                                                       | **No change: already enforced.** `CHECK coverage_assignments_not_holder (substitute_person_id <> holder_person_id)`, together with the guard that copies `holder_person_id` from the request (which copies it from the duty), refuses it for every write path.              | SA41: a direct SQL insert is refused with `coverage_assignments_not_holder`.                                                                                                                                                   |
| L6  | Low      | **The publication gate could fail open.** A confirming coverage that could not be assessed produced no problem. Foreign keys make this unreachable today.                                                                                                                                                                                                                                                                                                                               | The gate **fails closed**: an unassessed coverage is `NOT_ELIGIBLE_SUBSTITUTE`. Independently, the database requires a snapshot for every confirmation.                                                                                                                     | Defence in depth; no reachable case.                                                                                                                                                                                           |

## Verified by the reviewer (no issue found)

**Writes and access:**

- Every write runs in `AccessMutations.run` with the shared access lock, with the session and grants re-read.
- Working access to the duty is decided in SQL: `schedules.manage`, `workforce.read`, minors and the same program. A hidden duty is `404`; a duty that is visible but not manageable is an audited `403`.
- Organization-managed slot duties need organization scope.
- The substitute's assignment needs working access, and the substitute's Person must be locked.
- Ids are re-checked against the locked duty, so a request or coverage id cannot be used against another duty.

**Candidates and board:**

- Candidates need working access to the duty. They are filtered to the duty's program, exclude the holder, and pass the working predicate (minors included).
- The board filters by the duty's visibility. `EXPLORING` requests go only to working readers. Other readers see the published state only, with no reason category. Notes are never selected. Pay terms need `read_coverage_terms`.

**R6 self-involvement:**

- Refused for an involved person: release (including creation as `RELEASED`), reinstatement (through `withdraw` and the `/cancel` alias), and release of confirmed coverage.
- Publication's `involves()` covers the holder and the substitute.
- The awaiting-other-publisher queue excludes both.
- Impact-resolution involvement covers attributed substitutes, holders of S1-covered duties and the `REASSIGN_COVERAGE` target.

**Eligibility:**

- Creation and staging evaluate freshly under the locks.
- Structural refusals cannot be overridden; warnings need acknowledgement and a reason.
- Publication re-evaluates everything (R12 released state, I5 published, structural and blocking checks) and stores a fresh snapshot. No earlier acknowledgement is reused.
- `evaluateSubstitutes` reuses the 3.4A engine unchanged, so **PP-L4 is untouched**.

**Database:**

- Frozen fields and transition rules hold.
- The snapshot is write-once; revisions are append-only; nothing is deleted.
- The deferred checks cover I3, I4, I5 and I6 for coverage, the R12 states, revision and publication provenance, and the Q3 guards.

**Publication:**

- Coverage publishes in its duty's unit.
- Lock order: Persons (holder and substitute), then duties, then requests, then coverage, then the planned-revision re-check.

**Q3 authorizations:**

- Named coverage must belong to the Person on one of the pair's assignments, be live and not started, and must not cover the approver's own duty.
- Organization-managed slots need an organization-wide approver.
- Both programs must be approved.
- The approved interval is immutable and is matched everywhere.

**P32-10/F1 exception:** not widened. The impact publication of coverage is limited to:

- the supersessions the database requires;
- S1 releases;
- confirmations gated by publish scope, eligibility and overlap (L1 fixed).

**SQL:** all raw SQL is parameterized. `Prisma.raw` is used only for constant column names, and cursors are validated before they are bound.

## Re-run after remediation

- **Coverage and eligibility suites:** 58/58.
- **Mutation testing:** see [`BATCH-3.4B-LOCAL-VERIFICATION.md`](BATCH-3.4B-LOCAL-VERIFICATION.md).
- **The full 15-check verification** was run on the final product-code commit.
