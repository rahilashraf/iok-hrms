# Phase 3, Batch 3.1B — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment; commits
carry `[skip ci]` and no GitHub Action was triggered.

| Item            | Value                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Batch           | Phase 3, Batch 3.1B: Salah responsibility slots (R13, S40 r3), I8/I9 and the timetable API (backend only)                                                                                                          |
| Commit verified | `aeff0dd5e35d9bd0c89ab641fea4dd5dfe3fa649` (after the third owner review of PR #28: age-correction guard RM3-A, started JOINT slot exception RM3-C, invariant-view plan fix; later commits are documentation only) |
| Working tree    | Clean at the start of the run                                                                                                                                                                                      |
| Baseline        | `main` at `2da9b581baec4d6cd4466807304f70ee97f2cb5b` (Batch 3.1A, PR #27)                                                                                                                                          |
| Date            | 2026-11-10 (UTC)                                                                                                                                                                                                   |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** (disposable local container), non-superuser owner role                                                                                                  |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                                      |
| Production      | **Not touched.** No Railway, deployment or production data change                                                                                                                                                  |

## The 15 checks (`aeff0dd`)

| #   | Check                         | Exit | Duration | Result                                                                                                                           |
| --- | ----------------------------- | ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 11 s     | Clean                                                                                                                            |
| 2   | Linting                       | 0    | 47 s     | No errors, no warnings                                                                                                           |
| 3   | Typechecking                  | 0    | 16 s     | All packages                                                                                                                     |
| 4   | Unit tests                    | 0    | 13 s     | contracts **137/137**, web **102/102**, API **485/485**                                                                          |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                                                                            |
| 6   | Fresh database                | 0    | 1 s      | Dropped and recreated                                                                                                            |
| 7   | Migrations                    | 0    | 2 s      | **33** migrations (3 new in 3.1B) as the non-superuser owner                                                                     |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                                                                    |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                                                       |
| 10  | API integration               | 0    | 1,087 s  | **935/935** tests, **84/84** files, none skipped (all Phase 1, Phase 2 and 3.1A suites green, including R10.6 and the S31 smoke) |
| 11  | Production builds             | 0    | 12 s     | All three                                                                                                                        |
| 12  | Browser + accessibility       | 0    | 345 s    | **130/130** (frontend unchanged; regression only)                                                                                |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                                                         |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 1 s      | 175 commits; no leaks                                                                                                            |
| 15  | Backup and restore            | 0    | 7 s      | All 11 PASS, including slot fingerprints, slot TRUNCATE guards and triggers, I8/I9 constraints, and the empty view (T9)          |

Runs after the third owner review (RM3-A, RM3-C): the run on `5c5bc90` passed 14 checks;
integration had one failure (934/935): the R-M3 "residual" test still expected an age
reclassification to succeed and leave an I9P violation, which RM3-A now deliberately refuses.
`aeff0dd` updates that test to assert the new behaviour (refused, or the slot classified; never
an I9P state); no product change. Runs on `3451fda` and `767bb44`-era commits were superseded by
review fixes before finishing (stopped, not failed).

Runs after the second owner review (R-M3 option 2): `4758ad2` and `767bb44` were superseded
by review fixes before their runs finished (stopped, not failed); `f4306e2` is the final code.

Runs after the first owner review: `be1e86d` passed 13 checks; formatting flagged one test file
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

## Organization-managed slots and single-duty cancellation (R-M3 option 2, L-1)

`schedules-timetable-slot-management.int-spec.ts` (11 tests) and one new migration test:

| Test                                                        | Evidence                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Classification authority                                    | New slots `PROGRAM`; program managers (also with program-scoped `read_minors`) cannot create or (de)classify `ORGANIZATION` (`403`, audited, nothing written); organization manager can; revisions carry it                                                              |
| Program managers vs `ORGANIZATION` slots (SINGLE and JOINT) | Empty, adult, unknown-age and adult+minor JOINT slots: own view `UNCHANGED`; add, remove, retime, mode and cancel all `403` with **identical bodies**; nothing written; GET shows only `management`                                                                      |
| Protected placement                                         | Unknown age and known minor, SINGLE and JOINT, Owner and program safeguarding scheduler: `400` at the holder's path; allowed in `ORGANIZATION`; declassifying with a protected holder `400` / D6 `409`                                                                   |
| Database (direct SQL)                                       | Protected duty into a `PROGRAM` slot refused at commit (`slot_management`); allowed in `ORGANIZATION`; declassification with matching revision refused; unrecorded classification change refused (`SREV`)                                                                |
| Single-duty cancellation                                    | Not-started slot duties: cancel `409` with and without `exception`, PATCH `409`, for program, organization managers and the Owner; started slot duty: plain `409 OCCURRENCE_STARTED`, program manager exception `403`, other program `404`, organization exception `200` |
| Alternative paths                                           | Protected holder's duty: read, revisions and cancel `404` for program, organization (no `read_minors`) and other-program managers; not in lists; `/audit/events` `403` below organization `audit.read`                                                                   |
| Probe resistance (program manager)                          | A change to an `ORGANIZATION` slot alone, before or after an invalid cell: identical status and body with or without a protected holder                                                                                                                                  |
| Residual (Phase 2 age reclassification)                     | Future `PROGRAM` slot: I9P reported, program manager gets D6 `409`, organization classification remediates; started JOINT slot: no I9P, co-holder's started duty still cancellable                                                                                       |
| Concurrency                                                 | Both serial orders deterministic (program save then classification `200`; classification then program save `403`); 10 concurrent rounds: only those outcomes, never a program write after classification (UUIDv7 audit order)                                            |
| Grant revocation during saves                               | 12 staggered saves and a revocation: every successful save precedes the revocation (audit order); a save after it is `403`                                                                                                                                               |
| Migration `20261118120000_slot_management`                  | Adult slot holders upgrade (`PROGRAM`, no violations); a protected live holder stops the migration in its preflight, leaving the schema unchanged                                                                                                                        |

Mutation checks (each control disabled; the suite must fail):

| Control                                                        | Failures |
| -------------------------------------------------------------- | -------- |
| SM-a organization-managed refusal (changes)                    | 4 of 14  |
| SM-b organization-managed refusal (cancelled cells)            | 1 of 14  |
| SM-c protected-placement validation (API)                      | 1 of 14  |
| SM-d protected-holder rule in the database (function replaced) | 2 of 9   |
| SM-e single-duty cancel guard                                  | 3 of 24  |
| SM-g classification not counted as a slot change               | 4 of 14  |

## Age corrections (RM3-A) and started JOINT slots (RM3-C)

`schedules-slot-protection-corrections.int-spec.ts` (9 tests) and `slot-safeguarding.spec.ts`
(3 unit tests):

| Test                                     | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reclassification (minor, unknown age)    | With a future PROGRAM SINGLE and JOINT slot held: `409 SLOT_CLASSIFICATION_REQUIRED`, Person version and slots unchanged. With `CLASSIFY_ORGANIZATION` by the safeguarding officer: both slots ORGANIZATION; ORGANIZATION and started slots untouched; revisions carry the fixed note; Person event lists `classifiedSlots`; slot events `cause: age_correction`; program manager sees ORGANIZATION and no holder; no I9P |
| Date-of-birth correction                 | Same guard and resolution; an adult date never needs it                                                                                                                                                                                                                                                                                                                                                                   |
| No affected slots / coordinated workflow | No slots, ORGANIZATION-only, started-only: no flag needed. An organization schedule manager classifies first, then the correction succeeds without the flag                                                                                                                                                                                                                                                               |
| Authorization and leakage                | Program and organization schedulers cannot use the workflow (`403`/`404`, no slot wording); `slotResolution` alone is not a change (`400`)                                                                                                                                                                                                                                                                                |
| Database backstop (direct SQL)           | Category change (with the reclassification setting) and date-of-birth change refused at commit (`slot_management`); Person unchanged                                                                                                                                                                                                                                                                                      |
| Earlier-data Person (review F1)          | A minor already holding a future PROGRAM slot: a verification-only update succeeds; a reclassification is refused, then completes with the resolution; I9P cleared                                                                                                                                                                                                                                                        |
| Concurrency                              | 12 rounds reclassification vs placement (with and without resolution) and 8 rounds date of birth vs placement: only serial outcomes (`200/409`, `404/200`, `200/200` with resolution), Person unchanged on `409`, never an I9P state                                                                                                                                                                                      |
| Error mapping (review F2)                | `slot_management:` → `SLOT_CLASSIFICATION_REQUIRED`; `40P01`, `40001`, `P2028`, `slot_integrity:` → `409 CONFLICT`; others rethrown                                                                                                                                                                                                                                                                                       |
| RM3-C                                    | JOINT slot started 10 minutes ago, a holder's part starting in 2 hours: plain cancel `409 OCCURRENCE_STARTED`; program manager's exception `403`; organization exception `200` with an immutable `CANCELLED` revision (reason kept) and an audited exception. Reports itself as skipped near local midnight (did not skip in this run)                                                                                    |
| R-M3 suite (updated)                     | The former residual test now asserts the correction is refused or the slot classified, and that the program manager gets the organization-managed `403` (not D6)                                                                                                                                                                                                                                                          |

Mutation checks:

| Control                                                           | Failures |
| ----------------------------------------------------------------- | -------- |
| RA-a reclassification guard disabled                              | 2 of 7   |
| RA-b date-of-birth guard disabled                                 | 1 of 7   |
| RA-c refusal without resolution disabled (always classify)        | 4 of 7   |
| RA-d database check `person_slot_protection_check` made a no-op   | 2 of 7   |
| RC-a cancel uses the duty start instead of the slot start (RM3-C) | 1 of 7   |

## Concurrency

| Test                                                 | Result                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 6 identical 15-cell saves in parallel                | All `200`; slots and duties written exactly once                                                                  |
| 5 rounds of two competing reassignments of one slot  | Serialized; one live holder; valid succession chain                                                               |
| I8 raw SQL races (200 runs)                          | Exactly one commit each run (`23P01` or `40P01` for the loser)                                                    |
| I9 SINGLE raw SQL races, fresh holders per run (100) | Exactly one commit each run (`slot_holder_limit` at commit, or `40P01`)                                           |
| I9 JOINT, different assignments                      | Both commit                                                                                                       |
| 3.1A R10.6 (rerun unchanged)                         | T4 20/20 raw deadlocks recorded, no violation; T6 30 races; T8 9,280 ok / 6,386 `23P01` / 334 `40P01`, view empty |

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

Full-run figures (`aeff0dd`): 558-cell save 909 ms; resubmission 65 ms; 93 reassignments 206 ms;
93-day grid read 28 ms; 1,000 cells 1.42 s; worst case (10,000 duties) 5.95 s (60 s limit). 3.1A
materialization p50 / p95 170 / 196 ms. **Invariant view full scan 7.0 s** (5.8 s in the run on
`5c5bc90`), back from 15.6 s: the I9P row had made the whole view serial (it called the parallel-unsafe
`organization_today()`); it now computes the date inline. See
[`../perf/phase-3-3.1b.md`](../perf/phase-3-3.1b.md) for the plans. Details:
[`../perf/phase-3-3.1b.md`](../perf/phase-3-3.1b.md).

## Review

Independent read-only review: [`BATCH-3.1B-SECURITY-REVIEW.md`](BATCH-3.1B-SECURITY-REVIEW.md).
No High findings; M1, M2, L1, L2, L3 fixed; L4 recorded. Round 2 (D6): M3 **mitigated, not
resolved**: a residual one-bit oracle (a 409 still means "a protected Person holds one of these
slots"), each negative probe now costing a committed, audited change; owner options listed. L-1
(per-duty cancel route) is an owner question; L-2 fixed; L-3, I-1, I-2 recorded. Round 3
(R-M3 option 2, with a follow-up pass): the program-manager oracle is **resolved in the steady
state**; single-duty cancellation **resolved**; M-1, L-1, L-5, L-8, F-1 fixed; tests strengthened
(T-1, T-2); **M-2 (age correction after placement), M-3, L-3, L-4 await owner decisions RM3-A..C
and SM1/SM3** (`OPEN-DECISIONS.md` §10). Round 4 (RM3-A, RM3-C, with a follow-up pass): RM3-A
requirements **satisfied**, races **sound**, bypass resistance **good**, no direct leak;
F1, F2, F4, F5, F6, N1, T2 fixed; F3 and F8 await owner acknowledgement.

## Acceptance state (2026-11-10)

| Pre-merge check                                                           | Result                                                                                                                                              |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Based on the expected `main`                                           | `origin/main` is `2da9b581baec4d6cd4466807304f70ee97f2cb5b` (the Batch 3.1A merge), which is also the branch's merge base: no new commits on `main` |
| 2. Head changes since the verified code are authorized documentation only | Since `aeff0dd` (the last product/test commit), only documentation files changed                                                                    |
| 3. 15-check evidence matches the final product code                       | The 15 checks above ran on `aeff0dd` with a clean tree; no product or test file changed after it                                                    |
| 4. No unresolved High/Medium security finding                             | None, apart from the owner-accepted residual risks F3 and F8 (see the security review)                                                              |
| 5. Review threads and merge conflicts                                     | GitHub: base `2da9b58`, `mergeable_state: clean` (no conflicts), 0 review threads, 0 reviews, 0 comments; the PR is still a draft                   |

The owner's acceptance of F3 and F8 leaves these pre-production requirements open:

- F3: `unstaffed` hidden on organization-managed slots for program-scoped readers;
- F3: a renewed residual-risk review before production deployment;
- F8: a non-owner application role, migration and application access separated, periodic
  invariant verification (Batch 3.8), and privileges and trigger protections verified before
  production deployment.

**Merge is not authorized yet; it awaits the owner's separate explicit authorization.**
