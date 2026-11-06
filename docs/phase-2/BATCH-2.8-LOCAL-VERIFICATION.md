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
