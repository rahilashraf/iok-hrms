# Phase 3, Batch 3.8D: transfer resolution reconciliation and final functional acceptance preparation

**Authorization:** the Owner's "Execute Phase 3, Batch 3.8D" of 2026-11-17, with the clarifications on P38C-T5, P38C-T2 and the decision gate.

- **Baseline:** `main` at `71f40eccbb9b7fd009fc3ee02f9afd0bc9a14f23`. This is rahilashraf/iok-hrms#37, squash-merged. Its tree is identical to the 3.8C head `eaf000c`.
- **Branch:** `feature/phase-3-batch-3.8d-final-reconciliation`.

**Not done (restrictions):**

- no merge, deployment or production migration;
- safeguarding enforcement not activated, except inside disposable test databases;
- no GitHub Actions triggered by hand, and no branch deleted;
- no Phase 4 work, and no attendance, kiosks or payroll;
- no Next.js upgrade and no threshold change;
- no deferred enhancement;
- Phase 3 is **not** declared accepted.

## 0. Baseline verification and sources

- `origin/main` was `71f40ec`, and PR #37 is merged (`merged_at` 2026-11-17T14:06:25Z). The working tree was clean, and the branch was created from it.
- **Sources read:**
  - ARCHITECTURE R4.3–R4.7;
  - API-CONTRACTS §8, §9.1 and "Batch 3.2 as implemented";
  - OPEN-DECISIONS TR, SL, P32-13, §19;
  - the acceptance matrix and report;
  - the 3.8C notes and reviews;
  - the contract schema `packages/contracts/src/schedules.ts`;
  - `workforce-impact.service.ts`, `work.service.ts`, the web impact dialog (`schedule-impact.ts`, `schedule-impact.tsx`, `work-dialogs.tsx`);
  - the existing impact, coverage and transfer test suites.

## 1. Scope and outcome by workstream

| Workstream                                 | Outcome                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P38C-T2** (transfer resolution conflict) | Investigated, then **decided by the Owner: Option B** (2026-11-17). **Implemented and verified** in this batch (§7). Decision memo: [`BATCH-3.8D-T2-DECISION-MEMO.md`](BATCH-3.8D-T2-DECISION-MEMO.md) §10.                                                                                                |
| **P38C-T5** (regression coverage)          | **Done, tests only.** `apps/api/test/transfer-resolution-matrix.int-spec.ts` has 25 tests (§2).                                                                                                                                                                                                            |
| **P38C-T4** (browser-test reliability)     | **Done, test-only corrections** (§3).                                                                                                                                                                                                                                                                      |
| **Acceptance matrix**                      | Re-evaluated (§4). No classification changes; the counts stay **75 PASS, 19 PARTIAL, 2 NOT IMPLEMENTED, 0 FAIL**.                                                                                                                                                                                          |
| **Independent review**                     | **First review:** no Critical or High findings; F1–F3 (Medium) were the P38C-T2 question. **Option B reviews** (security and UX, two rounds each): F1–F3 are resolved; Sec N1 (Medium) and UX #1–#4 were fixed; no open finding of Medium or higher. See [`BATCH-3.8D-REVIEWS.md`](BATCH-3.8D-REVIEWS.md). |
| **Verification**                           | See [`BATCH-3.8D-LOCAL-VERIFICATION.md`](BATCH-3.8D-LOCAL-VERIFICATION.md).                                                                                                                                                                                                                                |

**Before the Owner's decision, the batch's executable changes were tests only.** After the decision, Option B changed the API routing (`workforce-impact.service.ts`), the web impact dialog and one Publication Centre focus handler (P38D-R6). The contract doc comment was clarified. **No schema, migration, permission or threshold changed.**

## 2. P38C-T5: the transfer resolution matrix

The tests run on a scratch database (`transferres`) with PostgreSQL 17 and the real API. Data is synthetic, and dates are relative to the run.

