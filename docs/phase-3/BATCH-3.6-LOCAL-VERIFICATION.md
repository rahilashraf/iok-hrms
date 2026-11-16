# Phase 3, Batch 3.6 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item            | Value                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.6: scheduling calendar, templates, timetables and Publication Centre (frontend)                                                                                                        |
| Commit verified | **Run 2 on `acd24e2`: 15 of 15.** `acd24e2` adds documentation only; its `apps` and `packages` are identical to **`ff95ee5`, the final code**. Run 1 on `ff95ee5`: 14 of 15 (one timing outlier, below) |
| Later commits   | Documentation only (`[skip ci]`)                                                                                                                                                                        |
| Baseline        | `main` at `13c7d8942d8935b7f85751fd434acbd07a201111` (Batch 3.5, rahilashraf/iok-hrms#33)                                                                                                               |
| Date            | 2026-11-16                                                                                                                                                                                              |
| Environment     | Linux container; Node.js 24; pnpm 10; PostgreSQL 17.11 in a disposable local container; non-superuser owner role                                                                                        |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                           |
| Production      | **Not touched.** No deployment, no production migration, safeguarding enforcement not activated                                                                                                         |

Batch 3.6 changes no API, migration or contract code (`git diff 13c7d89 ff95ee5 -- apps/api packages` is empty).

## Before each run

No stale API, Next.js, Playwright or `prepare-db` processes; clean tree (`dirty=0`); `DATABASE_URL` and `E2E_DATABASE_URL` on local `*_test` databases; `CI=1`; pressure sampler and JSON reporter on.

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
