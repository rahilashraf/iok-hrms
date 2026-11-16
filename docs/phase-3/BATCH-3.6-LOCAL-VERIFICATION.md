# Phase 3, Batch 3.6 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item            | Value                                                                                                                                                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.6: scheduling calendar, templates, timetables and Publication Centre (frontend)                                                                                                                                                                                   |
| Commit verified | **Final (G7 correction): run G7-2 on `0f228f7`, the final code: 15 of 15.** Run G7-1 on the same commit: 14 of 15 (the known preview timing outlier). Earlier, before G7: run 2 on `acd24e2` (code identical to `ff95ee5`) passed 15 of 15, and run 1 on `ff95ee5` passed 14 of 15 |
| Later commits   | Documentation only (`[skip ci]`)                                                                                                                                                                                                                                                   |
| Baseline        | `main` at `13c7d8942d8935b7f85751fd434acbd07a201111` (Batch 3.5, rahilashraf/iok-hrms#33)                                                                                                                                                                                          |
| Date            | 2026-11-16                                                                                                                                                                                                                                                                         |
| Environment     | Linux container; Node.js 24; pnpm 10; PostgreSQL 17.11 in a disposable local container; non-superuser owner role                                                                                                                                                                   |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                                                                                                      |
| Production      | **Not touched.** No deployment, no production migration, safeguarding enforcement not activated                                                                                                                                                                                    |

The original Batch 3.6 (`ff95ee5`) changed no API, migration or contract code. **The G7 correction (`15aa43b`, `0f228f7`) changes the API and the contracts** (the publication preview token and the `PUBLICATION_PREVIEW_STALE` code). It adds no migration and no permission.

## Before each run

No stale API, Next.js, Playwright or `prepare-db` processes; clean tree (`dirty=0`); `DATABASE_URL` and `E2E_DATABASE_URL` on local `*_test` databases; `CI=1`; pressure sampler and JSON reporter on.

## G7 correction: final verification (2026-11-16)

### Run G7-2 (`checks-36g7r2`, on `0f228f7`, the final code): 15 of 15

| #   | Check                                                                             | Result                                                                                              |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | Format                                                                            | Pass                                                                                                |
| 2   | Lint                                                                              | Pass                                                                                                |
| 3   | Typecheck                                                                         | Pass                                                                                                |
| 4   | Unit                                                                              | **790/790** (contracts 155, web 116, API 519)                                                       |
| 5–9 | Prisma validate, fresh database, migrate (40 migrations, none new), drift, status | Pass                                                                                                |
| 10  | Integration                                                                       | **1,133/1,133** in 96 files, including the new `schedules-publication-token.int-spec.ts` (16 tests) |
| 11  | Build                                                                             | Pass                                                                                                |
| 12  | Browser                                                                           | **143/143**, including the 13 scheduling tests (19–21 extended for G7)                              |
| 13  | Dependency audit                                                                  | No known vulnerabilities                                                                            |
| 14  | Secrets (gitleaks)                                                                | 298 commits, no leaks                                                                               |
| 15  | Backup and restore rehearsal                                                      | All 11 PASS lines                                                                                   |

Performance in run G7-2:

| Measure                                  | p50    | p95    | Target            |
| ---------------------------------------- | ------ | ------ | ----------------- |
| Program-month publication preview        | 741 ms | 854 ms | Suite limit 2.5 s |
| Publish 3,000 changes in one transaction | 2.79 s | —      | ≤ 5 s             |
| Publish with 1,200 coverage items        | 1.88 s | —      | ≤ 5 s             |

Publication is about 0.6–0.9 s slower than before G7 (1.84–1.9 s). This is the second evaluation under the locks (re-review I1), which is accepted.

### Run G7-1 (`checks-36g7r1`, on `0f228f7`): 14 of 15

- **Passed:** checks 1–9 and 11–15, with the same counts as run G7-2.
- **Check 10:** 1,132 of 1,133. The program-month preview had a p95 of **4,413 ms** (p50 678 ms) against the 2.5 s limit. This is the known intermittent outlier (3.4A: 3,368 ms; Batch 3.6 run 1: 3,569 ms).
- **Isolated on the final code** with `PERF_SAMPLES=1`, three runs:
  - preview p95: **797, 873 and 720 ms**, compared with 726–841 ms before G7, so the preview cost did not change;
  - publish: 2.40–2.82 s.
- **The threshold was not changed.** Run G7-2 then passed.

### G7-specific evidence

- **Mutation testing:** 12 mutants of the final `publication.service.ts`, each killed by the G7 suite. The list is in `BATCH-3.6-SECURITY-REVIEW.md` §G7.
- **Scheduling browser suite:** 13/13 run separately after the G7 UI change, then 143/143 within check 12.
- **Fixture issue:** repeated local runs of `schedules-overlaps-concurrency.int-spec.ts` against a long-lived database twice failed while creating a Person (409). That is the known short Person-name suffix fixture issue (`test/support/work.ts`), not G7. It did not occur in either fresh-database run above.

## Earlier Batch 3.6 runs (before G7; preserved)

## Run 2 (`checks-36r2`, on `acd24e2`): 15 of 15

| #   | Check                        | Result                                                                                  |
| --- | ---------------------------- | --------------------------------------------------------------------------------------- |
| 1   | Format (Prettier)            | Pass                                                                                    |
| 2   | Lint                         | Pass                                                                                    |
| 3   | Typecheck                    | Pass                                                                                    |
| 4   | Unit                         | **789/789**: contracts 155, web **116** (+14 in `scheduling.spec.ts`), API 518          |
| 5   | Prisma validate              | Pass                                                                                    |
| 6   | Fresh test database          | Pass                                                                                    |
| 7   | Migrate deploy               | Pass (40 migrations, none new)                                                          |
| 8   | Drift                        | No difference                                                                           |
| 9   | Migrate status               | Up to date                                                                              |
| 10  | Integration                  | **1,117/1,117** in 95 files (916 s)                                                     |
| 11  | Build (web)                  | Pass                                                                                    |
| 12  | Browser (Playwright)         | **143/143** (130 existing + **13** in `scheduling.e2e.ts`), 6.4 min                     |
| 13  | Dependency audit             | No known vulnerabilities                                                                |
| 14  | Secrets (gitleaks)           | 295 commits, no leaks                                                                   |
| 15  | Backup and restore rehearsal | All PASS lines, including schedules and publications guards and an empty invariant view |

Program-month performance in run 2: publication preview p50 631 ms, p95 671 ms; publishing 3,000 changes in one transaction 1.84 s (target ≤ 5 s).

## Run 1 (`checks-36r1`, on `ff95ee5`): 14 of 15; check 10 had 1 failure

Checks 1–9 and 11–15 passed with the same counts as run 2 (unit 789/789; browser 143/143). Check 10: **1,116/1,117**.

- **Failure:** `scheduling-performance.int-spec.ts`, program-month publication preview: p95 **3,569 ms** against the suite's 2.5 s limit.
- **Assessment:** not caused by this batch (no API or database change). It is the intermittent preview outlier already investigated in Batch 3.4A (`docs/perf/phase-3-3.4a.md`: 3,368 ms once, normal otherwise).
- **Re-measured in isolation** with `PERF_SAMPLES=1`, three times: p95 **745, 726 and 841 ms** (p50 637–676 ms), no outlier sample.
- **The threshold was not changed.** All 15 checks were then rerun (run 2), which passed.
- **Residual:** carried with the 3.4A note; re-check with `PERF_SAMPLES=1` and `log_checkpoints` if it recurs in a production-like environment.

## Batch-specific evidence

- `apps/web/e2e/scheduling.e2e.ts`: 13 tests covering the brief's 30 scenarios (map in `BATCH-3.6-NOTES.md` §6), with axe on every scheduling screen and 320 px reflow.
- `apps/web/e2e/scheduling.screenshots.capture.ts`: 22 screenshots (desktop, tablet, mobile) in `docs/screenshots/phase-3/batch-3.6`, synthetic data.
- Known test-fixture reliability issues (S31 coverage-fixture position; short Person-name suffix in `test/support/work.ts`) did not occur in either run; they remain open.