### 2.1 How the tests are labelled (the Owner's clarification 1)

- **[neutral]** marks an assertion that holds under both options of the P38C-T2 decision. These shapes send only one of `transfer` and `uncovered`, or have no transfer-only duties.
- **[T2: current]** marks an assertion that describes today's implementation. It is **not** evidence of approval. Each one names the Option B result beside it.
- Tests titled **"T2-dependent"** must be updated after the decision: A4, B3 and C5, plus 3.8C test 4c. The memo §8 lists what changes under each option.

### 2.2 The tests

| Group                         | Tests                       | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. `uncovered: REASSIGN`      | A1, A2, A3, A4 (T2), A5, A6 | Successors on the target in the old program, with templates copied from tomorrow. Activation duplicates nothing (A1). A target in the new program, or the changed assignment itself, is refused (A2). A target with an overlapping duty is refused and nothing changes (A3). Both fields sent (A4). With enforcement active in the scratch DB: an ineligible target is `NOT_ELIGIBLE` with nothing written, and an eligible one succeeds (A5). A moved duty whose holder fails a BLOCKING requirement in the destination stays a draft, while the original's cancellation is published (A6).                                                                                    |
| B. TRANSFER + START_LATER     | B1, B2, B3 (T2)             | MOVE alone is refused because the duties before the new start need `uncovered` (B1). `uncovered` CANCEL: published history is kept, the copy starts at the new start, and activation creates each later date once (B2). Both fields sent (B3).                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C. TRANSFER + END             | C1, C2, C3, C4, C5 (T2), C6 | END after the last materialized date: MOVE moves every duty once, and the copy is the untouched tail (C1). END equal to it: the action is demoted to END and no copy is made (C2). END before it: MOVE alone is refused (C3); with `uncovered` CANCEL the copy runs tomorrow to the end and recreates each date once (C4); both fields sent (C5). Templates with no remaining dates, or with dates outside the assignment (C6).                                                                                                                                                                                                                                                 |
| D. Preview and token          | D1–D7                       | The preview is read-only and deterministic, its counts are right, and its token equals the refusal's token (D1). The token is bound to the destination and to the full change set (D2). A mismatched version is a `409 CONFLICT` with nothing written (D3). A stale token after a new duty: `SCHEDULE_IMPACT_CHANGED` with a fresh token, which then succeeds (D4). A deterministic lock barrier with a concurrent duty change: stale, nothing written (D5). Idempotent replay, and the same key with another body is refused (D6). Publication: the published original's cancellation and successor go in one `IMPACT_RESOLUTION` publication, and a draft stays a draft (D7). |
| E. Activating transfer copies | E1, E2, E3                  | A two-week recurrence and the wall times are kept. Every recreated duty has the same instant as its original across the DST change. Activation creates drafts only and no publication (E1). Provenance: the copy's CREATED revision shares the resolution's correlation id and reason (E2). Authorization: a manager of the old program cannot activate the copy; a manager of the new program can (E3).                                                                                                                                                                                                                                                                        |

The 3.8C suite `transfer-template-copy.int-spec.ts` already covers the transfer-versus-activation race and DST with the clock advanced. Those tests are not duplicated here.

### 2.3 Evidence

- 25/25 in 3 consecutive runs, and 24/24 three times before A6 was added. The suite takes about 10 s.
- **Mutation checks** (temporary edits, restored and checked with `cmp`): all **7 of 7 killed**.

| Mutant                                          | Killed by |
| ----------------------------------------------- | --------- |
| M1: no P38C-T1 copy shift                       | C1, C2    |
| M2: no REASSIGN program check                   | A2        |
| M3: no REASSIGN eligibility check               | A5        |
| M4: token ignores the destination               | D2        |
| M5: no demotion when the copy window is empty   | C2        |
| M6: successors never published                  | D7        |
| M7: no eligibility hold on published successors | A6        |

