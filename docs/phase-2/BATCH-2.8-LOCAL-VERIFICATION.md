# Phase 2, Batch 2.8 — Local Verification Report

**Why this report exists.** Under the approved local-verification policy, the full suite was run
in the Claude Code development environment. **This is not GitHub CI**; commits are pushed with
`[skip ci]`. GitHub Actions is optional: a passing full local run is the required evidence, and
CI may be run on the PR head when it is available.

## What was verified

| Item            | Value                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.8: PROGRAM and ASSIGNED_PEOPLE scoped authorization backend (decisions P40, P22, P11, P24)                                          |
| Commit verified | `c9805b2e460ee2660e6e6ecc86d8ba1ce4c69360` (branch head at the time of the run). The final **code** commit is `594293b`; later commits are docs only |
| Working tree    | clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                                      |
| Baseline        | `main` at `fc7a652e23fae968d12645f6105c7a1738a9a250` (Batch 2.7 merge)                                                                               |
| Date            | 2026-11-06 (UTC)                                                                                                                                     |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium                                |
| Data            | Synthetic only, in disposable local `*_test` and scratch databases (recreated or dropped by the suite). No production data or credentials            |

This report is committed after the run, so the PR head is this docs-only commit on top of the
verified commit.

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository
root (`DATABASE_URL` pointing at the local `iok_hrms_test` database).

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                                |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | ------------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 7 s      | All matched files use Prettier code style                                             |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 30 s     | No errors, no warnings                                                                |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 11 s     | All packages pass                                                                     |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 9 s      | contracts **122/122** (12 files); web **77/77** (7 files); API **432/432** (37 files) |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Schema valid                                                                          |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                                       |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | All 19 migrations applied (`20261110120000_scoped_authorization` included)            |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 1 s      | No difference detected                                                                |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 1 s      | 19 migrations found; database schema is up to date                                    |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 233 s    | **662/662** tests, **58/58** files, 0 skipped (Batch 2.7: 604/52)                     |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 24 s     | All three built                                                                       |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 170 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky (frontend unchanged)                   |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | <1 s     | No known vulnerabilities                                                              |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | 5 s      | 64 commits scanned; no leaks found                                                    |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 4 s      | All 9 checks PASS (below)                                                             |

### New Batch 2.8 tests (included above)

