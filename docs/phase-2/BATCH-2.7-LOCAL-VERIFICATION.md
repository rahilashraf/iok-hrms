# Phase 2, Batch 2.7 — Local Verification Report

**Why this report exists.** GitHub Actions minutes are exhausted for this account, so under the
approved local-verification policy the full suite was run in the Claude Code development
environment. **This is not GitHub CI**; commits are pushed with `[skip ci]`. Under the approved
local-verification policy, GitHub Actions is optional: a passing full local run is the required
evidence, and CI may be run on the PR head when the allowance resets.

## What was verified

| Item            | Value                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.7: supervision and oversight backend (decisions P21, P33, P41, P45)                                                                      |
| Commit verified | `091a0d72ecb1896a843ec196e1dd0ecdfdc2d54c` (the final code commit). Earlier full runs: `750eefb` and `157407b` passed; `6acfdf9` failed one check (below) |
| Working tree    | clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                                           |
| Baseline        | `main` at `68ddaeed646ff3eb36ff5ae810a4d23924200d15` (Batch 2.6 merge)                                                                                    |
| Date            | 2026-11-06 (UTC)                                                                                                                                          |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16 (local); Playwright with the pre-installed Chromium                                        |
| Data            | Synthetic only, in disposable local `*_test` databases (recreated or dropped by the suite). No production data or credentials                             |

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository
root (`DATABASE_URL` pointing at the local `iok_hrms_test` database).

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                                |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | ------------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 7 s      | All matched files use Prettier code style                                             |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 31 s     | No errors, no warnings                                                                |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 12 s     | All packages pass                                                                     |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 10 s     | contracts **122/122** (12 files); web **77/77** (7 files); API **428/428** (36 files) |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Schema valid                                                                          |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                                       |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | All 18 migrations applied (the three Batch 2.7 migrations included)                   |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 1 s      | No difference detected                                                                |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 1 s      | 18 migrations found; database schema is up to date                                    |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 185 s    | **604/604** tests, **52/52** files, 0 skipped (Batch 2.6: 555/48)                     |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 11 s     | All three built                                                                       |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 172 s    | **86/86** passed, 0 failed, 0 skipped, 0 flaky                                        |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | 1 s      | No known vulnerabilities                                                              |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | <1 s     | 55 commits scanned; no leaks found                                                    |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 4 s      | All 9 checks PASS (below)                                                             |

### New Batch 2.7 tests (included above)