- **The Option B prototype** (temporary; memo §7): only the four T2-dependent tests failed, each on its "[T2: current]" assertion. 108 of 112 tests in the five affected suites passed. This confirms the labels empirically.

### 2.4 Findings from writing the tests (recorded, not changed)

- **P38D-F1:**
  - Transfer copies record their provenance only through the shared correlation id and reason: the copy's revision, the source's revision and the resolution record. The resolution record lists the source templates, not the copy ids.
  - Moves (Batch 3.8C, P38C-1) record an explicit `copiedFromTemplateId` and `movedToTemplateId`.
  - Adding the explicit link to transfers would be a provenance addition, which needs approval.
  - **Low**; recorded as a residual.
- **P38D-F2:** activating a copy does not evaluate eligibility; publication does (S35). This is consistent with the design: activation creates drafts only. Recorded for clarity; no change.

## 3. P38C-T4: browser-test reliability (test-only)

| Suite                                                                          | Defect (as seen in 3.8C run 3)                                                                                                                           | Correction                                                                                                                              |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/e2e/workforce-documents.e2e.ts` ("uploads PDF, JPEG and PNG files…") | The list was read once, right after the third upload's success message and before the list had refetched. The database held all 3 rows.                  | The same read and the same expected titles, retried by `expect.poll` until it settles or times out. A missing or extra row still fails. |
| `apps/web/e2e/scheduling.e2e.ts` (Publication Centre steps, 15 places)         | `getByLabel('To')` is a substring match. It also matched the "Some people cannot see the notice" checkbox when that was shown (a strict-mode violation). | `getByLabel('To', { exact: true })`, and the same for `'From'`. The same fields are filled, and the assertions are unchanged.           |

No application behaviour changed. The stability evidence is in the verification report.

## 4. Acceptance matrix reconciliation (re-evaluated only where new evidence exists)

**Baseline:** the merged 3.8C matrix, 75 PASS, 19 PARTIAL, 2 NOT IMPLEMENTED, 0 FAIL.

**New evidence in this batch** touches the transfer and impact scenarios: SA43–SA46, SA72 and SA75.

- **SA46 and SA75** are PASS and stay PASS. The matrix strengthens them with REASSIGN, START_LATER and END combinations, preview integrity, and activation after transfer.
- **P38C-T2** concerns a request shape that their wording does not cover: a correction that both transfers and narrows the dates. It does not change their classification. It was listed as an open decision blocking formal functional acceptance until the Owner chose **Option B** (2026-11-17). It is now implemented and verified (§7), and no longer blocks.

No PARTIAL row gained evidence that closes its gap, so **no classification changes**. The numbering SA1–SA96 is unchanged.

### 4.1 Every remaining PARTIAL and NOT IMPLEMENTED row

The questions asked of each row:

- (1) Does the behaviour exist?
- (2) Is the test evidence sufficient?
- (3) Is the missing part an Owner-approved deferral?
- (4) Is the gap material to core scheduling correctness?
- (5) Does it block formal functional acceptance?
- (6) Does it belong to a pre-production gate instead?

| SA         | (1) Exists                                           | (2) Evidence                                                                                          | (3) Approved deferral               | (4) Material               | (5) Blocks acceptance | (6) Pre-production gate            |
| ---------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------- | --------------------- | ---------------------------------- |
| SA2        | Yes                                                  | Partial: `anchorDate` change through the API untested; recurrence math unit-tested                    | No                                  | Low                        | No                    | No                                 |
| SA24       | Segments yes; daily totals no                        | Segments tested                                                                                       | **Yes (D-1, Phase 4)**              | Attendance, not scheduling | No                    | No (Phase 4)                       |
| SA32       | Yes                                                  | Unit, contract, browser and organization-actor API; a program-scoped actor is not tested at API level | No                                  | Medium (privacy)           | No                    | Related: D-5 BUSY disclosure audit |
| SA34       | Yes                                                  | One fixed world                                                                                       | No                                  | Low                        | No                    | No                                 |
| SA40       | Yes                                                  | 30/31-day boundary unit-only                                                                          | No                                  | Low                        | No                    | No                                 |
| SA42       | Yes                                                  | One-off overlap rule and `ONE_OFF` audit not asserted                                                 | No                                  | Low                        | No                    | No                                 |
| SA51       | Yes                                                  | A substitute releasing their own cover not separately tested (shared R6 guard tested)                 | No                                  | Medium (R6)                | No                    | No                                 |
| SA52       | Yes                                                  | Revocation during a publish not raced (eligibility rechecks are)                                      | No                                  | Low                        | No                    | No                                 |
| SA67 (r3)  | Yes                                                  | Stress has no cover or release steps                                                                  | No                                  | Low                        | No                    | No                                 |
| SA76       | Yes (exclusive lock)                                 | Two resolutions sharing a substitute not raced                                                        | No                                  | Medium                     | No                    | No                                 |
| SA79       | Publication Centre message yes; home-page warning no | `false` branch tested                                                                                 | **Yes (D-9, next UI enhancement)**  | Low                        | No                    | No                                 |
| SA81       | Yes                                                  | I9 at 100 laps; same assignment twice in a JOINT slot not raced                                       | No                                  | Low                        | No                    | No                                 |
| SA84       | Yes                                                  | Only duty versus assignment end raced                                                                 | No                                  | Medium                     | No                    | No                                 |
| SA85       | Yes                                                  | Stress has no coverage operations                                                                     | No                                  | Low                        | No                    | No                                 |
| SA86       | API yes; report UI no                                | Tested at API level                                                                                   | **Yes (D-G13 Option A)**            | Safeguarding operation     | No                    | **Yes: before activation**         |
| SA88       | Code and id yes; explanatory message no              | Tested                                                                                                | **Yes (D-8, before activation)**    | Safeguarding operation     | No                    | **Yes: before activation**         |
| SA90       | Yes                                                  | One-person world                                                                                      | No                                  | Low                        | No                    | No                                 |
| SA93       | Yes                                                  | Some per-congregation independence not asserted                                                       | No                                  | Medium (Salah)             | No                    | No                                 |
| SA94       | Yes                                                  | Covering one JOINT holder leaving the other untouched not asserted                                    | No                                  | Medium (Salah)             | No                    | No                                 |
| SA61, SA62 | No                                                   | —                                                                                                     | **Yes (D-3, duty groups deferred)** | Co-teaching only           | No                    | No                                 |

**Reading:**

- None of the PARTIAL rows is a defect: each names test depth, an approved deferral or a pre-activation item.
- None is reclassified as PASS.
- The deferred rows (SA24, SA61, SA62) and the unbuilt parts of SA79, SA86 and SA88 stay as they are.

## 5. Final Owner acceptance register (proposed; not approved)

| Group                                            | Items                                                                                                                                                                                                                                          | Status                                                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **Complete**                                     | 75 PASS scenarios                                                                                                                                                                                                                              | Evidence in the matrix, re-executed in this batch's final run |
| **Approved deferrals**                           | SA24 totals (D-1, Phase 4); SA61, SA62 duty groups (D-3); SA79 home-page warning (D-9); SA86 report UI (D-G13 Option A); SA88 explanatory message (D-8)                                                                                        | Deferred by Owner decision; not PASS                          |
| **Accepted test-depth residuals (non-blocking)** | SA2, SA32, SA34, SA40, SA42, SA51, SA52, SA67, SA76, SA81, SA84, SA85, SA90, SA93, SA94                                                                                                                                                        | Behaviour exists; the residual is the depth of evidence       |
| **Decided and implemented**                      | **P38C-T2 = Option B**                                                                                                                                                                                                                         | Owner approval 2026-11-17; implemented and verified (§7)      |
| **Other open, non-blocking items**               | P38C-T3 (copy dates in the preview), P38C-UX, P38D-F1 (transfer copy provenance link), P38D-R1 to R5 (review findings F4–F8; see the reviews), P38D-R7, P38D-R8 (Option B review residuals; P38D-R1, R4 and R6 are resolved, R2 and R5 partly) | Need approval to implement                                    |

## 6. Production readiness (separate from functional acceptance)

These must be done before production. None is in this batch's scope.

- **Security and privacy:**
  - **F8**: separate the application and migration database roles;
  - **F3**: final privacy sign-off;
  - **D-5**: audit cross-program BUSY disclosures;
  - **P38C-L2**: per-route rate limiting of the previews;
  - the existing scheduling security residuals.
- **Safeguarding, before activation:**
  - **D-G13**: the safeguarding administration screens;
  - **D-8**: the unclassified-requirement explanation;
  - **D-4**: the issue-date preflight. It is implemented; its operator remediation is still to be run.
- **Performance:** **D-7**, the overlap-query optimization.
- **Dependency:** **D-10**, the patched Next.js upgrade. The build gate keeps refusing intermittently (see the verification report).
- **Operations:**
  - the outstanding operator procedures in the deployment, backup and security-operations runbooks;
  - Railway deployment;
  - secrets provisioning.

## 7. P38C-T2 = Option B: implementation (Owner approval of 2026-11-17)

**API** (`apps/api/src/scheduling/workforce-impact.service.ts`): one routing rule, `WorkforceImpactService.route`, is used by `assertComplete`, `assertTargets`, the duty loop and the template-copy condition. Its effects:

- **Duties outside the new dates** use their coverage field.
- **Duties affected only by the transfer**, when `transfer` is sent, move with the assignment; slot duties use `slotDuties`, which is now required whenever they move.
- **Refusals, under the Owner's "no silent override" rule:**
  - with `transfer`, any field that would resolve no duty is refused with `400`;
  - `slotDuties` without `transfer` is refused.
- **Covered transfer-only duties without `transfer`** need only their coverage field (review F4).
- **REASSIGN targets** are checked only against the duties that field resolves (F7).
- **Cancellation categories** are set per duty: `PROGRAM_CHANGE` for transfer-only duties, `ASSIGNMENT_ENDED` for duties outside the dates (F8).
- **The P38C-T1 copy shift** applies whenever `transfer` is sent.

**Web:**

- `impactGroups` groups the previewed duties by id the way the API routes them, leaving out duties whose cancellation is already pending.
- The dialog offers Move for the transfer-only duties and a separate cancel or reassign choice for the duties outside the new dates.
- Each preview line and legend names its duties and how many there are, and a status line announces the narrower choices.
- A "not used" refusal removes that choice instead of forcing it.
- Failed or loading previews cannot produce a request the API refuses.

**Publication Centre (P38D-R6):** the stale-preview explanation is focused in an effect after it renders.

**Tests:**

- `transfer-resolution-matrix.int-spec.ts`: A4, B3 and C5 rewritten, A4b added (26 tests).
- `transfer-template-copy.int-spec.ts`: 4c rewritten.
- New `transfer-resolution-option-b.int-spec.ts` (11): partly and fully covered duties, unused coverage fields, slot duties, overlap refusal, publication and notifications with history, idempotency, a lock-barrier stale preview, cross-program authorization, eligibility, pending cancellations.
- `route` unit tests.
- 9 web unit tests.
- Browser 22b (a combined transfer and end through the dialog, with the status line, focus after a missing choice, and axe).
- Browser P38D-R6: deterministic; a synchronous animation frame. It fails against the previous code, verified with a successful build.

**Mutation checks:** 8 of 8 Option B mutants killed (N1–N8 in the verification report), plus the R6 browser mutant.

**Not changed:** published history (original revisions immutable; tests O6 and B2), authorization, eligibility, overlap and safeguarding rules, the impact token, idempotency and locks. No migration and no permission.