| File                                           | Tests | Covers                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/access/scope-resolvers.spec.ts`  | 4     | Both resolvers cover what they should and fail closed: other or inactive program, missing facts or scope id, stale, foreign or inactive anchor, not supervising                                                                                                                          |
| `apps/api/test/scoped-access.int-spec.ts`      | 28    | Acceptance A9–A11; cross-program isolation on every read; the role/scope matrix; grant creation and anchors; escalation, transfer and reinstatement; minors and protected details; security-review regressions (findings 1, 2, 3, 5, 6)                                                  |
| `apps/api/test/scope-parity.int-spec.ts`       | 13    | 12 seeded random worlds: for every actor, Person and assignment, `covers()` equals list membership; plus a non-vacuity check                                                                                                                                                             |
| `apps/api/test/scoped-concurrency.int-spec.ts` | 11    | Held transactions: grant revocation vs creation and transfer; role-scope edit; program deactivation vs grant creation; unlink; supervision and assignment ending; concurrent reassignment (one wins); compatibility with the Batch 2.7 locks                                             |
| `apps/api/test/scoped-dates.int-spec.ts`       | 2     | P22 inclusive end and supervision start exactly at Toronto midnight on the 2026 fall-back and 2027 spring-forward days (controlled clock)                                                                                                                                                |
| `apps/api/test/scoped-migration.int-spec.ts`   | 2     | The pre-flight refusal while an unrevoked unit-scope grant exists, and successful apply after revocation; upgrade of a populated Batch 2.7 database with no grant, role, permission or user changed                                                                                      |
| `apps/api/test/scoped-performance.int-spec.ts` | 2     | 5,000 Persons, 15,000 assignments, ~3,000 supervision rows, 2,000 PROGRAM grants: org 15–20 ms, program 19–27 ms, supervisor 15–20 ms in this run; `EXPLAIN` uses `assignments_program_idx`, `assignments_person_idx`, `supervision_supervisor_idx`, `user_role_grants_scope_active_idx` |

The new tests account for the whole increase: unit +4 (428 → 432), integration +58 (604 → 662).

Existing tests changed only where they pinned behaviour that this batch was authorized to
replace:

- `access-catalogue` and `access-enforcement`: DEPARTMENT grants are now refused by the database
  trigger; the in-memory check that a DEPARTMENT grant covers nothing is kept.
- `route-protection`: 7 assignment and assignment-supervision mutation routes now use the
  resource guard `resource:assignments.manage` instead of the organization-only guard.

### Backup and restore rehearsal

```
PASS: fingerprints match
PASS: audit_events still rejects UPDATE and DELETE
PASS: protected legal identity still enforced
PASS: person history append-only, people undeletable, age predicate present
PASS: engagements and assignments undeletable; containment and lifecycle guards present
PASS: account links unique and guarded; ACCOUNT_UNLINKED present
PASS: supervision and oversight undeletable; self, cycle and containment guards present
PASS: no schema drift on the restored database
PASS: prisma migrate status reports the restored database up to date
```

## Intermediate failures, causes and corrections

Recorded as required. Each run after the correction passed; none was resolved by weakening a test.

| Where                                    | Failure                                                                                                            | Cause                                                                                                                                                                                                                  | Correction                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Lint / typecheck                         | `canSee` became async; a `!promise` check would always be false                                                    | Real risk introduced by the refactor                                                                                                                                                                                   | All 17 call sites `await`ed; lint and typecheck pass with no warnings                      |
| `access-catalogue`, `access-enforcement` | Expected DEPARTMENT grants to be insertable                                                                        | Behaviour intentionally changed by the approved migration                                                                                                                                                              | Assertions updated to the trigger refusal; DEPARTMENT still covers nothing                 |
| `scoped-access` (first run)              | A mutation by an actor whose role was revoked mid-test returned `404`, not `403`                                   | Code: the program check ran after the lookup                                                                                                                                                                           | `assertReaches` re-checks the permission inside the transaction before any lookup          |
| `scoped-access`                          | 4 failures                                                                                                         | Test expectations: a fixture colleague already transferred by an earlier test; an org-only permission at PROGRAM is correctly `400`; an account with no grants and revoked/expired grants are `403` at the route guard | Fixtures isolated and expectations corrected to the documented behaviour                   |
| `scoped-access`                          | Ending or cancelling a general supervision relationship the caller cannot list returned `403`, revealing it exists | Code (finding 0)                                                                                                                                                                                                       | Now `404`, identical to an unknown id (`b4debdf`)                                          |
| `scope-parity`                           | World builder aborted on inserts refused by the database guards                                                    | Test harness: random worlds can propose invalid rows                                                                                                                                                                   | Refused inserts are skipped; the non-vacuity check confirms the worlds stay populated      |
| `scoped-dates`                           | `401` after the clock jump to 2027                                                                                 | Sessions legitimately expired over the jump                                                                                                                                                                            | Actors sign in again after the jump                                                        |
| `scoped-performance`                     | Grant-scope plan used a sequential scan                                                                            | The table held only a handful of grants, so the planner preferred a scan                                                                                                                                               | Seeded a realistic 2,000 PROGRAM grants; the plan uses `user_role_grants_scope_active_idx` |
| Security review                          | Findings 1, 2, 3, 5, 6                                                                                             | Code                                                                                                                                                                                                                   | Fixed in `594293b`; see [`BATCH-2.8-SECURITY-REVIEW.md`](BATCH-2.8-SECURITY-REVIEW.md)     |

### Negative controls

- **Parity:** a deliberately broken predicate made all 12 seeds fail;
  the correct predicate passes all 12.
- **Security-review regressions:** the tests for findings 1–3 were run against the code before
  `594293b` and failed, then passed after it.

## Re-verification after the PR #21 review amendments (2026-11-06)

The approved review amendments (Q1–Q5, F4 Option 1) and the fixes from the independent
re-review were verified with the same 15 checks, on the same environment.

| Item            | Value                                                                                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit verified | `42e9d9118621b5538d0c4085481008a048ecf608` (branch head at the time of the run). The final **code** commit is `623004d`; `42e9d91` and this report are docs only |
| Working tree    | clean before and after the run; HEAD unchanged                                                                                                                   |
| Commits added   | `80841fb` decisions; `fe908cf` amendments; `623004d` re-review fixes; `42e9d91` notes                                                                            |

| #   | Check                   | Exit | Duration | Result                                                                              |
| --- | ----------------------- | ---- | -------- | ----------------------------------------------------------------------------------- |
| 1   | Formatting              | 0    | 10 s     | All matched files use Prettier code style                                           |
| 2   | Linting                 | 0    | 36 s     | No errors, no warnings                                                              |
| 3   | Typechecking            | 0    | 13 s     | All packages pass                                                                   |
| 4   | Unit tests              | 0    | 10 s     | contracts **122/122**; web **77/77**; API **432/432** (37 files)                    |
| 5   | Prisma schema           | 0    | 1 s      | Schema valid                                                                        |
| 6   | Fresh database          | 0    | <1 s     | Recreated empty                                                                     |
| 7   | Migrations              | 0    | 2 s      | All **20** migrations applied (`20261111120000_anchor_deactivation_guard` included) |
| 8   | Schema drift            | 0    | 2 s      | No difference detected                                                              |
| 9   | Migration status        | 0    | 1 s      | 20 migrations found; database schema is up to date                                  |
| 10  | API integration         | 0    | 247 s    | **678/678** tests, **59/59** files, 0 skipped (previous run: 662/58)                |
| 11  | Production builds       | 0    | 17 s     | All three built                                                                     |
| 12  | Browser + accessibility | 0    | 180 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky (frontend unchanged)                 |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                                            |
| 14  | Secret scan             | 0    | 4 s      | 69 commits scanned; no leaks found                                                  |
| 15  | Backup and restore      | 0    | 4 s      | All 9 checks PASS                                                                   |

New tests (+16 integration): `scoped-review.int-spec.ts` (15) and one `scoped-migration` test.
Scoped list timings in this run: org 16–20 ms, program 20–28 ms, supervisor 16–22 ms.

### Intermediate failures in this round

| Where                                   | Failure                                                                           | Cause                                                                            | Correction                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `scoped-review` (first run)             | A supervisor grant created during a concurrent Person deactivation returned `500` | Code (Batch 2.8): the anchor Person was read without a lock; the trigger refused | Grant creation reads the anchor Person `FOR SHARE`; now `409`       |
| `scoped-review` (first run)             | Creating assignment supervision returned `400`                                    | Test fixture: open-ended supervision on an assignment with an end date           | The fixture gives the supervision an end date within the assignment |
| `scoped-review`, history race (rewrite) | `ECONNREFUSED`                                                                    | Test harness: supertest requests created but not started until later             | Requests are started immediately                                    |
| Full integration (before the re-review) | None: **677/677** in 59 files                                                     | —                                                                                | —                                                                   |

### Negative controls in this round

- Against the code and schema before `fe908cf`: **9 of the 14** original review tests failed
  (history context, transfer reason, deactivation refusal and database guard, both deactivation
  races, both coverage markers). The other 5 pin behaviour that already held (a revocation
  committed first lets deactivation proceed; back-dated creation widens nothing; organization
  creators unmarked; the minor stays hidden; reactivation after an explicit revocation).
- Against `fe908cf`: the R2 (reinstatement marker) and R4 (expired grant revival) tests failed;
  both pass on `623004d`.

## Re-verification after R1 and R7 (2026-11-06)

R1 (previous-program supervision) and R7 (supervisor-Person visibility), approved in the second
PR #21 review, and the fixes from their independent re-review, verified with the same 15 checks.

| Item            | Value                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit verified | `5067c42d2f9ddc50bde773cb99c872c0538d9511` (branch head at the time of the run; it changes a test fixture only). The final **application code** commit is `a6aeffe`; this report is docs only |
| Working tree    | clean before and after the run; HEAD unchanged                                                                                                                                                |
| Commits added   | `fa4a0cd` decisions; `802e227` R1/R7; `f924a9c`, `01ce900` trigger list; `a6aeffe` re-review fixes; `e7fe43f` notes; `5067c42` race fixture                                                   |

| #   | Check                   | Exit | Duration | Result                                                                                       |
| --- | ----------------------- | ---- | -------- | -------------------------------------------------------------------------------------------- |
| 1   | Formatting              | 0    | 8 s      | All matched files use Prettier code style                                                    |
| 2   | Linting                 | 0    | 31 s     | No errors, no warnings                                                                       |
| 3   | Typechecking            | 0    | 11 s     | All packages pass                                                                            |
| 4   | Unit tests              | 0    | 10 s     | contracts **122/122**; web **77/77**; API **432/432** (37 files)                             |
| 5   | Prisma schema           | 0    | 1 s      | Schema valid                                                                                 |
| 6   | Fresh database          | 0    | <1 s     | Recreated empty                                                                              |
| 7   | Migrations              | 0    | 2 s      | All **21** migrations applied (`20261112120000_assignment_transfer_revision_guard` included) |
| 8   | Schema drift            | 0    | 1 s      | No difference detected                                                                       |
| 9   | Migration status        | 0    | 1 s      | 21 migrations found; database schema is up to date                                           |
| 10  | API integration         | 0    | 252 s    | **694/694** tests, **60/60** files, 0 skipped (previous run: 678/59)                         |
| 11  | Production builds       | 0    | 10 s     | All three built                                                                              |
| 12  | Browser + accessibility | 0    | 175 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky (frontend unchanged)                          |
| 13  | Dependency audit        | 0    | <1 s     | No known vulnerabilities                                                                     |
| 14  | Secret scan             | 0    | 1 s      | 77 commits scanned; no leaks found                                                           |
| 15  | Backup and restore      | 0    | 4 s      | All 9 checks PASS                                                                            |

New tests (+16 integration): `scoped-supervision-visibility.int-spec.ts` (16). Scoped list
timings in this run: org 15–20 ms, program 19–26 ms, supervisor 15–23 ms.

### Intermediate failures in this round

| Where                                       | Failure                                                                                            | Cause                                                                                                                                                                                                                         | Correction                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `scoped-supervision-visibility` (first run) | API transfers returned `500`                                                                       | Code: the new trigger matched the revision by `recorded_at = now()`, but Prisma sets `recorded_at` from the application                                                                                                       | The trigger matches the revision written by the same transaction (`xmin`)                                      |
| `scoped-supervision-visibility` (first run) | `400` on end/cancel                                                                                | Test helper: read the created id from the wrong field                                                                                                                                                                         | Parses the create response schema                                                                              |
| Full integration (after R1/R7)              | `work-migration`: trigger list mismatch (1 of 690)                                                 | The test pins the triggers on `assignments`; the new guard is one                                                                                                                                                             | Guard added to the list (as Batch 2.7 did), in name order after a first misordered attempt                     |
| Full 15-check run on `e7fe43f`              | Check 10 exit 1: `scoped-concurrency`, concurrent transfers (1 of 694); the 14 other checks passed | Test fixture (Batch 2.8): with the Weekend Teacher position, the Weekend transfer was an exact duplicate of T's Weekend assignment whenever it ran first (`409 POSSIBLE_DUPLICATE`), so the outcome depended on request order | The test uses its own position; passed three consecutive runs, then the full rerun above. No assertion changed |

### Negative controls in this round

- Against the code before `802e227` (without the new migration): **10 of the first 12** R1/R7
  tests failed. The 2 that passed pin behaviour that already held (an age-protected supervisor
  is not named without `read_minors`; `/me/assignments` names the worker's supervisors).
- Against `802e227`: the L1 (untrustworthy legacy history) and L3 (replayed create) tests failed;
  both pass on `a6aeffe`.

## Re-verification after L2 (2026-11-06)

L2 (supervision ending on the transfer day hidden from the following day), approved in the third
PR #21 review, and the tests added after its focused re-review, verified with the same 15 checks.

| Item            | Value                                                                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit verified | `ec5adf7dc37fdcddbc1a914ec8736b398e5afe15` (branch head at the time of the run). The final **application code** commit is `e38186c`; `ec5adf7` adds tests and docs; this report is docs only |
| Working tree    | clean before and after the run; HEAD unchanged                                                                                                                                               |
| Commits added   | `0918c4d` decision; `e38186c` L2 (one comparison, `>=` → `>`) and tests; `ec5adf7` re-review tests and report                                                                                |

| #   | Check                   | Exit | Duration | Result                                                               |
| --- | ----------------------- | ---- | -------- | -------------------------------------------------------------------- |
| 1   | Formatting              | 0    | 7 s      | All matched files use Prettier code style                            |
| 2   | Linting                 | 0    | 29 s     | No errors, no warnings                                               |
| 3   | Typechecking            | 0    | 10 s     | All packages pass                                                    |
| 4   | Unit tests              | 0    | 9 s      | contracts **122/122**; web **77/77**; API **432/432** (37 files)     |
| 5   | Prisma schema           | 0    | 1 s      | Schema valid                                                         |
| 6   | Fresh database          | 0    | <1 s     | Recreated empty                                                      |
| 7   | Migrations              | 0    | 2 s      | All **21** migrations applied (no new migration)                     |
| 8   | Schema drift            | 0    | 1 s      | No difference detected                                               |
| 9   | Migration status        | 0    | 1 s      | 21 migrations found; database schema is up to date                   |
| 10  | API integration         | 0    | 250 s    | **697/697** tests, **61/61** files, 0 skipped (previous run: 694/60) |
| 11  | Production builds       | 0    | 11 s     | All three built                                                      |
| 12  | Browser + accessibility | 0    | 172 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky (frontend unchanged)  |
| 13  | Dependency audit        | 0    | <1 s     | No known vulnerabilities                                             |
| 14  | Secret scan             | 0    | 1 s      | 81 commits scanned; no leaks found                                   |
| 15  | Backup and restore      | 0    | 4 s      | All 9 checks PASS                                                    |

New tests (+3 integration): `scoped-transfer-day.int-spec.ts` (controlled clock). Focused suites
before the full run: 110/110 in 8 files (transfer day, supervision visibility, review amendments,
scoped access, parity, concurrency, dates, supervision), then 19/19 after the re-review additions.

### Intermediate failures in this round

| Where                                          | Failure                                                                                                                                                                                                  | Cause                                                                                                                                                                                                                                             | Correction                                                                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scoped-transfer-day` (first run)              | `409` creating supervision                                                                                                                                                                               | Test fixture: one supervisor had overlapping relationships on the same assignment (correctly refused, Batch 2.7)                                                                                                                                  | One supervisor per relationship                                                                                                                   |
| Full 15-check run on `ec5adf7` (first attempt) | Check 10 exit 1 with **697/697 tests passing**: the `work-migration` suite's `afterAll` could not drop its scratch database (`42501 permission denied to terminate process`); the 14 other checks passed | Environment: `DROP DATABASE … WITH (FORCE)` cannot terminate a backend owned by another role (most likely an autovacuum worker on the freshly created scratch database). The cleanup helper predates this batch; no test or product code involved | Rerun unchanged on the same commit: all 15 checks passed (above). Not reproduced; if it recurs, the scratch-database helper should retry the drop |

### Negative control in this round

With the previous comparison (`end_date >= cutoff`), the following-day and subsequent-transfer
tests fail; the transfer-day test passes with both (no change on the transfer day itself).

## Integrity statements

- No test was skipped, disabled, retried or weakened; no threshold or axe rule was changed. The
  scoped suites raise the general request limit (the limiter itself is tested in
  `security.int-spec.ts`).
- The migration is forward-only and adds no column, index, permission or role, and changes no
  existing grant (pinned by `scoped-migration`). No merged migration was edited.
- No frontend code changed.
- No GitHub Actions run was started.

## Limits of this evidence

- A single local run in one environment, not the repository's CI.
- Performance figures are local smoke measurements, not production measurements.
- GitHub Actions is optional under the approved local-verification policy; it may be run on the
  PR head as additional evidence.
