# Phase 3, Batch 3.1B — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment; commits
carry `[skip ci]` and no GitHub Action was triggered.

| Item            | Value                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.1B: Salah responsibility slots (R13, S40 r3), I8/I9 and the timetable API (backend only)                                     |
| Commit verified | `4dedc10b5c992ffdea9c775f45af858d979dc976` (after the owner review of PR #28: D6, D12, review R-M3/L-2; later commits are documentation only) |
| Working tree    | Clean at the start of the run                                                                                                                 |
| Baseline        | `main` at `2da9b581baec4d6cd4466807304f70ee97f2cb5b` (Batch 3.1A, PR #27)                                                                     |
| Date            | 2026-11-10 (UTC)                                                                                                                              |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** (disposable local container), non-superuser owner role                             |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                 |
| Production      | **Not touched.** No Railway, deployment or production data change                                                                             |

## The 15 checks (`4dedc10`)

| #   | Check                         | Exit | Duration | Result                                                                                                                  |
| --- | ----------------------------- | ---- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 10 s     | Clean                                                                                                                   |
| 2   | Linting                       | 0    | 36 s     | No errors, no warnings                                                                                                  |
| 3   | Typechecking                  | 0    | 12 s     | All packages                                                                                                            |
| 4   | Unit tests                    | 0    | 10 s     | contracts **137/137**, web **102/102**, API **482/482**                                                                 |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                                                                   |
| 6   | Fresh database                | 0    | 1 s      | Dropped and recreated                                                                                                   |
| 7   | Migrations                    | 0    | 1 s      | **31** migrations (1 new in 3.1B) as the non-superuser owner                                                            |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                                                           |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                                              |
| 10  | API integration               | 0    | 1,109 s  | **914/914** tests, **82/82** files (all Phase 1, Phase 2 and 3.1A suites green, including R10.6 and the S31 smoke)      |
| 11  | Production builds             | 0    | 12 s     | All three                                                                                                               |
| 12  | Browser + accessibility       | 0    | 351 s    | **130/130** (frontend unchanged; regression only)                                                                       |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                                                |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 1 s      | 162 commits; no leaks                                                                                                   |
| 15  | Backup and restore            | 0    | 7 s      | All 11 PASS, including slot fingerprints, slot TRUNCATE guards and triggers, I8/I9 constraints, and the empty view (T9) |

Runs after the owner review: `be1e86d` passed 13 checks; formatting flagged one test file
(fixed) and one Batch 3.1A test failed (`schedules-access` "M1: moving a future duty into the
past"): it created a duty at a fixed 23:00 Toronto time and the run reached it during the 23:00
hour, so the duty had already started. `4dedc10` makes that test choose its start from the clock
(documented necessity: a time-of-day flake in a 3.1A test; no product change). The run on
`00e1150` (before the review) passed all 15 checks with 906/906 integration tests.

Earlier full runs on this branch: `f864f91` passed 14 checks; integration had one failure in a
Phase 2 suite (`people-duplicate-privacy`) and skipped tests in another, both caused by 3.1B
fixture names colliding with those suites' searches on the shared test database. `00e1150`
gives 3.1B fixtures distinctive synthetic names (letters g–z); no product code changed. The run
before (`2f575f3`) showed the 3.1A authorization matrix stopping at one page of 500 duties as
the shared database grew; `f864f91` pages through all results (test-only).

## New Batch 3.1B suites (42 tests)

| Suite                                            | Tests | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedules-timetable.int-spec.ts`                | 15    | Create + idempotent resubmission; reassignment by cancellation and succession; retime and unstaffed; cancel and recreate; SINGLE vs JOINT and sub-intervals; two Jumu'ah congregations; program/date/interval/shape validation; started slots; DST gap and fold; slot duties via `PATCH`/cancel; Phase 2 impact guard; I8/I9/immutability under direct SQL                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `schedules-timetable-access.int-spec.ts`         | 5     | Program scope (`403`/`404`), no cross-program disclosure, hidden holders (age protection) never named, holder authorization and audit of refusals, self-prepared marking, published-view projection (review M1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `schedules-timetable-concurrency.int-spec.ts`    | 8     | Parallel identical saves; competing reassignments; I8 races (200 runs); I9 SINGLE races (100 runs); JOINT concurrency; mutations M-I8, M-I9S, M-I9 on a scratch database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `slots-migration.int-spec.ts`                    | 3     | Fresh install (tables, I8/I9, triggers, view; seeds nothing); re-deploy applies nothing; upgrade of a populated 3.1A database changes no existing row                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `schedules-timetable-scope-conflict.int-spec.ts` | 8     | **Owner decision D6:** SINGLE and JOINT slots with protected holders (unknown age and known minor); own view resubmitted is `UNCHANGED`; add, remove, reassign, retime, sub-interval, mode change and cancellation all refused with one identical `409` and nothing written (fingerprint of slots, duties and revisions); organization and program managers; mixed-authority bulk saves with the refused cell first, middle or last (atomic); program isolation (`403` first, never the conflict); no free probe (invalid location, unknown holder and holder-limit requests answer identically with and without a protected holder); every 409 body identical and free of ids, counts and protection terms; refusals audited. **D12:** every (duty, assignment) pair revised by a save is named in exactly one slot audit event |
| `timetable-performance.int-spec.ts`              | 3     | 558-cell save, resubmission, reassignment and read; 1,000 cells; worst case 1,000 JOINT × 10 holders                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Concurrency

| Test                                                 | Result                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 6 identical 15-cell saves in parallel                | All `200`; slots and duties written exactly once                                                                  |
| 5 rounds of two competing reassignments of one slot  | Serialized; one live holder; valid succession chain                                                               |
| I8 raw SQL races (200 runs)                          | Exactly one commit each run (`23P01` or `40P01` for the loser)                                                    |
| I9 SINGLE raw SQL races, fresh holders per run (100) | Exactly one commit each run (`slot_holder_limit` at commit, or `40P01`)                                           |
| I9 JOINT, different assignments                      | Both commit                                                                                                       |
| 3.1A R10.6 (rerun unchanged)                         | T4 20/20 raw deadlocks recorded, no violation; T6 30 races; T8 9,398 ok / 6,165 `23P01` / 437 `40P01`, view empty |

## Mutation checks (each control disabled in turn; the suite must fail)

| Control                                                      | Failures | How                        |
| ------------------------------------------------------------ | -------- | -------------------------- |
| I8 slot-key exclusion dropped (M-I8)                         | detected | scratch database, in-suite |
| I9 slot integrity trigger disabled (M-I9S)                   | detected | scratch database, in-suite |
| I9 slot-assignment exclusion dropped (M-I9)                  | detected | scratch database, in-suite |
| S-a holder must belong to the slot's program                 | 1 of 4   | source mutation            |
| S-b hidden holder refusal (D6)                               | 1 of 4   | source mutation            |
| S-c GET holder visibility filter                             | 1 of 4   | source mutation            |
| S-d successor link (`succeeds_occurrence_id`)                | 2 of 23  | source mutation            |
| S-e started-slot guard                                       | 1 of 15  | source mutation            |
| S-f idempotency (unchanged cells write nothing)              | 2 of 15  | source mutation            |
| S-g published holder values for readers (M1)                 | 1 of 5   | source mutation            |
| D6-a no refusal for changed slots with outside-scope holders | 6 of 13  | source mutation            |
| D6-b no refusal when cancelling such a slot                  | 2 of 13  | source mutation            |
| D6-c compare with all holders, not the caller's view         | 4 of 13  | source mutation            |
| D6-d refusal detail names the cell                           | 5 of 12  | source mutation            |
| R-M3 refusal raised inside the cell loop (free probe)        | 1 of 13  | source mutation            |
| D12-a removed duties missing from the slot audit event       | 1 of 12  | source mutation            |
| D12-b wrong assignment for removed duties                    | 1 of 8   | source mutation            |
| D12-c wrong assignment for reassignment successors           | 1 of 8   | source mutation            |

## Performance

Full-run figures (`4dedc10`): 558-cell save 775 ms; resubmission 77 ms; 93 reassignments
175 ms; 93-day grid read 26 ms; 1,000 cells 1.08 s; worst case (10,000 duties) 3.7 s. 3.1A
materialization p50 / p95 157 / 172 ms (unchanged). The D6 change adds no query. Details:
[`../perf/phase-3-3.1b.md`](../perf/phase-3-3.1b.md).

## Review

Independent read-only review: [`BATCH-3.1B-SECURITY-REVIEW.md`](BATCH-3.1B-SECURITY-REVIEW.md).
No High findings; M1, M2, L1, L2, L3 fixed; L4 recorded. Round 2 (D6): M3 **mitigated, not
resolved**: a residual one-bit oracle (a 409 still means "a protected Person holds one of these
slots"), each negative probe now costing a committed, audited change; owner options listed. L-1
(per-duty cancel route) is an owner question; L-2 fixed; L-3, I-1, I-2 recorded.
