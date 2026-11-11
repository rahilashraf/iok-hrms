# Phase 3, Batch 3.3 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. Commits
carry `[skip ci]`, and no GitHub Action was triggered.

| Item            | Value                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.3: overlap detection and authorization (backend only)                                                 |
| Commit verified | `6840d1ff6716316a644c3de960d658955f9408c0`, the **final product-code commit**. Later commits change documentation only |
| Working tree    | Clean at the start of the run (`dirty=0`)                                                                              |
| Baseline        | `main` at `f739ae923a3cbcd94a6d8f8fa474fb52bd8bdc69` (Batch 3.2, PR #29)                                               |
| Date            | 2026-11-11 (UTC)                                                                                                       |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** in a disposable local container; non-superuser owner role   |
| Data            | Synthetic only; disposable `*_test` databases                                                                          |
| Production      | **Not touched.** No Railway access, no deployment, no change to production data                                        |

## The 15 checks (`6840d1f`)

| #   | Check                         | Exit | Duration | Result                                                                             |
| --- | ----------------------------- | ---- | -------- | ---------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 12 s     | Clean                                                                              |
| 2   | Linting                       | 0    | 42 s     | No errors, no warnings                                                             |
| 3   | Typechecking                  | 0    | 16 s     | All packages                                                                       |
| 4   | Unit tests                    | 0    | 12 s     | contracts **148/148**, web **102/102**, API **501/501**                            |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                              |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                                              |
| 7   | Migrations                    | 0    | 2 s      | **36** migrations, applied as the non-superuser owner                              |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                      |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                         |
| 10  | API integration               | 0    | 1,195 s  | **1,025/1,025** tests in **91/91** files, none skipped (3.2: 985 in 88)            |
| 11  | Production builds             | 0    | 13 s     | All three                                                                          |
| 12  | Browser + accessibility       | 0    | 352 s    | **130/130**                                                                        |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                           |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 1 s      | 212 commits; no leaks                                                              |
| 15  | Backup and restore            | 0    | 8 s      | All 11 PASS, including the overlap authorization tables, guards and O4 constraints |

### Earlier runs in this batch, kept for the record

**Run on `07d496a`: stopped at check 4.** A contracts test failed because it pins the publication problem and warning code sets to their 3.2 values. The pin was updated to the approved 3.3 additions, and contract tests for the overlap schemas were added (`dd081a9`).

**Run on `dd081a9`: 14 of 15 checks passed.** Integration passed 1,024 of 1,025. The one failure was a pin in `scheduling-migration.int-spec.ts` that lists every exclusion constraint and did not yet include `overlap_authorizations_temporary_key`. The pin was updated in `6840d1f`.

Neither failure was a behaviour defect, and no test was weakened or skipped.

## Batch 3.3 evidence beyond the 15 checks

All of the following are included in checks 4 and 10 unless stated otherwise.

| Area                     | Evidence                                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acceptance SA23–SA30     | `schedules-overlaps.int-spec.ts`: **20 tests** (listed below)                                                                                                                                                   |
| Races                    | `schedules-overlaps-concurrency.int-spec.ts`: **9 races**, 10 laps each. Every lap's outcome is one of the documented ones, and the invariant view stays empty (races listed below)                             |
| Migration and direct SQL | `overlap-migration.int-spec.ts`: **9 tests** (listed below)                                                                                                                                                     |
| Unit                     | `overlap.service.spec.ts`: 7 tests of the BUSY projection and location comparison. `schedules.spec.ts`: 4 tests of the overlap contracts                                                                        |
| Pins                     | Route protection: 4 routes. Permission catalogue: `schedules.approve_overlap`. Phase 2 acceptance list of active permissions. Upgrade fingerprints of 10 migration tests. Exclusion-constraint list             |
| Mutation testing         | **28 of 28 mutants killed** (listed below)                                                                                                                                                                      |
| Performance (S31)        | 11/11 tests. Overlap check per duty: p50 **3 ms**, p95 **8 ms** (target ≤ 20 ms). Program-month publication of 3,000 changes: **1.70 s** (target ≤ 5 s). See [`../perf/phase-3-3.3.md`](../perf/phase-3-3.3.md) |
| Security review          | Independent and read-only. **0 Critical, 0 High.** One Medium and five Low findings, all fixed with regression tests. See [`BATCH-3.3-SECURITY-REVIEW.md`](BATCH-3.3-SECURITY-REVIEW.md)                        |
| Backup and restore       | Check 15. The new tables refuse `TRUNCATE` after restore; the guard triggers and the O4 constraints are present; the invariant view is empty; no drift                                                          |

**Acceptance tests in `schedules-overlaps.int-spec.ts`:**

- School and Hifdh duties; adjacency (half-open intervals); overnight duties; the spring DST transition.
- The publication gate, with no disclosure of the other side.
- Each authorization kind:
  - STANDING, including the O4 duplicate check and the accounting boundary;
  - TEMPORARY dates;
  - ONE_TIME interval binding (O1);
  - STANDING bound to the programs at approval, so a transfer voids it (O2).
- Revocation's `affected` list, with published history unchanged.
- Different work locations.
- Self-approval, refused in both the API and the database.
- A one-program approver; age protection.
- Organization-managed slots.
- BUSY projection and leakage.
- Pagination (L1) and a malformed cursor (L4).
- Workforce-impact successors, with a control case.

**Races in `schedules-overlaps-concurrency.int-spec.ts`:**

- conflicting STANDING approvals;
- TEMPORARY approvals, overlapping and disjoint;
- approve vs revoke;
- approve vs publish;
- revoke vs publish;
- the security review's M1 interleaving (a duty created for another Person during a publication, plus a revocation);
- ONE_TIME approval vs an edit of a named duty;
- approval vs assignment cancellation;
- approval vs the approver losing the grant, or the Person becoming age-protected.

**Migration tests in `overlap-migration.int-spec.ts`:**

- a fresh install, and a repeat deploy that applies nothing;
- an upgrade from the 3.2 head with overlapping drafts, in which no existing row changes;
- direct-SQL invariants:
  - a new authorization is ACTIVE at version 1, with the assignments' programs;
  - no self-approval or self-revocation;
  - immutability, a single revocation, and no delete;
  - the O4 duplicate refusals;
  - ONE_TIME names duties of its own pair, at least one of each, append-only;
  - both assignments must be active.

**Mutation testing, 28 of 28 killed:**

- **21 source mutants**, covering:
  - detection: half-open intervals, ACTIVE status, O2 programs, organization-managed slot rule, TEMPORARY dates, ONE_TIME containment;
  - classification, and the BUSY and `authorizationId` projection;
  - approval: both programs, self-approval, visibility;
  - revocation: version, organization scope, `affected`;
  - recorded-program visibility;
  - the publication and preview gates, the location warning, and held successors.
- **7 database-guard mutants**: self-approval, self-revocation, an immutable column, single revocation, no delete, the ONE_TIME commit check, and the STANDING duplicate index.
- **Survivors on the first pass:** two source mutants and two database mutants.
  - The tests were strengthened: the read-only caller check now uses the published view, and a test now tries to rewrite the record while revoking it.
  - Two mutants were respecified because the originals were too weak or produced an invalid migration.
  - After that, all were killed.
- **Not mutated:** the M1 backstop (`409` when a member's Person is not locked). It is reachable only in a narrow race window and is covered by the M1 race lap.

## Owner acceptance round (PR #30, 2026-11-11)

Changes since `6840d1f`:

- **P33-15 (`47302ad`):** approval metadata is withheld from readers who do not approve both
  recorded programs.
- **Requirement 2 (`47302ad`):** a test for ONE_TIME authorization against Salah timetable
  changes.
- **Re-review fixes (`5543cc6`):** the fail-open `approvalDetails` default is removed, and the
  timetable and revocation-metadata tests are stronger.

**Final product-code commit: `5543cc678b1dce86f69e84d48d8b32981e445bcc`.**

### The 15 checks, acceptance round

The run was on HEAD `3ad5206b5db32d0f52664269442df0693f53a00d`, with a clean working tree. Its
code is identical to `5543cc6`: `3ad5206` adds documentation only.

| #   | Check                   | Exit | Duration | Result                                                  |
| --- | ----------------------- | ---- | -------- | ------------------------------------------------------- |
| 1   | Formatting              | 0    | 11 s     | Clean                                                   |
| 2   | Linting                 | 0    | 36 s     | No errors, no warnings                                  |
| 3   | Typechecking            | 0    | 12 s     | All packages                                            |
| 4   | Unit tests              | 0    | 10 s     | contracts **148/148**, web **102/102**, API **501/501** |
| 5   | Prisma validate         | 0    | 1 s      | Valid                                                   |
| 6   | Fresh database          | 0    | 0 s      | Dropped and recreated                                   |
| 7   | Migrations              | 0    | 2 s      | **36** migrations                                       |
| 8   | Drift                   | 0    | 1 s      | No difference                                           |
| 9   | Migration status        | 0    | 1 s      | Up to date                                              |
| 10  | API integration         | 0    | 1,146 s  | **1,026/1,026** tests, **91/91** files, none skipped    |
| 11  | Production builds       | 0    | 11 s     | All three                                               |
| 12  | Browser + accessibility | 0    | 328 s    | **130/130**                                             |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                |
| 14  | Secret scan             | 0    | 1 s      | 217 commits; no leaks                                   |
| 15  | Backup and restore      | 0    | 7 s      | All 11 PASS                                             |

**Run on HEAD `3ad5206` (same code as `5543cc6`), recorded for completeness.** 14 of 15 checks
passed. Integration passed 1,025 of 1,026. The one failure was the performance assertion on the
program-month preview: its p95 was 3,112 ms against a 2,500 ms limit, with a p50 of 516 ms.

- In that same run, the overlap gate measured p50 75 ms and p95 91 ms.
- With 20 samples, the p95 is the slowest run, so this was a single outlier under parallel load.
  A plan regression would make every run from the sixth onward slow, not just one.
- No product code in the publication path changed in this round.
- Re-running the performance suite on its own, on the same code, passed 11 of 11:
  - preview p50 546 ms and p95 609 ms;
  - overlap gate p95 104 ms;
  - publication 1.36 s;
  - one-duty check p50 3 ms.
- The complete 15-check run above then passed with a preview p95 of 689 ms.
- The threshold was not changed.

**Acceptance-round tests and mutants.**

- The overlap suite has 21 tests.
- New tests:
  - a ONE_TIME authorization against Salah timetable changes: shorten, move, re-approve, then
    extend;
  - approval metadata `WITHHELD` for ordinary readers and `FULL` for approvers, including after a
    revoke and on an idempotent replay.
- Mutants killed:
  - M10: approval by one program;
  - M22: metadata returned to every reader;
  - M23, M24, M26, M27: individual fields not withheld;
  - M25: slot-side ONE_TIME containment;
  - M06 re-run.
- In total, **35 of 35** mutants are killed across the batch.
