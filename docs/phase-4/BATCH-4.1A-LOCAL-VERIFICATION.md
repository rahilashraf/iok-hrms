# Phase 4, Batch 4.1A — Local Verification

**Final executable code verified: `1dbc3a6`** (run 6, the full suite; clean tree). Code changes after it:

- `4d39749`: a test-only change to the Phase 3 performance fixture (§2), verified by a further 10b run.

Every other later commit is documentation only.

**Environment:**

- PostgreSQL 17 (Docker) and Node 24, with `CI=1`.
- Synthetic data only, in disposable databases (`iok_hrms_test`, `iok_hrms_e2e_test` and per-suite scratch databases).
- The container restarted once during this work; the Docker daemon and `iok-pg17` were started again.
- GitHub Actions were not triggered.

Every failure, refusal, skip, interruption and retry is recorded below.

## 1. Run 6 (final) on `1dbc3a6` (HEAD `846a482`, documentation after `1dbc3a6`)

| #     | Check                                    | Result                                                                                                                                                                                                                           |
| ----- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                   | Pass                                                                                                                                                                                                                             |
| 02    | Lint                                     | Pass                                                                                                                                                                                                                             |
| 03    | Typecheck                                | Pass                                                                                                                                                                                                                             |
| 04    | Unit                                     | Pass: contracts 161, web 137, API 540 (**838/838**)                                                                                                                                                                              |
| 05–09 | Prisma, fresh DB, migrate, drift, status | Pass (one new migration; no drift)                                                                                                                                                                                               |
| 10    | Integration                              | **1,291/1,291 passed, 0 failed, 0 skipped** (106 files, 854 s). This includes the transition-instant guard test (not skipped: its boundary was clear of local midnight).                                                         |
| 10b   | Performance smoke                        | **12/14: two failed.** The two overlap tests found 0 and 1 overlaps (assertions on row counts, not timings); cause in §2. **Re-run: 14/14** (228 s). After the test-only fixture fix `4d39749`: **14/14**. Thresholds unchanged. |
| 11    | Build                                    | **Refused** (Next.js build gate `SecurityFatalError`, D-10)                                                                                                                                                                      |
| 12    | Browser, first pass                      | **159/159** (6.6 min; its own build passed)                                                                                                                                                                                      |
| 12b   | Browser, second pass                     | Build **refused**; retry 1 refused again; **retry 2: 159/159** (6.5 min, same database)                                                                                                                                          |
| 13    | Dependency audit                         | **Fails at `--audit-level high`** (§4). Not classified as passing                                                                                                                                                                |
| 14    | Secret scan                              | Pass: 381 commits, no leaks                                                                                                                                                                                                      |
| 15    | Backup and restore                       | Pass                                                                                                                                                                                                                             |
| S31   | Phase 3 full-volume performance gate     | **10/10** (423 s); thresholds unchanged                                                                                                                                                                                          |

Next.js build-gate refusals in run 6: three (check 11; 12b twice), all followed by a passing retry. No upgrade or bypass (D-10).

## 2. Test-fixture defects found and fixed (test-only; no business assertion changed)

| Defect                                               | Found                                                                                                                                                                                                                                | Fix                                                                                                                                                                                                                                                                      | Evidence                                                                                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Browser, Publication Centre (Phase 3 test 19–21)** | The template test's Monday/Wednesday duties fell on test 19–21's date when the run date made it a template weekday (seen on 2026-11-20).                                                                                             | `91b0c57` skipped Mondays and Wednesdays; review found this could hide a collision. It was replaced by **reserved dates**: test 22–23 at today + 100, the template test from today + 120. `nextDate()`/`advance()` refuse to reach them, independent of worker restarts. | Scheduling suite 13/13. With the template window moved into range, the original collision reproduced and the guard failed fast. Both browser passes 159/159. |
| **Batch 4.1 barrier test**                           | Lazy supertest requests both started after the lock was released, so the expected order was a race.                                                                                                                                  | The first request starts eagerly and is observed waiting on the lock.                                                                                                                                                                                                    | 5/5 consecutive runs.                                                                                                                                        |
| **Phase 3 performance fixture**                      | The assignment-end perf test ended the assignment with the highest random id; when that belonged to the overlap tests' subject Person (about 1 run in 800), their overlapping duties were cancelled (run 6: 0 and 1 overlaps found). | `4d39749`: the end test excludes the subject Person.                                                                                                                                                                                                                     | 10b 14/14 after the fix.                                                                                                                                     |

## 3. Earlier runs (history)