| File                                                | Tests | Covers                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/contracts/src/supervision.spec.ts`        | 7     | Routes, kinds and roles, strict requests, required reasons, no access or tier-2 fields in responses, revision and audit catalogues                                                                                                                                                                                                               |
| `apps/api/src/workforce/supervision-guards.spec.ts` | 3     | Every mapped guard message is raised verbatim by the migration; midnight-retry messages                                                                                                                                                                                                                                                          |
| `apps/api/test/supervision.int-spec.ts`             | 22    | Acceptance, P33, P41, self-designation (audited), permissions, age protection, no access by designation, cascades, DB guards, oversight                                                                                                                                                                                                          |
| `apps/api/test/supervision-concurrency.int-spec.ts` | 22    | Cycles (2, 4 disjoint, 12); mutual pairs (API and SQL); PRIMARY and same-supervisor duplicates via SQL (boundary dates, history, cancelled rows, commit/rollback interleavings, other targets, deadlock burst); end vs add; deactivation vs add; oversight races via the API and SQL; deactivation and cancellation during an uncommitted insert |
| `apps/api/test/supervision-migration.int-spec.ts`   | 3     | Fresh install and idempotency; upgrade of a populated Batch 2.6 database with no existing row, permission, role or grant changed; the PRIMARY guard migration refuses existing violations, then applies once they are resolved                                                                                                                   |
| `apps/api/test/supervision-performance.int-spec.ts` | 2     | 5,000 Persons, 15,000 assignments, ~3,000 supervision rows: reads in 33–109 ms locally; `EXPLAIN` uses the three supervision indexes                                                                                                                                                                                                             |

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

## Merge-review audit: concurrent overlapping designations (2026-11-06)

| Question                                                                   | Finding                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API: two simultaneous overlapping finite designations                      | **Safe before and after:** exactly one `201`, one `409` (3 rounds). The API locks the Person row `FOR UPDATE`, which serializes them                                                                                                                                                 |
| PostgreSQL directly, controlled interleaving                               | **Defect before the fix:** with the first insert held uncommitted, a second overlapping insert on another connection did not wait (36 ms) and **both committed** (count 2). The guard's row locks are shared and the partial unique index covers only open-ended designations        |
| Same class elsewhere                                                       | The P41 same-program mutual check had the same gap in direct SQL (both of a mutual pair committed). The cycle check was already serialized by an advisory lock                                                                                                                       |
| Fix (`157407b`, migration `20261109130000_program_oversight_overlap_lock`) | Replaces only the guard functions: a transaction advisory lock on (program, Person, role) for oversight and on (unordered Person pair, program) for assignment supervision and transfers, taken before the check. No rule, column, constraint, index or row changes                  |
| After the fix                                                              | The second insert waits for the first, then is refused when it commits (exactly one succeeds) or proceeds when it rolls back. Disjoint dates for the same key wait briefly and succeed; another role, Person or program never waits                                                  |
| Program deactivation, Person deactivation, cancellation                    | Deactivation during an uncommitted designation waits on the row lock, then is refused (`409`); an uncommitted cancellation is not relied on (a concurrent overlapping create is refused), and once committed the dates are free. Ends only shorten, so they cannot create an overlap |
| Approved rules                                                             | P33, P41 and P45 unchanged; no permission, role or grant changed (permission review in `BATCH-2.7-NOTES.md`)                                                                                                                                                                         |

Evidence: the two SQL oversight tests failed against the previous guard (the second insert did
not wait); with the fix every concurrency test passes. The mutual-pair defect was reproduced
with two `psql` sessions before the fix.

## Merge-review follow-up: PRIMARY and duplicate rules in the database (2026-11-06)

| Question                               | Finding                                                                                                                                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Possible in direct SQL before the fix? | **Yes.** Reproduced on `12edda9`: two overlapping PRIMARY supervisors and a second overlapping relationship from the same supervisor on one assignment were all accepted (the API already refused them)                                    |
| Enforcement (`6acfdf9`)                | Forward-only migration `20261109140000_supervision_primary_overlap_guard`: the same two checks in `supervision_guard` on INSERT, after an advisory lock keyed on the target. No new column, no exclusion constraint, no change for updates |
| Preserved                              | Unlimited distinct SECONDARY supervisors; the same supervisor on other targets; cross-program mutual supervision; ended and cancelled history; non-overlapping periods (inclusive end: day D overlaps a start on D, not on D + 1)          |
| Concurrency                            | A second insert for the same target waits; it is refused when the first commits and proceeds when it rolls back; other assignments never wait. Six concurrent same-supervisor inserts: exactly one created                                 |
| Existing data                          | The migration refuses to apply, changing nothing, if ACTIVE rows already violate the rules; after explicit resolution it applies (tested). It refused on a local database still holding the reproduction rows, as intended                 |
| Lock order and deadlocks               | Inserts: assignment row → Person rows → target lock → pair or cycle lock; transfers: assignment row → pair locks in key order. No inverted order between single-row operations; a burst of mixed concurrent inserts produced no deadlock   |

**Failed run, recorded:** the full run on `6acfdf9` failed check 10 (one file): the seed of
`supervision-performance.int-spec.ts` assigned supervisors pseudo-randomly over random ids and
produced a same-program mutual pair, which P41 correctly refuses (its 2 tests did not run).
Earlier runs had avoided such a pair by chance. `091a0d7` changes only that seed (supervisors'
own assignments are never supervised targets; same volume, assertions and limits); the test
passed three consecutive times, then the full suite passed on `091a0d7`.

## Integrity statements

- No test was skipped, disabled, retried or weakened; no threshold or axe rule was changed. The
  only test-configuration change is a higher general request limit in the two new functional
  suites that make many calls (the limiter itself is tested in `security.int-spec.ts`).
- The migrations are additive: no existing column, permission, role, grant or row changes (pinned
  by the upgrade test); the fix migration only replaces guard functions. No frontend code
  changed.
- No GitHub Actions run was started.

## Limits of this evidence

- A single local run in one environment, not the repository's CI.
- Performance figures are local smoke measurements, not production measurements.
- GitHub Actions is optional under the approved local-verification policy; it may be run on the
  PR head once the allowance resets, as additional evidence.
