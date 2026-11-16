# Phase 3, Batch 3.8 — Local Verification Report

**This is not GitHub CI.** The suites ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item                     | Value                                                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch                    | Phase 3, Batch 3.8: final integration, performance, security and acceptance                                                                        |
| Executable code verified | **`6930edb`** (run 3). Later commits change documentation only: `git diff 6930edb HEAD -- apps packages scripts` is empty.                         |
| Baseline                 | `main` at `f4d2db4250085bb1d15a55d156f10345b44639c3` (Batch 3.7, rahilashraf/iok-hrms#35)                                                          |
| Date                     | 2026-11-16                                                                                                                                         |
| Environment              | Linux container; Node.js 24; pnpm 10; PostgreSQL 17.11 in a disposable local container (4 vCPU, `shared_buffers` 128 MB); non-superuser owner role |
| Data                     | Synthetic only; disposable `*_test` databases                                                                                                      |
| Production               | **Not touched.** No deployment and no production migration. Safeguarding enforcement was not activated.                                            |
| Migrations               | 40, none new. Batch 3.8 changes no schema.                                                                                                         |

## Before each run

Each run started with:

- no stale API, Next.js, Playwright or `prepare-db` processes;
- a clean tree (`dirty=0`);
- `DATABASE_URL` and `E2E_DATABASE_URL` pointing at local `*_test` databases;
- `CI=1`.

Batch 3.8 additions to the run script:

- a second browser pass (**12b**) on the first pass's database without resetting it, for rerun safety (ROADMAP 3.8 "doubled browser run");
- samplers for host pressure (PSI) and `pg_stat_checkpointer`, recorded beside the vitest JSON.

## Run 3 (`checks-38r3`, on `6930edb`): the final verification

| #   | Check                                                    | Result                                                                                                                                                                                               |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Format (Prettier)                                        | Pass                                                                                                                                                                                                 |
| 2   | Lint                                                     | Pass                                                                                                                                                                                                 |
| 3   | Typecheck                                                | Pass                                                                                                                                                                                                 |
| 4   | Unit                                                     | **803/803**: contracts 155, web 128, API **520** (+1 CLI test)                                                                                                                                       |
| 5   | Prisma validate                                          | Pass                                                                                                                                                                                                 |
| 6   | Fresh test database                                      | Pass                                                                                                                                                                                                 |
| 7   | Migrate deploy                                           | Pass (40 migrations, none new)                                                                                                                                                                       |
| 8   | Drift                                                    | No difference                                                                                                                                                                                        |
| 9   | Migrate status                                           | Up to date                                                                                                                                                                                           |
| 10  | Integration                                              | **1,167/1,167** in **98** files (912 s). This includes the new `phase3-acceptance-gaps` (28 tests) and `schedule-invariants-cli` (3), and the PP-L4 and F3 tests.                                    |
| 11  | Build                                                    | **Failed in the run** (exit 1, 13 s): Next.js `SecurityFatalError`, a build-time advisory gate (see "Tooling gate"). **Retry 1 on the same commit: pass** (exit 0, 13 s).                            |
| 12  | Browser (Playwright, production build)                   | **156/156**, 0 skipped, 0 flaky (403 s). This includes the lifecycle test and the two new accessibility scans.                                                                                       |
| 12b | Browser, second pass on the same database (rerun safety) | **Failed in the run** (exit 1, 15 s): the same `SecurityFatalError` in the suite's build step, before any test ran. Retry 1: the same gate (16 s). **Retry 2: 156/156**, 0 skipped, 0 flaky (401 s). |
| 13  | Dependency audit (`--prod --audit-level high`)           | Pass. It reports **1 moderate**: Next.js GHSA-mfr8-8qww-v76h (identified by `pnpm audit --prod --json`: `next` ≥ 16.3.0, ≤ 16.4.4; patched in ≥ 16.4.5) (see the acceptance report §12 and D-10).    |
| 14  | Secrets (gitleaks)                                       | 321 commits scanned, no leaks                                                                                                                                                                        |
| 15  | Backup and restore rehearsal                             | All 11 PASS lines. The fingerprint now also includes coverage (217 requests), notifications (269, 264 unread) and published duty state; it matched after restore.                                    |

Performance in run 3's integration smoke (`scheduling-performance.int-spec.ts`):

| Measure                                  | p50 / p95                  |
| ---------------------------------------- | -------------------------- |
| Program-month publication preview        | 684 / 727 ms (limit 2.5 s) |
| Publish 3,000 changes in one transaction | 2,498 ms (≤ 5 s)           |
| Program week                             | 20 / 48 ms                 |
| Person 4 weeks                           | 7 / 9 ms                   |
| Dense program week (1,500 duties)        | 67 / 82 ms                 |
| Daily 26-week materialization (20 runs)  | 169 / 185 ms               |

### Tooling gate (checks 11 and 12b): dependency and tooling, not code

- **The gate:** Next.js 16.4.2 stopped `next build` with `SecurityFatalError: Your version of Next.js is affected by a known security vulnerability`, and asked for the command to be run again.
  - This is the build tool reacting to advisory GHSA-mfr8-8qww-v76h.
  - It continues when the same command runs again, without any change.
  - The message also tells the agent to offer a dependency upgrade. That was **not** done: upgrades need authorization (D-10).
- **Frequency:** the gate refused 6 build attempts this session: 1 manual, checks 11 and 12b in run 2, checks 11 and 12b in run 3, and the first retry of 12b. Each time a later attempt with no change succeeded.
- **Verification impact:** none. Every refused attempt failed at the end of `next build`, after compiling and generating pages, and before any test ran. Every completed attempt passed.
- **CI impact:** the same gate would fail CI builds intermittently. This is another reason to schedule the upgrade (D-10).

## Earlier runs (preserved)

### Run 1 (`checks-38r1`, on `7edfbb9`): interrupted

- **Check 1:** **failed**. `docs/phase-3/BATCH-3.8-NOTES.md` had been committed without Prettier formatting (documentation only). It was formatted afterwards.
- **Checks 2–9:** passed.
- **Check 10 onwards:** the container restarted during check 10. The run was lost and has no further results.

### Run 2 (`checks-38r2`, on `8697a3d`, code identical to `7edfbb9`): 12 of 16 checks passed, including 12b in the count

| #     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–9   | Pass (unit 803/803)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 10    | **1,166/1,167.** `scheduling-performance` "previews and publishes a program month": preview **p95 3,647 ms** (p50 673) against the 2.5 s limit. This is the known intermittent outlier. The IO pressure sampler showed a jump from 0.2 % to **20.1 %** about 6 s into the measurement window. `pg_stat_checkpointer`: a requested, spread checkpoint was in progress throughout the window (it began about 20 s before and completed at file teardown), writing few buffers. The cause is not proven. Threshold unchanged. See `docs/perf/phase-3-3.8.md`. |
| 11    | **Failed:** the Next.js `SecurityFatalError` gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 12    | **155/156.** `admin.e2e.ts` "assigning and revoking a role, with history": strict-mode violation. The assertion `getByText('Revoked')` matched both the section description ("…including revoked ones.") and the badge. **Test defect, not product:** the substring match was vacuous, because it usually matched the description before the badge rendered. Fixed in `6930edb` to match the badge exactly (a stronger assertion).                                                                                                                         |
| 12b   | **Failed:** the Next.js gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 13–15 | Pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Batch 3.8 targeted runs (outside the 15 checks)

| Run                                                      | Result                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phase3-acceptance-gaps.int-spec.ts` (independent agent) | 28/28 in 52 s on an idle server. A first run overlapped an S31 run: 27/28, with S31 run r4 marked as disturbed.                                                                                                                                                                                                                              |
| PP-L4, F3 and CLI suites (5 files)                       | 60/60                                                                                                                                                                                                                                                                                                                                        |
| Mutation check, each mutant run against its tests        | Killed: (1) the engine's issue-date filter removed (2 PP-L4 tests fail); (2) the `MET_SQL` clause removed (2 fail); (3) F3 projection reverted (2 fail). The sources were restored and the tree verified clean.                                                                                                                              |
| Lifecycle browser test                                   | It failed during development: (a) an axe colour-transition scan, the harness cause of the Batch 3.6 intermittent, now fixed by `settled()`; (b) and (c) assertions corrected to the approved design (the `coverSought` flag; the UNCOVERED segment; the notification `link`). It then passed (1/1), and the 3.6 and 3.7 suites passed 25/25. |
| S31 full volume (`test:perf:s31`)                        | r1–r3 failed on harness errors; r4 10/10 (disturbed); **r5 10/10, clean**; r6 10/10 (plan capture). See `docs/perf/phase-3-3.8.md`.                                                                                                                                                                                                          |
| Preview-outlier reproductions                            | Burst and checkpoint runs: 14/14 each, not reproduced on demand.                                                                                                                                                                                                                                                                             |

## Known issues carried forward

- **The intermittent preview p95 outlier.** Host IO stalls; root cause not proven; threshold unchanged (D-6).
- **The Next.js build gate.** It continues until the upgrade (D-10).
- **The short Person-name suffix fixture issue** (`test/support/work.ts`). Not seen in Batch 3.8.