| Run | Code      | Outcome                                                                                                                                                                                                                                                                                                                                                                      |
| --- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `9d56805` | Integration 1,283/1,285: two expected-state tests (the exclusion-constraint inventory; `TRUNCATE workforce_revisions` refused by the foreign-key rule first) were updated deliberately. Stopped for review corrections.                                                                                                                                                      |
| 2   | `921fe5d` | Stopped during integration for re-review corrections (RR1).                                                                                                                                                                                                                                                                                                                  |
| 3   | `92966cc` | Integration 1,288/1,288, perf smoke 14/14, S31 10/10, secrets and backup passed. Build refused. Browser first pass 158/159 (the fixture defect in §2); the second pass stopped at the build gate. After `91b0c57`, both passes were 159/159 (each after one refusal). Audit failed (§4). This was the PR #41 verification before the Owner's closeout decisions.             |
| 4   | `19fb20d` | Stopped after checks 01–09 (all passed): the closeout re-review requested changes.                                                                                                                                                                                                                                                                                           |
| 5   | `5c4d859` | Stopped after checks 01–09 (all passed): the final re-review requested changes.                                                                                                                                                                                                                                                                                              |
| —   | dev       | Targeted runs exposed and fixed: a 500 from the first S1 check (a closed interval carries the transaction's `xmin`); a misplaced test block; a 1 ms flake in the first guard test (one transaction's start compared with another's; fixed before its mutants counted); a coverage re-write that needed its revision; and the container's Docker daemon stopping (restarted). |

## 4. Dependency audit

**Fails at `--audit-level high`: 1 high, 7 moderate. Not passing.** The lockfile and every `package.json` are unchanged from `main`; nothing was upgraded (not authorized).

- **High:** GHSA-7589-6fvf-x4pw, `effect` ≤ 3.22.0, via `apps/api > @prisma/client > prisma > @prisma/config > effect`. Unresolved; assigned to **Batch 4.1B**.
- **Moderate (`next` ≤ 16.4.4), all assigned to the Batch 4.1B Next.js remediation (D-10):**
  - GHSA-mfr8-8qww-v76h
  - GHSA-vc7v-qv4w-wrv8
  - GHSA-7qx7-33qx-rqx2
  - GHSA-f3mh-rxg3-f5g2
  - GHSA-pc58-hwjq-p385
  - GHSA-rhh4-g77r-r9qj
  - GHSA-vvgp-ww4w-46vf

## 5. Targeted evidence

| Item                                              | Result                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assignment-context-history.int-spec.ts`          | 24/24: history, shared instant, H3, direct-SQL integrity, S1/RR1, per-date resolution (midnight on the DST day), `contextAt`, the S4 matrix, unknown legacy context, reconstructed legacy context (4.1A-Q1), lock-barrier race                                                                                                                                                                                     |
| `assignment-context-migration.int-spec.ts`        | 1/1: ten legacy shapes; complete chains split at the migration instant; no existing row changed; constraint and trigger names; repeat deploy                                                                                                                                                                                                                                                                       |
| `transition-instant-guards.int-spec.ts` (4.1A-Q2) | 2/2: seven concurrent transactions on one real boundary (schedule guard, coverage guard and coverage commit check; valid, future, savepoint and missing instants), plus function-level cases (malformed, past, unrelated, no revision, before the transaction start, a revision written inside a savepoint). Run repeatedly during development; each run took about 80–115 s, including the wait for the boundary. |
| Phase 2 and 3 suites                              | Included in check 10 (transfer matrix, Option B, template copy, schedules impact, Move Future Duties, coverage, publication, overlaps, scoped supervision with direct-SQL transfer)                                                                                                                                                                                                                                |

## 6. Mutation testing

Every mutant compiled and ran. Each was applied to a committed tree and restored with `git checkout`.

| Group                       | Mutants                                                                                                                                                                                                                                                                          | Result                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Behavioural (MA1–MA9)       | Day context picks the first interval; authorization by current program; no instant supplied; midnight boundary inclusive; ASSIGNMENT binding bypasses scope; no same-instant pre-check; revision not at the instant; two programs allowed; unknown ignored                       | **All killed**                                                                                                                                                                     |
| Database (MD1–MD10)         | No position guard; no history commit check; no insert guard; no exclusion constraint; version gap ignored; latest mismatch ignored; closed interval reopenable; TRANSITION without revision (twice); update guard without writer flag                                            | **All killed.** MD4 survived the behavioural suite (layered by the commit check) and was killed by the name assertion. MD7 survived first, then was killed after a test was added. |
| Closeout (MQ1–MQ6, MR1–MR7) | Cut function: no window, no upper bound, no lower bound, no history `xmin`, no revision `xmin`, no revision. Schedule guard, coverage guard and coverage commit check each reverted to `now()`. Reconstructed context granting PROGRAM scope. No split at the migration instant. | **All killed by their intended case.** MQ1–MQ4 first ran with a test that had a 1 ms flake; they were re-run after the fix and recorded only then.                                 |

## 7. Independent reviews

See BATCH-4.1A-SECURITY-REVIEW.md, five reviews in total:

- architecture review and security review (§1–§3);
- re-review (§4);
- closeout re-review (§5): changes requested, then fixed;
- final re-review (§6): approve with fixes, then fixed.
