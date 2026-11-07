# Phase 2, Batch 2.9 — Local Verification Report

**Why this report exists.** Under the approved local-verification policy, the full suite was run
in the Claude Code development environment. **This is not GitHub CI**; commits are pushed with
`[skip ci]`. GitHub Actions is optional; it may be run on the PR head when available.

## What was verified

| Item            | Value                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.9: supervision and scoped-access frontend                                                            |
| Commit verified | `69307d64c71e189674368bcc59b25f0e1ae77d1d` (the final code commit; this report is docs only)                          |
| Working tree    | clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                       |
| Baseline        | `main` at `e83324cd7ed9f0e49880acb6b645eba57c5340b2` (Batch 2.8 merge)                                                |
| Date            | 2026-11-07 (UTC)                                                                                                      |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium |
| Data            | Synthetic only, in disposable local `*_test` databases. No production data or credentials                             |

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository root.

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                           |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | -------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 8 s      | All matched files use Prettier code style                                        |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 33 s     | No errors, no warnings                                                           |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 11 s     | All packages pass                                                                |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 10 s     | contracts **122/122**; web **93/93** (8 files; Batch 2.8: 77/7); API **432/432** |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Schema valid                                                                     |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                                  |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | All 21 migrations applied (none added in this batch)                             |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 1 s      | No difference detected                                                           |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 1 s      | 21 migrations found; database schema is up to date                               |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 256 s    | **697/697** tests, **61/61** files, 0 skipped (unchanged API)                    |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 10 s     | All three built (`/team` included)                                               |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 192 s    | **105/105** passed, 0 failed, 0 skipped, 0 flaky (Batch 2.8: 86)                 |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | 1 s      | No known vulnerabilities                                                         |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | 1 s      | 89 commits scanned; no leaks found                                               |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 3 s      | All 9 checks PASS                                                                |

### New tests

| File                                 | Tests | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web/src/lib/access-ui.spec.ts` | 16    | Unit-scope permission helpers, My Team navigation and breadcrumbs, grantable roles and scopes (no DEPARTMENT), ASSIGNED_PEOPLE availability, scope labels, role-change computation (no scope loss; DEPARTMENT kept unless scopes change; consequential changes), permission availability, supervision ordering, grouping and actions, oversight actions, My Team coverage and views                                                                                                                                                                          |
| `apps/web/e2e/scoped-ui.e2e.ts`      | 19    | A9 (School and Weekend managers, isolation, R7), A10 (ASSIGNED_PEOPLE), A11; supervision create, PRIMARY conflict, end, cancel; general supervision for fixed-term work (review H1); program-manager assignment supervision with a scoped picker; protected minors; oversight without and with a grant, and on My Team (M1); PROGRAM and ASSIGNED_PEOPLE grants with review (M2); revoked and expired grants; role-editor scope preservation and confirmation; Employee and Payroll refusals; empty state; phone layout; keyboard and picker focus (M3); axe |

Existing tests changed only where they pinned behaviour this batch was asked to change:
`admin.e2e.ts` (the grant review step; the role-change confirmation). Test-harness change:
a shared `dropDatabase` helper (below).

Screenshots (`docs/screenshots/phase-2/batch-2.9/`, 15, device scale 2) were captured with the
separate `screenshots` Playwright project.

## Intermediate failures, causes and corrections

| Where                          | Failure                                                                                                                                                                | Cause                                                                                                                                                                        | Correction                                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scoped-ui` (first run)        | 5 of 18                                                                                                                                                                | Test selectors (strict matches for "Supervisors" and "Cancelled"); a review-step text matched before the grant was made; Payroll Staff was offered My Team                   | Selectors made exact; the test waits for the dialog to close; **design change:** My Team only for program or supervisor grant holders (organisation-wide readers use the directory) |
| `scoped-ui` (second run)       | 3                                                                                                                                                                      | "My team" link ambiguous; fixture linked a Person already linked to another account; My Record did not show supervisors                                                      | Exact selector; another Person; **feature:** My Record names the worker's own supervisors (returned by `/me/assignments` since Batch 2.7)                                           |
| Full browser suite             | 2 in `admin.e2e.ts`                                                                                                                                                    | The grant review step and the role-change confirmation                                                                                                                       | Tests updated to the new steps without weakening any assertion                                                                                                                      |
| Independent review             | H1, M1–M4, L1, L4, L7                                                                                                                                                  | Code                                                                                                                                                                         | Fixed; H1, M1, M3 browser tests fail against the previous code                                                                                                                      |
| Full 15-check run on `f7a08f3` | Check 10 exit 1 with **697/697 tests passing**: `account-link-performance` could not drop its scratch database (`42501`); the 14 other checks passed (browser 105/105) | Environment: `DROP DATABASE … WITH (FORCE)` cannot terminate a backend owned by another role (most likely an autovacuum worker); the same failure occurred once in Batch 2.8 | A shared `dropDatabase` helper retries only on `42501` (up to ~5 s); every other error still fails. Affected suites 35/35, then the full run above                                  |

## Integrity statements

- No test was skipped, disabled, retried or weakened; no threshold or axe rule was changed.
- No backend, contract, migration or data change; the API test change is the cleanup helper only.
- No GitHub Actions run was started.

## Limits of this evidence

- A single local run in one environment, not the repository's CI.
- Browser tests use the production build and a disposable database; real-device testing and a
  human UI review remain for the owner.
