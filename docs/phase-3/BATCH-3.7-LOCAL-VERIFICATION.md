# Phase 3, Batch 3.7 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item            | Value                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.7: coverage, overlaps, My Schedule, notifications and workforce-impact UI (frontend)                                                |
| Final code      | `6bcb96f` (re-review Low fixes)                                                                                                                      |
| Commit verified | **Run 2 on `5203ab6`: 15 of 15.** That commit is the final code plus documentation. Run 1 on `6bcb96f`: 14 of 15 (the known preview timing outlier). |
| Later commits   | Documentation only (`[skip ci]`)                                                                                                                     |
| Baseline        | `main` at `1f89f8e7c2bc226ddd1fbb6be1d3b2cde63a8c09` (Batch 3.6, rahilashraf/iok-hrms#34)                                                            |
| Date            | 2026-11-16                                                                                                                                           |
| Environment     | Linux container; Node.js 24; pnpm 10; PostgreSQL 17.11 in a disposable local container; non-superuser owner role                                     |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                        |
| Production      | **Not touched.** No deployment and no production migration. Safeguarding enforcement was not activated.                                              |

Batch 3.7 changes **no API, migration or contract code**: `git diff 1f89f8e HEAD -- apps/api packages` is empty. There are 40 migrations, none new.

## Before each run

Each run started with:

- no stale API, Next.js, Playwright or `prepare-db` processes;
- a clean tree (`dirty=0`);
- `DATABASE_URL` and `E2E_DATABASE_URL` pointing at local `*_test` databases;
- `CI=1`;
- the pressure sampler and the JSON reporter on.

## Run 2 (`checks-37r2`, on `5203ab6`): 15 of 15

| #   | Check                                  | Result                                                                              |
| --- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | Format (Prettier)                      | Pass                                                                                |
| 2   | Lint                                   | Pass                                                                                |
| 3   | Typecheck                              | Pass                                                                                |
| 4   | Unit                                   | **802/802**: contracts 155, web **128** (+12 in `coverage-impact.spec.ts`), API 519 |
| 5   | Prisma validate                        | Pass                                                                                |
| 6   | Fresh test database                    | Pass                                                                                |
| 7   | Migrate deploy                         | Pass (40 migrations, none new)                                                      |
| 8   | Drift                                  | No difference                                                                       |
| 9   | Migrate status                         | Up to date                                                                          |
| 10  | Integration                            | **1,133/1,133** in 96 files (911 s)                                                 |
| 11  | Build                                  | Pass                                                                                |
| 12  | Browser (Playwright, production build) | **154/154**, including the 11 new `coverage-schedule` tests                         |
| 13  | Dependency audit (`--prod`, high)      | No known vulnerabilities                                                            |
| 14  | Secrets (gitleaks)                     | 308 commits scanned, no leaks                                                       |
| 15  | Backup and restore rehearsal           | All 11 PASS lines                                                                   |

Performance in run 2:

| Measure                                                                 | p50    | p95    | Target            |
| ----------------------------------------------------------------------- | ------ | ------ | ----------------- |
| Program-month publication preview                                       | 661 ms | 737 ms | Suite limit 2.5 s |
| Publish with 1,200 coverage items                                       | 1.99 s | —      | ≤ 5 s             |
| Coverage board, program month (page of 200), used by the Coverage Board | 27 ms  | 60 ms  | —                 |
| Coverage candidates (page of 100), used by the picker                   | 88 ms  | 118 ms | —                 |
| `/me/schedule`, 4 weeks, used by My Schedule                            | 14 ms  | 34 ms  | —                 |

## Run 1 (`checks-37r1`, on `6bcb96f`): 14 of 15

- **Passed:** checks 1–9 and 11–15, with the same counts as run 2 (browser 154/154).
- **Check 10:** 1,132 of 1,133. `scheduling-performance.int-spec.ts` measured the program-month preview at **p95 3,534 ms** (p50 638 ms), above the 2.5 s limit. This is the known intermittent outlier, seen before in 3.4A (3,368 ms), Batch 3.6 run 1 (3,569 ms) and G7-1 (4,413 ms).
- **This batch does not touch that code path:** no API change.
- **Isolated with `PERF_SAMPLES=1`, three runs on the same code:** preview p95 **766, 810 and 754 ms**, all 14 tests passing each time.
- **The threshold was not changed.** Run 2 then passed.

## Batch 3.7 browser evidence (outside the 15 checks)

- `coverage-schedule.e2e.ts`: 11/11 after the review fixes, and again after the re-review fixes, together with `scheduling.e2e.ts` (24/24).
- **Intermittent, recorded honestly:** one earlier run of the full browser suite (before the re-review fixes) had **1 failure in 154**. The Batch 3.6 test `scheduling.e2e.ts` "19–21: the Publication Centre separates blocking problems from warnings" failed its final axe scan.
  - It passed alone, then **5 of 5** with `--repeat-each=5`, and in checks 12 of both runs above.
  - The violation's rule id was not kept: the rerun overwrote the report. It is most likely the transient loading-state contrast seen earlier in this batch (a busy button scanned mid-load), but that is not proven.
  - This is recorded as a known intermittent, not as fixed.
- Screenshots: `coverage.screenshots.capture.ts` 5/5, 16 PNGs regenerated on the final code.

## Known issues carried forward

- The intermittent program-month preview p95 outlier above (threshold unchanged; needs an owner decision if it recurs).
- The short Person-name suffix fixture issue in `test/support/work.ts` (not seen in these runs).
