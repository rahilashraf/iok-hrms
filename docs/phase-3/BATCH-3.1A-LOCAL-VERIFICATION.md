# Phase 3, Batch 3.1A — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment; commits
carry `[skip ci]` and no GitHub Action was triggered.

| Item            | Value                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.1A: core scheduling backend                                                                            |
| Commit verified | `7cd1086df500e95e6a960f2d21d8c4e1993f8533` (final code and test commit; later commits are documentation only)           |
| Working tree    | Clean at the start of the run                                                                                           |
| Baseline        | `main` at `5cf5a639e1cc3fc08a6c2245547e921b3f7b5a57`                                                                    |
| Date            | 2026-11-09 (UTC)                                                                                                        |
| Environment     | Linux container; Node.js v24.22.1; pnpm 10; **PostgreSQL 17.11** (disposable local container), non-superuser owner role |
| Data            | Synthetic only; disposable `*_test` databases                                                                           |
| Production      | **Not touched.** No Railway, deployment or production data change                                                       |

## The 15 checks

| #   | Check                         | Exit | Duration | Result                                                                                            |
| --- | ----------------------------- | ---- | -------- | ------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 10 s     | Clean                                                                                             |
| 2   | Linting                       | 0    | 38 s     | No errors, no warnings                                                                            |
| 3   | Typechecking                  | 0    | 14 s     | All packages                                                                                      |
| 4   | Unit tests                    | 0    | 9 s      | contracts **135/135**, web **102/102**, API **480/480** (incl. DST and recurrence property tests) |
| 5   | Prisma validate               | 0    | 2 s      | Valid                                                                                             |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                                                             |
| 7   | Migrations                    | 0    | 1 s      | **29** migrations (5 new) as the non-superuser owner                                              |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                                     |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                        |
| 10  | API integration               | 0    | 935 s    | **862/862** tests, **76/76** files (Phase 1/2 suites green; R10.6 suite and S31 smoke included)   |
| 11  | Production builds             | 0    | 25 s     | All three                                                                                         |
| 12  | Browser + accessibility       | 0    | 351 s    | **130/130** (frontend unchanged; regression only)                                                 |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                          |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 7 s      | 144 commits; no leaks                                                                             |
| 15  | Backup and restore            | 0    | 6 s      | All PASS, including the new schedule fingerprints and **T9** (invariant view empty after restore) |

## Concurrency suite R10.6 (Option A; T7 excluded as Option B only)

| Test | Result                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1   | I1 and I2: **200 runs each**, exactly one transaction committed every time (loser `23P01`, or `40P01`, see D7)                                   |
| T2   | 50 runs insert versus move into the same slot: exactly one commits                                                                               |
| T3   | Swap inside one transaction commits (deferred); split across two never both commit                                                               |
| T4   | Raw opposite-order writers: 20/20 deadlocks recorded (PostgreSQL aborted one, no violation); service paths: no deadlock, only `200/201/409`      |
| T5   | Moving a duty to another assignment is refused (immutable)                                                                                       |
| T6   | 30 races of a new duty versus the assignment ending before it: exactly one commits each time (the end won all 30: it takes the row lock first)   |
| T8   | 8 workers × 2,000 random operations: 9,174 committed, 6,426 `23P01`, 400 `40P01`; invariant view empty; independent overlap query 0              |
| T9   | Restore rehearsal: invariant view empty after restore                                                                                            |
| T10  | Exclusion constraint dropped in a scratch database: two conflicting inserts both commit and the view reports I1 — the suite detects the mutation |

The invariant view was empty after every test file.

## Mutation checks of the new guards

| Mutation                                          | Failures |
| ------------------------------------------------- | -------- |
| Phase 2 schedule-impact refusal disabled          | 3 of 23  |
| Service overlap check disabled (DB backstop only) | 1 of 23  |
| S24 started-duty rule disabled                    | 4 of 36  |
| Working access widened to visible                 | 2 of 13  |
| Age protection removed from reads                 | 2 of 13  |
| Own-duty exception allowed (review M2)            | 1 of 13  |
| Frozen-program reach check removed (review L1)    | 1 of 13  |

## Notes

- The independent security review ([`BATCH-3.1A-SECURITY-REVIEW.md`](BATCH-3.1A-SECURITY-REVIEW.md))
  found no High issues; M1, M2, L1 and L3 were fixed in `7cd1086` with tests.
- The 3.1A partial template-date uniqueness was first a partial unique index, which Prisma
  reported as drift; it is now an equivalent `EXCLUDE USING btree` constraint (D1 in the notes).
- Performance: [`../perf/phase-3-3.1a.md`](../perf/phase-3-3.1a.md). Daily 26-week
  materialization measured 305–325 ms against a 300 ms target.
