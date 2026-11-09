# Phase 3, Batch 3.1A — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment; commits
carry `[skip ci]` and no GitHub Action was triggered.

| Item            | Value                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Batch           | Phase 3, Batch 3.1A: core scheduling backend, after the owner review of 2026-11-09 (D1–D5, I1, performance, I4, D3 refinement) |
| Commit verified | `6280fecd870748718aaddbd5728f943c4e727827` (final code and test commit; later commits are documentation only)                  |
| Working tree    | Clean at the start of the run                                                                                                  |
| Baseline        | `main` at `5cf5a639e1cc3fc08a6c2245547e921b3f7b5a57`                                                                           |
| Date            | 2026-11-09 (UTC)                                                                                                               |
| Environment     | Linux container; Node.js v24.22.1; pnpm 10; **PostgreSQL 17.11** (disposable local container), non-superuser owner role        |
| Data            | Synthetic only; disposable `*_test` databases                                                                                  |
| Production      | **Not touched.** No Railway, deployment or production data change                                                              |

## The 15 checks (`6280fec`)

| #   | Check                         | Exit | Duration | Result                                                                                          |
| --- | ----------------------------- | ---- | -------- | ----------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 9 s      | Clean                                                                                           |
| 2   | Linting                       | 0    | 37 s     | No errors, no warnings                                                                          |
| 3   | Typechecking                  | 0    | 12 s     | All packages                                                                                    |
| 4   | Unit tests                    | 0    | 10 s     | contracts **136/136**, web **102/102**, API **482/482**                                         |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                                           |
| 6   | Fresh database                | 0    | 1 s      | Dropped and recreated                                                                           |
| 7   | Migrations                    | 0    | 1 s      | **30** migrations (6 new in 3.1A) as the non-superuser owner                                    |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                                   |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                      |
| 10  | API integration               | 0    | 946 s    | **872/872** tests, **76/76** files (Phase 1/2 suites green; R10.6 suite and S31 smoke included) |
| 11  | Production builds             | 0    | 12 s     | All three                                                                                       |
| 12  | Browser + accessibility       | 0    | 350 s    | **130/130** (frontend unchanged; regression only)                                               |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                        |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 1 s      | 150 commits; no leaks                                                                           |
| 15  | Backup and restore            | 0    | 6 s      | All 11 PASS, including schedule fingerprints and **T9** (invariant view empty after restore)    |

The previous full run (`c0f0e60`) passed all 872 integration tests but reported one failed
suite: the performance smoke's scratch database could not be dropped while an autovacuum worker
(another role) was still working on its ~1M fresh rows. `6280fec` disables autovacuum on the two
bulk-seeded tables of that scratch database and widens the drop retry; no product code changed.

## Concurrency suite R10.6 (Option A; T7 excluded as Option B only)

| Test | Result                                                                                                                                       |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| T1   | I1 and I2: **200 runs each**; exactly one transaction committed every time (loser `23P01`, or `40P01`, D7)                                   |
| D1   | Template-date key: **50 concurrent races**, exactly one live duty per template date; recreated after cancellation                            |
| T2   | 50 runs insert versus move into the same slot: exactly one commits                                                                           |
| T3   | Swap inside one transaction commits (deferred); split across two never both commit                                                           |
| T4   | Raw opposite-order writers: 20/20 deadlocks recorded, no violation; service paths: no deadlock, only `200/201/409`                           |
| T5   | Moving a duty to another assignment is refused (immutable)                                                                                   |
| T6   | 30 races of a new duty versus the assignment ending before it: exactly one commits each time                                                 |
| T8   | 8 workers × 2,000 random operations: 9,287 committed, 6,326 `23P01`, 387 `40P01`; invariant view empty; independent overlap query 0          |
| T9   | Restore rehearsal: invariant view empty after restore                                                                                        |
| T10  | Exclusion constraint dropped in a scratch database: conflicting inserts both commit and the view reports I1 — the suite detects the mutation |

## Mutation checks (each control disabled in turn; the suite must fail)

| Control                                                | Failures |
| ------------------------------------------------------ | -------- |
| Phase 2 schedule-impact refusal                        | 3 of 23  |
| Service overlap check (database backstop only)         | 1 of 23  |
| S24 started-duty rule                                  | 4 of 36  |
| Working access widened to visible                      | 2 of 13  |
| Age protection on reads                                | 2 of 13  |
| Own-duty exception (M2)                                | 1 of 13  |
| Frozen-program reach (L1)                              | 1 of 13  |
| D5 backfill gate                                       | 5 of 42  |
| D5 materialization skips started duties                | 1 of 28  |
| I1 impact details only for schedule readers            | 1 of 28  |
| I4 defaulted-location check                            | 1 of 28  |
| I4 materialization location skip                       | 1 of 28  |
| I4 / L-b re-check on every rewrite                     | 1 of 29  |
| L-d added date within the template's dates             | 1 of 29  |
| D3 scheduled date → `409 OCCURRENCE_ALREADY_SCHEDULED` | 1 of 30  |
| D3 rule date refused before materialization            | 1 of 30  |
| D3 individually cancelled date not restored            | 1 of 30  |

## Performance (S31 volumes)

Daily 26-week materialization p50 / p95: **139 / 150 ms** (dedicated run), **170 / 191 ms** within
the full run; target 300 ms. Dense program week (1,500 duties, all pages): 59–74 / 67–88 ms;
target 250 / 600 ms. Details: [`../perf/phase-3-3.1a.md`](../perf/phase-3-3.1a.md).

## Reviews

Two independent read-only reviews: [`BATCH-3.1A-SECURITY-REVIEW.md`](BATCH-3.1A-SECURITY-REVIEW.md).
No High findings in either; no Medium findings in the second; all Low findings fixed except L2
and L4 (accepted for 3.1A in round 1).
