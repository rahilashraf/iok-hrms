# Phase 2, Batch 2.7 — Local Verification Report

**Why this report exists.** GitHub Actions minutes are exhausted for this account, so under the
approved local-verification policy the full suite was run in the Claude Code development
environment. **This is not GitHub CI**; commits are pushed with `[skip ci]`, and CI must be
run once on the PR head when the allowance resets, before merging.

## What was verified

| Item            | Value                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.7: supervision and oversight backend (decisions P21, P33, P41, P45)                                          |
| Commit verified | `750eefb9f9b1520002bd5841b108c3c90cac50a0` (the implementation commit)                                                        |
| Working tree    | clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                               |
| Baseline        | `main` at `68ddaeed646ff3eb36ff5ae810a4d23924200d15` (Batch 2.6 merge)                                                        |
| Date            | 2026-11-06 (UTC)                                                                                                              |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16 (local); Playwright with the pre-installed Chromium            |
| Data            | Synthetic only, in disposable local `*_test` databases (recreated or dropped by the suite). No production data or credentials |

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository
root (`DATABASE_URL` pointing at the local `iok_hrms_test` database).

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                                |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | ------------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 7 s      | All matched files use Prettier code style                                             |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 33 s     | No errors, no warnings                                                                |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 12 s     | All packages pass                                                                     |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 10 s     | contracts **122/122** (12 files); web **77/77** (7 files); API **428/428** (36 files) |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Schema valid                                                                          |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                                       |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | All 16 migrations applied (including `20261109120000_supervision_oversight`)          |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 2 s      | No difference detected                                                                |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 1 s      | 16 migrations found; database schema is up to date                                    |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 176 s    | **589/589** tests, **52/52** files (Batch 2.6: 555/48)                                |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 25 s     | All three built                                                                       |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 178 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky (unchanged frontend, new contracts)    |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | 1 s      | No known vulnerabilities                                                              |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | 4 s      | 50 commits scanned; no leaks found                                                    |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 4 s      | All 9 checks PASS (below)                                                             |

### New Batch 2.7 tests (included above)

| File                                                | Tests | Covers                                                                                                                                  |
| --------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/supervision.spec.ts`        | 7     | Routes, kinds and roles, strict requests, required reasons, no access or tier-2 fields in responses, revision and audit catalogues      |
| `apps/api/src/workforce/supervision-guards.spec.ts` | 3     | Every mapped guard message is raised verbatim by the migration; midnight-retry messages                                                 |
| `apps/api/test/supervision.int-spec.ts`             | 22    | Acceptance, P33, P41, self-designation (audited), permissions, age protection, no access by designation, cascades, DB guards, oversight |
| `apps/api/test/supervision-concurrency.int-spec.ts` | 8     | 2-, 4- (disjoint, held transaction) and 12-Person cycles; mutual pairs; two PRIMARYs; end vs add; deactivation vs add                   |
| `apps/api/test/supervision-migration.int-spec.ts`   | 2     | Fresh install and idempotency; upgrade of a populated Batch 2.6 database with no existing row, permission, role or grant changed        |
| `apps/api/test/supervision-performance.int-spec.ts` | 2     | 5,000 Persons, 15,000 assignments, ~3,000 supervision rows: reads in 33–109 ms locally; `EXPLAIN` uses the three supervision indexes    |

Existing tests changed only where they pinned behaviour that this batch was authorized to
replace: `supervisedByMe` used to be refused with `400` (now it filters; malformed values are
still `400`), the list of triggers on `assignments` (one new guard), and the route-protection
table (10 new routes, each with an explicit requirement).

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

The fingerprint now includes `supervision_relationships` and `program_oversight` (the source
held supervision and oversight rows created by the integration suite).

## Integrity statements

- No test was skipped, disabled, retried or weakened; no threshold or axe rule was changed. The
  only test-configuration change is a higher general request limit in the two new functional
  suites that make many calls (the limiter itself is tested in `security.int-spec.ts`).
- The migration is additive: no existing column, permission, role, grant or row changes (pinned
  by the upgrade test). No frontend code changed.
- No GitHub Actions run was started.

## Limits of this evidence

- A single local run in one environment, not the repository's CI.
- Performance figures are local smoke measurements, not production measurements.
- **Required follow-up:** when the Actions allowance resets, run CI once on the PR head and
  confirm all three jobs pass before merging.
