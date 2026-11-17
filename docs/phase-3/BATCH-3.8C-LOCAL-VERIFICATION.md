# Phase 3, Batch 3.8C — Local Verification Report

**This is not GitHub CI.** Everything here ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item                     | Value                                                                                                                                                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch                    | Phase 3, Batch 3.8C: functional closeout (D-2, D-4, D-6) and the final correction P38C-T1                                                                                                                                                          |
| Baseline                 | `main` at `91936d3e6236a9a75036dbefc8b22352086d163e` (Batch 3.8, rahilashraf/iok-hrms#36)                                                                                                                                                          |
| Executable code verified | **`b3156c7`** (run 3 and S31 gate r2, after the P38C-T1 correction). Later commits change documentation only: `git diff b3156c7 HEAD -- apps packages scripts .github package.json` is empty. Before the correction: `daf5266` (run 2 and S31 r1). |
| Date                     | 2026-11-16/17                                                                                                                                                                                                                                      |
| Environment              | Linux container; Node.js 24; pnpm 10; PostgreSQL 17.11 in a disposable local container (4 vCPU); non-superuser owner role                                                                                                                          |
| Data                     | Synthetic only; disposable `*_test` and scratch databases                                                                                                                                                                                          |
| Production               | **Not touched.** No deployment and no production migration. Safeguarding enforcement was not activated (it was activated only inside scratch test databases).                                                                                      |
| Migrations               | 40, **none new**. Batch 3.8C changes no schema.                                                                                                                                                                                                    |

## The run script

The run script is the Batch 3.8 script (`checks-38r1`) with one addition. Under Owner decision D-6 there is a new dedicated stage, **10b**: `pnpm test:perf:smoke`. It runs the scheduling performance smoke, which moved out of check 10. Its thresholds and assertions are unchanged.

Before each run:

- no API, Next.js, Playwright or `prepare-db` processes were running;
- the tree was clean (`dirty=0`);
- `CI=1`.

## Run 3 (`checks-38c3`, on `b3156c7`): the final verification, after the P38C-T1 correction

| #   | Check                                                                         | Result                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–3 | Format, lint, typecheck                                                       | Pass                                                                                                                                                                                                                                                                                                                |
| 4   | Unit                                                                          | **808/808**: contracts 155, web 129, API 524 (+4: `workforce-impact-copy.spec.ts`)                                                                                                                                                                                                                                  |
| 5–9 | Prisma validate, fresh database, migrate (40, none new), drift (none), status | Pass                                                                                                                                                                                                                                                                                                                |
| 10  | Integration                                                                   | **1,186 passed, 0 failed, 1 skipped, of 1,187** in 99 files (669 s). New: `transfer-template-copy` (10). The skipped test is explained below.                                                                                                                                                                       |
| 10b | Performance smoke (dedicated stage, D-6)                                      | **14/14** (231 s). Program-month preview p50/p95 **616/694 ms** (limit 2.5 s).                                                                                                                                                                                                                                      |
| 11  | Build                                                                         | **Failed in the run:** the Next.js gate (refusal 6). **Retry 1: pass.**                                                                                                                                                                                                                                             |
| 12  | Browser                                                                       | **157/157**, 0 failed, 0 flaky, 0 skipped (404 s)                                                                                                                                                                                                                                                                   |
| 12b | Browser, second pass on the same database                                     | **Failed in the run:** the Next.js gate (refusal 7). After that: retry 1 hit the gate (refusal 8); **retry 2 ran 156/157**; retry 3 hit the gate (refusal 9); **retry 4 ran 156/157**; retry 5 hit the gate (refusal 10); **retry 6 ran 157/157**, 0 failed, 0 flaky, 0 skipped. The two single failures are below. |
| 13  | Dependency audit                                                              | Pass. 1 moderate (D-10)                                                                                                                                                                                                                                                                                             |
| 14  | Secrets                                                                       | 335 commits scanned, no leaks                                                                                                                                                                                                                                                                                       |
| 15  | Backup and restore rehearsal                                                  | All 11 PASS lines                                                                                                                                                                                                                                                                                                   |

**The skipped integration test.**

- **What:** `schedules-slot-protection-corrections` "RM3-C: a later JOINT holder duty in a started slot…". It has a time-of-day guard, unchanged since Batch 3.1B, that skips the test when its 3-hour slot would cross local midnight. Run 3 started at about 21:10 Toronto time.
- **Earlier runs:** it passed in run 2.
- **Relevance:** the correction does not touch slot code; `git diff daf5266 b3156c7` changes only the transfer copy and its tests.
- **Rerun after midnight:** see "The RM3-C rerun" below.

**The two single browser failures in 12b retries (test harness defects in untouched suites; residual P38C-T4).**

- **Retry 2: `workforce-documents.e2e.ts`, "uploads PDF, JPEG and PNG files…".** The list read returned 2 of 3 titles immediately after the third upload's success notice.
  - The e2e database held exactly one row for each of the three uploads, so nothing was lost and no duplicate was stored.
  - The read ran before the list refetched. `listedTitles` waits only for the table to appear, not for its rows.
- **Retry 4: `scheduling.e2e.ts` 19–21.** `getByLabel('To')` is a case-insensitive substring match. It also matched the undeliverable-recipients checkbox, whose name contains randomly generated synthetic names, so it fails only when a name contains "to".
- **Not fixed here.** Neither suite was changed in this batch, and the correction was narrowly scoped. Both have a test-only fix proposal: wait for the expected rows; use an exact label.

**S31 gate r2 (`b3156c7`, nothing else on the server).**

- **Result:** **10/10, exit 0, 406 s.**

| Measure (p50 / p95 ms)                 | Value         |
| -------------------------------------- | ------------- |
| Program week                           | 18 / 38       |
| Person 4 weeks                         | 7 / 10        |
| G7 preview, program 4 weeks            | 370 / 426     |
| G7 publish under locks                 | 1,105 / 1,209 |
| Coverage board, dense program          | 23 / 37       |
| `/me/schedule`                         | 12 / 17       |
| Expected segments, one Person, one day | 3 / 5         |
| Impact resolution                      | 129           |
| Published overlaps page (D-7)          | 2,005 / 2,063 |

- Every §16 target is met.
- **One fact differs from r1.** The END impact refusal reports `templates: 0` (r1: 2). This comes from the seed, not the code:
  - S31 gives 2 templates each to the first 750 assignments in id order and none to the last 50.
  - The refusal's holder is chosen by coverage count, with ties broken by a random uuid id.
  - Earlier runs also vary (`impactSuccessors` 6–8).
  - The END path is not affected by the correction: the demotion acts only on `*_AND_COPY` actions, and the shift runs only for MOVE transfers.

**The RM3-C rerun.** Passed. On `b3156c7`, at 00:10 Toronto time on 2026-11-17, `test/schedules-slot-protection-corrections.int-spec.ts` ran 9 tests: 9 passed, none skipped. RM3-C itself ("a later JOINT holder duty in a started slot is cancelled only as the organization exception") passed. Its skip in run 3 came from its existing time-of-day guard, not from a failure.

## Run 2 (`checks-38c2`, on `daf5266`): the verification before the P38C-T1 correction (preserved)

| #   | Check                                                    | Result                                                                                                                                                                                                           |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Format                                                   | Pass                                                                                                                                                                                                             |
| 2   | Lint                                                     | Pass                                                                                                                                                                                                             |
| 3   | Typecheck                                                | Pass                                                                                                                                                                                                             |
| 4   | Unit                                                     | **804/804**: contracts 155, web 129 (+1: the move labels test), API 520                                                                                                                                          |
| 5   | Prisma validate                                          | Pass                                                                                                                                                                                                             |
| 6   | Fresh test database                                      | Pass                                                                                                                                                                                                             |
| 7   | Migrate deploy                                           | Pass (40, none new)                                                                                                                                                                                              |
| 8   | Drift                                                    | No difference                                                                                                                                                                                                    |
| 9   | Migrate status                                           | Up to date                                                                                                                                                                                                       |
| 10  | Integration                                              | **1,177/1,177** in 98 files (710 s). The perf smoke is no longer included (D-6). New tests: `move-future-duties` (24) and the D-4 steps of the activation test.                                                  |
| 10b | **Performance smoke (dedicated stage, D-6)**             | **14/14** (249 s). Program-month publication preview p50/p95 **650/706 ms** (limit 2.5 s). Program week 19/55 ms; person 4 weeks 6/7 ms; dense program week 61/102 ms; daily 26-week materialization 160/172 ms. |
| 11  | Build                                                    | **Failed in the run** (exit 1, 13 s): the Next.js `SecurityFatalError` advisory gate (refusal 3). **Retry 1 on the same commit: pass.**                                                                          |
| 12  | Browser (Playwright, production build)                   | **157/157**, 0 failed, 0 flaky, 0 skipped (409 s). Includes the new 7 and 7b.                                                                                                                                    |
| 12b | Browser, second pass on the same database (rerun safety) | **Failed in the run** (exit 1, 15 s): the same gate in the suite's build step, before any test ran (refusal 4). Retry 1: the same gate (refusal 5). **Retry 2: 157/157**, 0 failed, 0 flaky, 0 skipped (411 s).  |
| 13  | Dependency audit (`--prod --audit-level high`)           | Pass. It reports **1 moderate**: Next.js GHSA-mfr8-8qww-v76h (D-10, unchanged).                                                                                                                                  |
| 14  | Secrets (gitleaks)                                       | 331 commits scanned, no leaks                                                                                                                                                                                    |
| 15  | Backup and restore rehearsal                             | All 11 PASS lines                                                                                                                                                                                                |

## S31: the dedicated, mandatory acceptance gate (D-6)

- **Command:** `pnpm --filter @iok/api test:perf:s31`, on its own scratch database at full volume, on `daf5266`. It ran after run 2, with nothing else on the server.
- **Result:** **10/10, exit 0**, 391 s. The seed is 995,858 duties and 1,019,739 revisions. Assertions and thresholds are unchanged.

| Measure (p50 / p95 ms)                                   | 3.8C          | 3.8 r5 (reference) | Target          |
| -------------------------------------------------------- | ------------- | ------------------ | --------------- |
| Program week calendar                                    | 19 / 44       | 18 / 41            | ≤ 250 / 600     |
| Person 4-week schedule                                   | 8 / 12        | 7 / 10             | ≤ 100 / 250     |
| G7 preview, program 4 weeks (20 programs)                | 356 / 421     | 356 / 393          | —               |
| G7 publish under locks, program 4 weeks                  | 1,079 / 1,168 | 1,071 / 1,199      | ≤ 5 s           |
| Coverage board, dense program, 2 weeks                   | 22 / 33       | 26 / 38            | ≤ 300 / 700     |
| `/me/schedule`, 4 weeks                                  | 12 / 17       | 14 / 22            | ≤ 100 / 250     |
| Expected segments, one Person, one day                   | 3 / 5         | 5 / 7              | ≤ 30 / 80       |
| Workforce impact resolution (one transaction)            | 161           | 183                | ≤ 5 s           |
| Published overlaps, organization week, page of 500 (D-7) | 2,084 / 2,173 | 2.0–2.2 s          | (D-7, deferred) |

- **Every §16 target is met.**
- **The overlaps page** is the known D-7 query shape. The Owner approved an optimization and deferred it to a dedicated correction; it is unchanged here.
- **Not covered:** S31 does not exercise move-future-duties at volume. The move and its preview touch one Person's future duties; S31 has no figure for them.

## Earlier runs and trials (preserved)

- **Run 1 (`checks-38c1`, on `f3bfd61`): stopped after check 2.**
  - Check 1 passed. Check 2 (lint) **failed**: an unsafe `any` assignment (`expect.any(String)`) in the new `move-future-duties.int-spec.ts`. This was a test-code defect, not a product defect.
  - The run was stopped deliberately so as not to spend about 45 minutes on a commit that had to change.
  - Fixed in `daf5266`: the assertion now compares against the actual successor id, a stronger assertion.
- **Perf-smoke trial (before run 1, `d2172a1`): failed, and disturbed.**
  - Result: 13/14. Program-month preview p95 **3,429 ms** (p50 693), against the 2.5 s limit.
  - It ran **concurrently with my own builds, integration tests and browser tests**, so it was disturbed. It is not used as evidence either way: it neither proves nor disproves an environmental cause.
  - The threshold is unchanged. In the undisturbed stage 10b of run 2 the same measure was 650/706 ms.

## Targeted runs (outside the checks)

| Run                                                                                                                                             | Result                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `move-future-duties.int-spec.ts`                                                                                                                | 24/24, three consecutive times (stability)                                                                                                                                                                                    |
| Suites that were changed (`schedules-impact`, `route-protection`, `coverage`, `eligibility-enforcement`, `notifications`, `schedules-overlaps`) | All passed after the token change. The first run of `eligibility-enforcement` failed as designed: D-4 refused activation over undated fixture qualifications. The fixtures were fixed, as described in BATCH-3.8C-NOTES §1.2. |
| Mutation checks                                                                                                                                 | 8/8 mutants killed; sources restored and the tree verified clean (BATCH-3.8C-NOTES §1.1)                                                                                                                                      |
| Browser tests 7 and 7b                                                                                                                          | 2/2, before and after the UX review fixes                                                                                                                                                                                     |

## The Next.js build gate (D-10): every refusal and retry in this batch (10 in total)

Each refusal was `SecurityFatalError` (GHSA-mfr8-8qww-v76h), raised at the end of `next build`, before any test. Each time, a retry with no change passed. The gate's instruction to upgrade was **not** followed: the upgrade is a separate pre-production item (D-10).

| #   | When (UTC)       | Where                              | Outcome of the next attempt                      |
| --- | ---------------- | ---------------------------------- | ------------------------------------------------ |
| 1   | 2026-11-16 23:24 | Targeted web build, before 7/7b    | Retry 1: pass                                    |
| 2   | 23:30            | Targeted web build, after UX fixes | Retry 1: pass                                    |
| 3   | 23:52            | Run 2, check 11                    | Retry 1: pass                                    |
| 4   | 23:59            | Run 2, check 12b (build step)      | Retry 1: refused again (5)                       |
| 5   | 2026-11-17 00:01 | Check 12b, retry 1                 | Retry 2: pass, 157/157                           |
| 6   | 03:21            | Run 3, check 11                    | Retry 1: pass                                    |
| 7   | 03:21            | Run 3, check 12b (build step)      | Retry 1: refused again (8)                       |
| 8   | 03:22            | Check 12b, retry 1                 | Retry 2 ran: 156/157 (harness defect; see run 3) |
| 9   | 03:29            | Check 12b, retry 3                 | Retry 4 ran: 156/157 (harness defect; see run 3) |
| 10  | 03:36            | Check 12b, retry 5                 | Retry 6: pass, 157/157                           |

## Known issues carried forward

- **The intermittent preview p95 outlier.** It was not seen in the dedicated stage. One disturbed trial showed it. The root cause is not proven, and the threshold is unchanged.
- **The Next.js build gate**, until the D-10 upgrade.
