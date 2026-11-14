# Phase 3, Batch 3.4B — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item            | Value                                                                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.4B: supply coverage (backend, database, API contracts)                                                                                                                 |
| Commit verified | **Run 5 on `c4b6430`**, a documentation-only commit whose `apps` and `packages` are identical to **`f052b95`, the final code** (product and tests). Earlier: run 4 on `c2728cb` (15/15) |
| Later commits   | Documentation only (`[skip ci]`); listed in the PR                                                                                                                                      |
| Baseline        | `main` at `815a013effb807dca0f98fce890176a68de6d34e` (Batch 3.4A, PR #31), confirmed before work began                                                                                  |
| Date            | 2026-11-13                                                                                                                                                                              |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** in a disposable local container; non-superuser owner role                                                                    |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                           |
| Production      | **Not touched.** No Railway access, no deployment, no production migration, enforcement not activated anywhere but scratch test databases                                               |

**The test-only `deadlock_timeout` (3.4A Option A) is unchanged.** It is still 100 ms on the disposable test container and on race sessions only; the coverage races use the same `connectForRaces` helper. Nothing broadened it.

## Before each run

- no stale API, Next.js, Playwright or `prepare-db` processes;
- a clean tree (`dirty=0`);
- `DATABASE_URL` and `E2E_DATABASE_URL` on local `*_test` databases only;
- `CI=1`;
- the pressure sampler and the JSON reporter on.

## 15-check runs

### Run 1 (`checks-34b1`, on `c42cfa0`): 14 of 15; check 10 had 2 failures

Checks 1–9 and 11–15 passed. **Check 10:** 1,090 passed, **2 failed**, 0 skipped (1,092 tests, 94 files).

1. **`phase2-acceptance` A18 (a real pin miss, fixed).** A18 asserts that no payroll or compensation table, column, enum or permission exists before its phase. 3.4B adds the S15 coverage pay-arrangement enum and the `schedules.read_coverage_terms` permission, which store the **category** of payment only (no amount, rate or payroll value; P34B-11). The pin was updated to allow exactly those two named items (`0371cae`, `e660946`); every other A18 assertion is unchanged. `0371cae` was committed while A18 still failed on the permission list; a run on it (`checks-34b2`) was stopped after check 3 and is not counted.
2. **`schedules-publication-concurrency`, "publish vs assignment end with a resolution"** got `409` in its setup. It is a **pre-existing test-data collision**, not a coverage defect:
   - the setup creates a person whose name suffix comes from the short `letters()` helper, and the Phase 2 duplicate rule refuses an exact `name_key` match (`409 POSSIBLE_DUPLICATE`);
   - it is the same mechanism recorded for `work.int-spec.ts` A6 in the 3.4A report;
   - the file (6 tests) passed in the partial check 10 of run 3 and in run 4.
   - **It was not rerun away:** it is recorded here and in the residuals; fixing the shared fixture's entropy is outside this authorization (recommended follow-up).

### Run 2 (`checks-34b2`, on `0371cae`): stopped after check 3, not counted

### Run 3 (`checks-34b3`, on `e660946`): stopped at check 10 after a check 4 failure

**Check 4 (unit) failed:** 1 of 515 API unit tests, `eligibility.spec.ts` "discloses only the requirement, its classification and the outcome", a **3.4A test that 3.4B does not touch**.

- **Cause (a test defect):** the test builds a random 12-hex-digit requirement id, then asserts the serialized findings do not match `/c1|d1|UNVERIFIED|qualificationId/` (S28: no qualification or verification ids are disclosed). The random id was `…1544c34a41d1`, which contains `d1`. A random id contains `c1` or `d1` about 8% of the time.
- **Not a disclosure:** the received findings were exactly the six disclosed fields.
- **Fix (`c2728cb`, test only):** that requirement gets a fixed id that cannot match. **The assertion is unchanged.** The file passed 5 consecutive runs.
- The same hazard was searched for in the other specs: only `mfa-login` combines `Math.random` with a negative match, and its random values are decimal digits, which cannot match its patterns.
- Because the code changed, run 3 was stopped (both runs would have shared the test databases) and all 15 checks were rerun.

### Run 4 (`checks-34b4`, on `c2728cb`): ✅ 15 of 15

| #   | Check                   | Exit | Duration | Result                                                     |
| --- | ----------------------- | ---- | -------- | ---------------------------------------------------------- |
| 1   | Formatting              | 0    | 13 s     | Clean                                                      |
| 2   | Linting                 | 0    | 50 s     | No errors, no warnings                                     |
| 3   | Typechecking            | 0    | 17 s     | All packages                                               |
| 4   | Unit tests              | 0    | 10 s     | contracts 151/151, web 102/102, API 515/515                |
| 5   | Prisma validate         | 0    | 2 s      | Valid                                                      |
| 6   | Fresh database          | 0    | 0 s      | Dropped and recreated                                      |
| 7   | Migrations              | 0    | 2 s      | Applied, including the two 3.4B migrations                 |
| 8   | Drift                   | 0    | 1 s      | No difference                                              |
| 9   | Migration status        | 0    | 1 s      | Up to date                                                 |
| 10  | API integration         | 0    | 848 s    | **1,092/1,092** tests in **94/94** files, **none skipped** |
| 11  | Production builds       | 0    | 14 s     | All three                                                  |
| 12  | Browser + accessibility | 0    | 362 s    | **130/130** (`CI=1`; servers started by Playwright)        |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                   |
| 14  | Secret scan (gitleaks)  | 0    | 1 s      | 269 commits; no leaks                                      |
| 15  | Backup and restore      | 0    | 8 s      | All PASS                                                   |

**Superseded by run 5:** the focused security re-review (below) found two defects, so product code changed after run 4.

### Product change after run 4: re-review fixes (`f052b95`)

- **L4 incomplete:** the board cursor accepted dates that do not exist (`2026-02-30`) and 36-dash "UUIDs". The candidates' name cursor accepted NUL. PostgreSQL rejects all three, so each was a likely `500`. **Fix:** an ISO round trip, year ≥ 0001, a strict UUID pattern, and a bounded, NUL-free name.
- **L2 aggravation:** discarding a duty cancellation that had cascaded to published coverage left the cascade pending on a live duty. **Fix:** `discard-change` refuses that case (`409`).
- **Tests added** to `coverage.int-spec.ts`, which stays at 32 tests because the new assertions extend existing tests:
  - six crafted cursors, with a well-formed control;
  - the SA43 discard refusal;
  - the SA35 direct-SQL published-branch assertion (C16, below).
- **A test defect found while doing this:** the first version of the candidates-cursor assertions was **vacuous**. `s.ok` returns the HTTP response, not its body, so `first.id` was `undefined`, and every call got `400` for the malformed path, not for the cursor. Mutant E4 survived and exposed it. The test now uses the body's id, includes a `200` control, and checks that each `400` names `cursor`. E4 is now killed.
- **Targeted re-runs before run 5:** coverage 32/32; coverage + `schedules-publication` (3.2 discard tests) 49/49; lint, typecheck and format clean.

### Run 5 (`checks-34b5`, on `c4b6430` = code `f052b95`, the final code)

✅ **15 of 15.** Clean tree (`dirty=0`), `CI=1`, no stale servers, `*_test` databases only, test-only `deadlock_timeout` 100 ms on race sessions.

| #   | Check                   | Exit | Duration | Result                                                                    |
| --- | ----------------------- | ---- | -------- | ------------------------------------------------------------------------- |
| 1   | Formatting              | 0    | 13 s     | Clean                                                                     |
| 2   | Linting                 | 0    | 40 s     | No errors, no warnings                                                    |
| 3   | Typechecking            | 0    | 15 s     | All packages                                                              |
| 4   | Unit tests              | 0    | 12 s     | contracts 151/151, web 102/102, API 515/515                               |
| 5   | Prisma validate         | 0    | 1 s      | Valid                                                                     |
| 6   | Fresh database          | 0    | 0 s      | Dropped and recreated                                                     |
| 7   | Migrations              | 0    | 2 s      | Applied, including the two 3.4B migrations                                |
| 8   | Drift                   | 0    | 2 s      | No difference                                                             |
| 9   | Migration status        | 0    | 1 s      | Up to date                                                                |
| 10  | API integration         | 0    | 865 s    | **1,092/1,092** tests in **94/94** files, **0 failed, 0 skipped, 0 todo** |
| 11  | Production builds       | 0    | 14 s     | All three                                                                 |
| 12  | Browser + accessibility | 0    | 355 s    | **130/130** (`CI=1`; servers started by Playwright)                       |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                                  |
| 14  | Secret scan (gitleaks)  | 0    | 1 s      | 273 commits; no leaks                                                     |
| 15  | Backup and restore      | 0    | 8 s      | All 11 PASS                                                               |

**This is the final verification.** Commits after `c4b6430` are documentation only (`[skip ci]`).

## Targeted suites

| Suite                                                      | Result                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `coverage.int-spec.ts` (scratch database, 32 tests)        | 32/32, repeatedly during development and in every full run |
| `eligibility.int-spec.ts` (3.4A, regression)               | 26/26                                                      |
| Coverage + eligibility after the security-review fixes     | 58/58                                                      |
| Unit: `coverage-intervals`, `coverage-substitute`, planner | Included in check 4                                        |
| Contracts: `coverage.spec.ts`, `schedules.spec.ts`         | Included in check 4                                        |

## Concurrency (deterministic barriers, no sleeps)

Each race holds a lock on a raw connection (`connectForRaces`), starts the request, and waits until `pg_locks` shows it **waiting** (`wait_event_type = 'Lock'`) before releasing. Lap counts were not reduced.

| Race                                                                   | Laps         | Outcome required                                                            |
| ---------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------- |
| SA54: two managers cover the same interval                             | 6            | Exactly one succeeds; the other `409` (I4); invariant view empty            |
| A coverage release racing a publication                                | 5            | One of the two serial orders                                                |
| Release racing publication, both orders, on the holder's Person lock   | 3 each order | Serial outcome each way; the request is never left half-released            |
| Substitute assignment ending while a publication confirms its coverage | Both orders  | Serialized by the access lock; no confirmed coverage on an ended assignment |

## Mutation testing (24 original mutants: 23 killed, C16 equivalent; plus 5 added in the final round, all killed)

Mutants were applied one at a time to a scratch copy, the targeted suites were run, and the tree was restored.

| ID      | Mutant                                                                  | Result                                      |
| ------- | ----------------------------------------------------------------------- | ------------------------------------------- |
| C1      | Structural refusals ignored at creation/staging                         | Killed (SA39, SA40, SA41)                   |
| C2      | Publication does not re-evaluate substitutes' blocking requirements     | Killed (SA40/SA68)                          |
| C3      | R6: holder may release their own request                                | Killed (R6)                                 |
| C4      | Publication involvement ignores the substitute                          | Killed (R6)                                 |
| C5      | Snapshot drops the acknowledgement reason                               | Killed (S13 tier 3)                         |
| C6      | Board shows `EXPLORING` to readers without working access               | Killed (board)                              |
| C7      | S15 pay arrangement never withheld                                      | Killed (S15/minors)                         |
| C8      | Minor substitutes always named                                          | Killed (S15/minors)                         |
| C9      | Coverage left out of the publication overlap gate (I7)                  | Killed (atomic publication, Q3)             |
| C10     | Impact: every duty treated as H1                                        | Killed (SA71/SA72, SA72/SA75)               |
| C11     | Impact token ignores coverage versions (SA73)                           | Killed (SA45/SA73 and its race)             |
| C12     | Projection does not release the holder                                  | Killed (7 tests)                            |
| C13     | Duty cancellation does not cascade (SA43)                               | Killed (SA43)                               |
| C14     | Q4 violated: coverage release published at once                         | Killed (SA92 and both release races)        |
| C15     | Position suitability not warned                                         | Killed (S13 tier 3)                         |
| **C16** | Publication confirms `DRAFT` coverage without its request `RELEASED`    | **Survived: equivalent** (below)            |
| C17     | Stage does not require a `RELEASED` request                             | Killed after a test was strengthened (SA91) |
| C18     | Reinstatement allowed while confirmed coverage remains (API check)      | Killed after a test was strengthened (SA92) |
| D1      | I3 exclusion on live requests removed                                   | Killed (15 tests)                           |
| D2      | Not-the-holder `CHECK` removed                                          | Killed (SA41)                               |
| D3      | Volunteer-for-paid trigger check removed                                | Killed (SA41)                               |
| D4      | `CONFIRMED`/`DRAFT` without a `RELEASED` request allowed (commit check) | Killed (15 tests)                           |
| D5      | I3 containment on the duty removed                                      | Killed (16 tests)                           |
| D6      | Snapshot immutability removed                                           | Killed (S13 tier 3)                         |

- **C16 is not counted as killed. It is an equivalent mutant through the API, and the database independently enforces the invariant it would weaken.** We do not claim 24/24.
  1. **The mutated condition:** `PublicationService.coverageGate` (`publication.service.ts:325–337`) emits `COVERAGE_REQUIREMENT_NOT_RELEASED` for each `DRAFT` coverage being confirmed whose request is neither `RELEASED` in this publication nor already published `RELEASED`. The mutant iterates over an empty slice, so the problem is never emitted.
  2. **Why the API cannot reach it:**
     - **(a)** The working state never holds a `DRAFT` coverage on a request that is not `RELEASED`. The deferred `coverage_assignment_commit_check` and `coverage_requirement_coverage_check` refuse that at commit (D4 is killed). Stage also refuses it (C17 is killed), and so does a request's withdrawal or cancellation while coverage remains (C18 is killed).
     - **(b)** A request and its coverage share the unit key `occurrence:<duty>` (`publication-plan.ts:76–86`). A unit publishes all-or-nothing: units with any withheld member are dropped (`publication-plan.ts:96`).
     - So the request of a confirming coverage is either in the same publication (working `RELEASED` by (a)), or not pending. A request that is not pending is not in the pending query (`publication.service.ts:273`), which means its published revision equals its working revision. The CREV/CPUB invariants make the published state equal that revision, so it is published `RELEASED`.
     - In both cases the `NOT (…)` predicate is false and the loop body never runs.
  3. **Direct database writes cannot reach it either.** A direct SQL write that confirms or publishes coverage without a `RELEASED` request (working or published) is refused at commit by the same trigger: `(published_status = 'CONFIRMED' AND published_release_state IS DISTINCT FROM 'RELEASED')`, error `coverage_not_released`. It is also listed in the invariant view (CPUB row). The database-invariant test covers the **working** branch by direct SQL (`DRAFT` on an `EXPLORING` request). The **published** branch was not tested on its own: D4 removed both branches together and was killed through the working one. **SA35 now tests the request-side published branch directly** (the final acceptance review confirmed the assertion is genuine; the coverage-side published branch of `coverage_assignment_commit_check` has no direct test, Low): the request's published state is moved off `RELEASED` while its coverage is published `CONFIRMED`, with only that constraint trigger made immediate, and the database refuses it with `coverage_not_released`. **Mutant D7** (the published branch removed from both checks) is killed by it.
  4. **The database enforces the invariant independently:** D4 (that check removed) is killed by 15 tests.
  5. **Conclusion: C16 is an equivalent mutant through the API, guarding a defensive layer.** If the gate's branch ever fired, it would turn a database `check_violation` at commit into a clean, itemized `409` problem. Removing it changes no observable behaviour today. The security invariant it fronts, that published confirmation needs a published release, is **independently enforced and now tested** (SA35, D7). No test reaches the gate branch itself, because that would need a crafted publication plan that bypasses (a) and (b).
- C3, C10 and C11 first failed to compile (unused variables) and were rewritten as behavioural mutants; the kills above are the rewritten forms.
- C17 and C18 first survived. The tests SA91 and SA92 were strengthened to drive the API path directly (not only the database check), and both are now killed.

**Added in the final round** (`/tmp` runners; same procedure: one mutant, the coverage suite on a scratch database, the file restored):

| ID  | Mutant                                                                            | Result                                                   |
| --- | --------------------------------------------------------------------------------- | -------------------------------------------------------- |
| D7  | Published branch of R12.2 removed from both database checks (working branch kept) | Killed (SA35 direct-SQL assertion, added for C16)        |
| E1  | Cursor ISO round trip removed                                                     | Killed                                                   |
| E2  | Strict UUID pattern replaced by the old lenient one                               | Killed                                                   |
| E3  | Discard of a cascaded cancellation allowed                                        | Killed (SA43)                                            |
| E4  | Name cursor accepts NUL                                                           | Killed only after the vacuous test was corrected (above) |

## Performance (S31)

See [`../perf/phase-3-3.4b.md`](../perf/phase-3-3.4b.md). Thresholds were not changed.

- Board p95 58 ms; candidates p95 131 ms; preview with coverage p95 432 ms; **publish with 1,200 coverage items 1.23 s** (≤ 5 s); projection p95 28 ms.
- **A real cost was found and fixed:** the first publication with coverage took 5.0 s, then 10.3 s after batching; the time was in commit-time trigger `coverage_substitute_free`, replaced with two row-local, index-probing checks with the same I5 semantics.
- `track_functions = 'pl'` was set **temporarily on the disposable container only** to find that cost, then reset (`RESET`; `SHOW track_functions` = `none`).
- The 3.2 preview p95 outlier (4,147 ms in the first run; 606–708 ms on every sample of the instrumented rerun) is the pre-existing intermittent checkpoint-I/O outlier from 3.4A and stays a residual.

## Security review

See [`BATCH-3.4B-SECURITY-REVIEW.md`](BATCH-3.4B-SECURITY-REVIEW.md): no Critical or High; M1, M2, L1, L3, L4 and L6 fixed in `24c1ee1` with regression tests; L2 documented; L5 already enforced.

## Migrations

- Two new additive migrations: `20261123120000_coverage_enums` and `20261123130000_supply_coverage`.
- **No already-applied migration was modified.** The 3.4B migration was edited locally before it was ever shared or pushed; the local test databases were recreated so their checksums match.
- Check 8 (drift) passed: the Prisma schema matches the migrations exactly.

## Final acceptance round (2026-11-14): previous verification still valid

The final acceptance review was **read-only**. This round changed **documentation only**: the Owner approvals of P34B-1 to P34B-20, the P34B-11 and P34B-13 clarifications, the review findings and wording corrections.

**No product code, migration, test code or test configuration changed**, so run 5 (**15/15 on code `f052b95`**, verified at `c4b6430`) remains the final verification. It was not repeated.

Low test gaps were recorded, not filled, because filling them would require a fresh full verification:

- the coverage-side published branch;
- SA43 variants (partial or multiple substitutes, pre-staged release or withdrawal);
- pay withheld for another creator's coverage.
