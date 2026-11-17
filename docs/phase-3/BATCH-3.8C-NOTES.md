# Phase 3, Batch 3.8C — Functional closeout: working notes

Baseline: `main` at `91936d3e6236a9a75036dbefc8b22352086d163e` (Batch 3.8, rahilashraf/iok-hrms#36). Branch: `feature/phase-3-batch-3.8c-closeout`.

Owner authorization: "Execute Phase 3, Batch 3.8C" (2026-11-16). The dispositions are recorded in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §19.

## 0. Reconciliation before coding (written before any code change)

### 0.1 Baseline

- `git log -1` on the branch is `91936d3`, and the tree was clean.
- There are 40 migrations, and the schema matches them (Batch 3.8 report, check 8).

### 0.2 What "move future duties" does at the baseline

`POST /schedules/assignments/:id/move-future-duties` (`WorkforceImpactService.moveFutureDuties`) runs in one transaction under the exclusive access lock (C7). It:

1. Locks the Person, then both assignments.
2. Checks scope (`schedules.manage` working access on both), checks that both assignments belong to the same Person, checks that the target is ACTIVE, and refuses a move of the caller's own duties.
3. Runs inside the idempotency service. Replays return the stored result before any other check (review I2).
4. Checks the source assignment's `version`.
5. Takes the source's duties that are not cancelled, dated on or after `fromDate`, and not yet started. It refuses the whole move if any of them is a slot duty or has a live coverage request (P34B-8).
6. Cancels each duty (published values for published ones) and recreates it as a `SUCCESSION` successor on the target assignment. The successor is a one-off (`template_id` NULL) and links back through `succeeds_occurrence_id`.
7. Publishes the cancelled published originals, and the successors that `publishableSuccessors` allows (P32-10/F1, D-11), in one `IMPACT_RESOLUTION` publication. It requires `UNDELIVERABLE_RECIPIENTS` when it applies (P35-11).
8. Writes the audit event `schedule.duties.moved`.

It does **not** touch schedule templates (the SA47 gap, D-2). It has **no preview** and **no preview token**. The web dialog (Batch 3.7) lists the duties from the Person's schedule read and submits the move directly.

### 0.3 What the approved design and the Owner's D-2 decision require

- ARCHITECTURE §8.2, "Position change": "one transaction cancels A's future occurrences and creates B's (**templates are copied**, coverage is re-validated)" [S16].
- D-2 recommendation (OPEN-DECISIONS §18), now approved: re-home templates **as drafts, mirroring the R4.5 transfer behaviour**.
- The Owner's 3.8C instruction adds a preview endpoint and stale-preview protection. They follow the G7 and workforce-impact token approaches.
- The P35-11 publish-on-move behaviour is unchanged. Successor templates are DRAFT and are not activated or materialized.

### 0.4 Contradictions and gaps found, and how they are resolved without new policy

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Resolution (no policy invented)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **No template provenance column.** `schedule_templates` has no `succeeds_template_id`. The R4.5 transfer copy (`applyTemplates`) records none.                                                                                                                                                                                                                                                                                                                           | No migration. Provenance is written to the append-only history and the audit: the successor's `CREATED` revision snapshot carries `copiedFromTemplateId`, the source's revision carries `movedToTemplateId`, and the `schedule.duties.moved` audit lists `{from, to}` template pairs. Duty provenance stays `succeeds_occurrence_id`. A column can be added later if a query needs it.                                                                                                                                       |
| R2  | **Duplicate materialization risk.** Activation materializes from `max(start_date, today)`, and skips only dates already taken **by the same template**. Moved duties are one-off successors (`template_id` NULL). A DRAFT copy starting at `fromDate` would therefore, when someone activates it later, re-create every moved date as a second duty. The R4.5 transfer copy has the same shape (recorded as a finding for the transfer, not changed here: out of scope). | The successor DRAFT starts **after the last date the source template had materialized** (`materialized_through + 1`), or after the cut-off if later. The dates up to `materialized_through` already exist as concrete duties, which move as successors. The recurrence (`anchor_date`, weekdays, interval) is unchanged, so the pattern is the same. No change to activation is needed, and no duplicate can arise when it is activated. When nothing remains after that date, no successor is created; the preview says so. |
| R3  | **Exceptions and cancellations.** A template's exceptions (`schedule_exceptions`) and cancelled dates exist only for materialized dates (an exception references an occurrence).                                                                                                                                                                                                                                                                                         | Covered by R2: the successor never covers a materialized date. Cancelled duties are not moved (status filter). Exceptions stay with the source template's history. No exception is lost or copied.                                                                                                                                                                                                                                                                                                                           |
| R4  | **Where the source template ends.** Duties dated on or after `fromDate` that have **started** are not moved (unchanged rule). An ACTIVE source template ending at `fromDate − 1` while one of its started duties is dated on or after `fromDate` would leave that duty outside its template's dates.                                                                                                                                                                     | The source's cut-off is `max(fromDate − 1, today)`. This mirrors `applyTemplates`, where a transfer cut-off is `today` and the copy starts `today + 1` at the earliest. Templates starting after the cut-off are cancelled; others are ended (an ACTIVE one becomes ENDED; a DRAFT one stays DRAFT with the new end date), exactly as in `applyTemplates`. Started duties on or after `fromDate` are listed in the preview as "not moved: started".                                                                          |
| R5  | **The destination's dates.** Trigger I6/I6T requires duties and DRAFT/ACTIVE templates to lie within their assignment. The baseline had no explicit check, so a successor outside the target would fail with a database error.                                                                                                                                                                                                                                           | A duty outside the destination's dates is a **blocker**: the preview lists it and the move is refused (`409 CONFLICT`, nothing written). The successor template is clipped to the destination's dates. Any remainder it cannot carry is listed in the preview under "not carried over" and bound into the token. Choosing to drop it is the confirmer's informed choice, not a silent loss.                                                                                                                                  |
| R6  | **Program and location constraints.** The destination may be in another program.                                                                                                                                                                                                                                                                                                                                                                                         | As in `applyTemplates` and `insertSuccessors`: the successor is in the destination's program, and the work location is kept only when the program is unchanged. The preview reports `workLocationCarried`.                                                                                                                                                                                                                                                                                                                   |
| R7  | **Preview fidelity.** The preview must report eligibility, overlap and safeguarding problems and the acknowledgements for successors that do not exist yet. Overlap authorization is per assignment pair, and the same-assignment rule changes when a duty moves. Re-implementing the evaluation for hypothetical duties would risk drift from the real move.                                                                                                            | The preview runs **the same move code** in a transaction under the same exclusive lock, records the outcome, and **always rolls back** (a sentinel error; the rolled-back transaction also discards its audit, publication and notification rows). It is non-mutating. Its cost is the same lock for the same duration as a move, which is recorded as a risk.                                                                                                                                                               |
| R8  | **Stale-preview check and idempotency.** The token must be checked against authoritative state under the locks, and replays must keep working.                                                                                                                                                                                                                                                                                                                           | `POST` takes a required `previewToken`. Inside the transaction, **after** the idempotency replay check, it runs the move and recomputes the token from the actual outcome before commit. A difference gives `409 MOVE_PREVIEW_STALE` and the whole transaction rolls back. A replay with the same key and body returns the stored result, and never re-checks a consumed token.                                                                                                                                              |
| R9  | **API shape.** The inputs (`toAssignmentId`, `fromDate`) fit in a query string.                                                                                                                                                                                                                                                                                                                                                                                          | `GET /schedules/assignments/:id/move-future-duties/preview?toAssignmentId=&fromDate=` (Owner-acceptable form). It is `Cache-Control: no-store`, like the other previews.                                                                                                                                                                                                                                                                                                                                                     |
| R10 | **D-4 scope.** "Relevant BLOCKING qualification records with unknown issue dates."                                                                                                                                                                                                                                                                                                                                                                                       | A record is relevant when it is an ACTIVE `person_qualification` with `issued_on` NULL, of a qualification type that an in-force BLOCKING requirement uses, and held by a Person with a current or future ACTIVE assignment to which that requirement applies. This uses the report's existing "applicable" definition. Activation is refused (`409 ISSUE_DATES_REQUIRED`) while any exist. Nothing is changed automatically, and no issue date becomes globally mandatory.                                                  |

### 0.5 The token (`mp1.`)

It is an HMAC-SHA-256 under a key derived with HKDF from the server secret (label `move-preview`). It covers:

- the caller's user id;
- the source and destination assignment ids and versions;
- `fromDate`, and the cut-off derived from today;
- each moved duty (id, version, revision, published revision);
- the started duties that are not moved, and the blockers;
- each affected template (id, version, action, new end date) and its successor's dates, location carry and the parts not carried over;
- the publication outcome: which originals publish, which successors publish, and which stay drafts with their reasons;
- the eligibility enforcement state and the eligibility findings of the successors;
- the undeliverable recipients.

Successor ids are random and are excluded; successors are keyed by their original. A change to any covered item between the preview and the submission is "material".

## 1. Work done

### 1.1 D-2: move future duties, with a preview, a token and templates

- **API:**
  - `GET /schedules/assignments/:id/move-future-duties/preview` (new). `POST …/move-future-duties` now requires `previewToken` and returns `templates`. See API-CONTRACTS, "Batch 3.8C as implemented".
- **Code:** in `workforce-impact.service.ts`, the move is now built from these parts:
  - `authorizeMove`: the locks and checks of the earlier move, unchanged;
  - `executeMove`: the plan, the blockers and the writes;
  - `planMoveTemplates` and `moveTemplates`: the template hand-over;
  - `moveToken`;
  - `previewMoveFutureDuties`: the same code, rolled back by a sentinel;
  - `successorPublication`: `publishableSuccessors` with reasons. The decision itself is unchanged.
- **Guarantees, each tested in `test/move-future-duties.int-spec.ts` (24 tests):**
  - The preview writes nothing (a fingerprint over duties, revisions, templates, template revisions, publications, notifications, audit and idempotency rows).
  - The token binds the caller, both assignments and versions, the dates, the duties with their versions and revisions, the started duties, the blockers, the template plan, the publication outcome and its reasons, eligibility and the undeliverable recipients.
  - Staleness is detected under the move's locks, including with deterministic barriers: a template change and a publication committed while the move waits for its locks. Nothing is changed by a stale move.
  - The same key replays, including two simultaneous requests and after the token is consumed.
  - A refusal after every write rolls back everything.
  - The DRAFT successor is never materialized, and a later activation creates no duplicate. The clock is advanced 40 days to show this.
  - DST, exceptions and cancellations, history, destination dates, permissions, R6 self-moves, age protection, coverage blockers, started duties, overlaps, eligibility (enforcement active on the scratch database), My Schedule (published only) and notifications.
- **Mutation check:** 8 mutants, all killed, and the sources restored:
  1. the token check removed: 6 tests fail;
  2. the successor ignores `materialized_through`: 3 tests fail;
  3. the token omits templates: 2 tests fail;
  4. the preview commits instead of rolling back: test 1 fails;
  5. the outside-destination blocker removed: 2 tests fail;
  6. the D-4 check removed: the activation test fails;
  7. templates not moved: 4 tests fail;
  8. self-moves allowed: test 10 fails.
- **Web:** the Move Future Duties dialog has two steps: choose, then review the server preview and confirm.
  - On `MOVE_PREVIEW_STALE` it says that nothing was moved, moves focus to that message, and offers "Review again".
  - Browser tests 7 and 7b (`coverage-schedule.e2e.ts`) cover the review, a stale review, the confirmation, the DRAFT successor, a blocked move, a phone width and axe.
- **Existing suites** now obtain a preview token before moving: `schedules-impact`, `coverage`, `eligibility-enforcement`, `notifications` and `schedules-overlaps`. Their assertions are unchanged.

### 1.2 D-4: activation preflight for unknown issue dates

- `EligibilityEnforcementService.unknownIssueDates` (read-only). Activation refuses `409 ISSUE_DATES_REQUIRED` with the records to correct. The classification report shows `issueDatesUnknown`.
- The test ("activation… then one-way") checks:
  - the refusal, the list and the remediation text;
  - that the record, the settings version and the state are unchanged;
  - that, after an ordinary qualification correction, activation succeeds.
- The suite's fixture now records an issue date by default, because synthetic qualifications had none. Tests that need an undated record pass `issuedOn: null`. The PP-L4 "undated after activation" test is unchanged. The issue-date rule itself (`MET_SQL`, `eligibility.ts`) is unchanged and applies to every tier.

### 1.3 D-6: the performance smoke as its own stage

- `scheduling-performance.int-spec.ts` was renamed `scheduling-performance.perf-spec.ts` and moved to `vitest.perf.config.ts`. Its thresholds and assertions are unchanged.
- **Scripts:**
  - `pnpm test:perf:smoke` runs the smoke;
  - `pnpm test:perf:s31` runs only the S31 acceptance run.
- **CI:** a dedicated step, "Scheduling performance smoke (dedicated stage)", runs after the integration tests. A failure still fails the job.
- **Local verification:** stage **10b** of the run script.

## 2. Reviews, verification and residuals

- **Reviews:** [`BATCH-3.8C-REVIEWS.md`](BATCH-3.8C-REVIEWS.md).
  - **Security:** no High or Medium findings. L1 fixed (the preview runs deferred checks). L2 recorded as P38C-L2.
  - **UX:** D1–D6 fixed.
- **Verification:** [`BATCH-3.8C-LOCAL-VERIFICATION.md`](BATCH-3.8C-LOCAL-VERIFICATION.md). Executable code `daf5266`. The full run, the doubled browser run and the dedicated S31 gate all pass. Five Next.js build-gate refusals are documented, each passing on retry.
- **Residuals:** P38C-L2, P38C-T1 and P38C-UX (OPEN-DECISIONS §19).

## 3. Final correction: P38C-T1 (Owner authorization of 2026-11-17)

### 3.1 The defect

- A program transfer's DRAFT template copy (R4.5; P32-13) started at `max(template start, today + 1, the new start date)`.
- When the transfer is resolved with `MOVE_WITH_ASSIGNMENT`, the template's materialized future duties move as one-off successors in the new program. Activating the copy later therefore either:
  - **was refused:** the moved one-offs overlap on the same assignment; or
  - **silently recreated** dates that had been individually cancelled (exceptions).

### 3.2 The correction

The correction is in `workforce-impact.service.ts`. There is no migration, no contract change and no new policy.

- **When the transfer moves the duties,** the copy starts the day after the source's `materialized_through`. The pure `afterMovedDuties` does this in `apply`, before `applyTemplates`, the counts and the resolution record.
  - "Moves the duties" means `transfer` is sent and `uncovered` is not. This is exactly the duty loop's own MOVE condition (review N1).
  - If nothing remains, no copy is made and the action is recorded as END or CANCEL.
- **When the transfer does not move them** (`uncovered: CANCEL/REASSIGN`, alone or together with `transfer`), the copy keeps the approved P32-13 dates. The duties were cancelled or reassigned, so nothing can be duplicated, and nothing is dropped (review M1).
- **Counting:** an empty copy range (the dates end first) is now counted and recorded as END or CANCEL, not as "copied".

**Unchanged:**

- the recurrence (anchor, weekdays, interval), the wall times and DST resolution at activation;
- history, provenance, exceptions and publication rules;
- the impact token, which still binds template `id:version` (every change to `materialized_through` bumps `version`);
- authorization, idempotency, atomicity and locks.

### 3.3 Evidence

- **`test/transfer-template-copy.int-spec.ts`:** 10 tests on a scratch database with a manual clock.
  1. A transfer with materialized future duties: the copy starts after the last materialized date, the duties move once, and activating the copy now creates 0 duties.
  2. Several templates at once: an open-ended materialized template, one fully materialized, a draft, and a later draft. Each is handled, and the counts are checked.
  3. Assignment date boundaries: no copy when every remaining date was materialized; a copy limited to the end date otherwise.
  4. Rollback: a refusal after the template writes (the acknowledgement is missing) changes nothing.
  5. `uncovered: CANCEL` (4b): the approved copy dates are kept, activation recreates the recurrence once, and nothing is duplicated.
  6. `transfer` and `uncovered` sent together (4c): nothing moves, and the copy keeps its approved dates.
  7. Idempotent replay (5).
  8. Concurrency: a template changed while the transfer waits for its locks gives a stale token (a deterministic barrier), and a fresh transfer then succeeds.
  9. Concurrency: a transfer racing the activation of a draft template, over 4 laps. There are no duplicates whichever request wins.
  10. With the clock advanced (7): a DST transition and an exception. Activated copies create only dates that were never materialized, at the same wall times, and the cancelled exception is not recreated.

  The suite passed three consecutive times.

- **Unit:** `src/scheduling/workforce-impact-copy.spec.ts` (4 tests) for the pure function.
- **Mutants on the final code (`b3156c7`): 4 of 4 killed:**
  1. no shift (6 tests fail);
  2. no demotion (2 fail);
  3. shift for every resolution (4b and 4c fail);
  4. `r.transfer` alone, without `!r.uncovered` (4c fails).

  The mutants run on the earlier forms (`de3157d`, `ca6eb6e`) were also all killed. Each time the sources were restored from a backup copy and checked with `cmp`.

- **Independent review** (BATCH-3.8C-REVIEWS §3): **accept**. M1 and N1 were found and fixed during the review. The remaining Low items are residuals (OPEN-DECISIONS §19).

### 3.4 Observations recorded for the Owner (not changed)

- **P38C-T2:** with `uncovered` present, the duty loop applies `uncovered` to every duty, including those affected only by the transfer. The contract comment says transfer-only duties use `MOVE_WITH_ASSIGNMENT`. If that behaviour is ever changed to follow the contract, the copy condition must change with it.
- **P38C-T3:** the workforce-impact preview shows only template counts. It does not show the copy dates, or that a template will not be copied. Showing them would be a contract addition.
- **I1:** dates in (today, `materialized_through`] that materialization skipped (for example, a work location that was unavailable on that date) are not carried by the copy after a MOVE transfer. The source template would not have created them either.
