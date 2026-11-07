# Phase 2, Batch 2.10 — Local Verification Report

## Rerun after the PR #23 review decisions (2026-11-07)

Decisions 12–14 were approved. The follow-up added tests and documentation only, with **no
application code change**: commit `0e01a26`. The tests cover:

- qualification visibility versus evidence visibility, including restricted and other-program
  evidence, document-route reachability, verifier citation and eligibility narrowing;
- person-level `programVisible` versus assignment-linked documents across a transfer.

The new evidence test was mutation-checked: with the evidence filter removed it fails.

All 15 checks completed with **exit code 0** on
`0e01a26bdac40526e650d8dba7defea561c0d801`. The working tree was clean before and after the run,
and HEAD was unchanged.

| #   | Check                   | Exit | Duration | Result                                                 |
| --- | ----------------------- | ---- | -------- | ------------------------------------------------------ |
| 1   | Formatting              | 0    | 10 s     | All files use Prettier code style                      |
| 2   | Linting                 | 0    | 37 s     | No errors, no warnings                                 |
| 3   | Typechecking            | 0    | 13 s     | All packages pass                                      |
| 4   | Unit tests              | 0    | 9 s      | contracts 125/125; web 93/93; API 451/451              |
| 5   | Prisma schema           | 0    | 1 s      | Valid                                                  |
| 6   | Fresh database          | 0    | <1 s     | Recreated                                              |
| 7   | Migrations              | 0    | 2 s      | 22 applied                                             |
| 8   | Schema drift            | 0    | 1 s      | No difference                                          |
| 9   | Migration status        | 0    | 1 s      | Up to date                                             |
| 10  | API integration         | 0    | 269 s    | **755/755** tests, 65/65 files (+4 tests: Decision 13) |
| 11  | Production builds       | 0    | 12 s     | All built                                              |
| 12  | Browser + accessibility | 0    | 193 s    | 105/105, 0 flaky                                       |
| 13  | Dependency audit        | 0    | <1 s     | No known vulnerabilities                               |
| 14  | Secret scan             | 0    | 2 s      | 96 commits; no leaks                                   |
| 15  | Backup and restore      | 0    | 4 s      | 9/9 PASS                                               |

No focused security re-review was required: the application code did not change. The behaviour
these tests pin is the earlier security fix L3, which the independent review already covered.

## Original verification (`10265f7`)

**Why this report exists.** Under the approved local-verification policy, the full suite was run
in the Claude Code development environment. **This is not GitHub CI**; commits are pushed with
`[skip ci]`. GitHub Actions is optional and may be run on the PR head when available.

## What was verified

| Item            | Value                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.10: documents, qualifications, eligibility and Google Drive integration (backend)                                     |
| Commit verified | `10265f750b27c677a3f5e9a1b714eb60a336e15c` (the final code commit; this report is docs only)                                           |
| Working tree    | Clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                        |
| Baseline        | `main` at `252c94cff48186156c1e228a2303b49d102bd096` (Batch 2.9 merge)                                                                 |
| Date            | 2026-11-07 (UTC)                                                                                                                       |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium                  |
| Data            | Synthetic only: generated PDF/PNG/JPEG files, the in-memory document store and a mocked Drive API; disposable local `*_test` databases |
| Google Drive    | **Not contacted.** No credentials, no Workspace changes, no live Drive test                                                            |

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository root.

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                           |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | -------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 8 s      | All matched files use Prettier code style                                        |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 35 s     | No errors, no warnings                                                           |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 13 s     | All packages pass                                                                |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 11 s     | contracts **125/125**; web **93/93**; API **451/451** (40 files; was 432)        |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Schema valid                                                                     |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                                  |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | All 22 migrations applied (one added: `20261113120000_documents_qualifications`) |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 1 s      | No difference detected                                                           |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 2 s      | 22 migrations found; database schema is up to date                               |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 288 s    | **751/751** tests, **65/65** files, 0 skipped (Batch 2.9: 697/61)                |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 12 s     | All three built                                                                  |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 198 s    | **105/105** passed, 0 failed, 0 skipped, 0 flaky (no UI change)                  |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | 1 s      | No known vulnerabilities                                                         |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | 1 s      | 94 commits scanned; no leaks found                                               |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 4 s      | All 9 checks PASS                                                                |

### New tests

| File                                            | Tests | Covers                                                                                                                                                                                             |
| ----------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/documents.int-spec.ts`           | 24    | A13 role matrix, minors, downloads, version-ID bypass, upload scope, grant revocation and expiry, transfer protection, versions, verification, archive, expiring, audit; security review H1 and M2 |
| `apps/api/test/documents-security.int-spec.ts`  | 16    | Upload validation, idempotency, storage failures and consistency, reconciliation, database guards, production gating, rate limit                                                                   |
| `apps/api/test/qualifications.int-spec.ts`      | 11    | Configuration, A14 across expiry, evidence rules, scoped eligibility, races                                                                                                                        |
| `apps/api/test/documents-migration.int-spec.ts` | 3     | Fresh install, repeat deploy, populated Batch 2.9 upgrade (only `documents.*` permissions added)                                                                                                   |
| `apps/api/src/documents/storage/*.spec.ts`      | 19    | Mocked Drive API v3, local store, upload validation                                                                                                                                                |

Existing tests changed only where they pinned behaviour this batch changes:

- `route-protection.int-spec.ts`: 32 new routes in its requirement table.
- Four earlier migration-upgrade tests (`account-link`, `scoped`, `supervision`, `work`) now exclude the new `documents.*` permission rows from their "nothing changed" fingerprints, following the existing pattern. The new rows are checked by `documents-migration.int-spec.ts`.
- `permissions.spec.ts` and `delegation.spec.ts`: the new permissions and the EMPLOYEE/SELF exception.

## Intermediate failures, causes and corrections

| Where                          | Failure                                                                                                                | Cause                                                                                                                                                                          | Correction                                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First full integration run     | 6 tests: route-protection table, four migration fingerprints                                                           | New routes and permissions, as designed                                                                                                                                        | Tables and fingerprints updated as above; a dedicated Batch 2.10 migration test added                                                                       |
| Development runs               | Replay with a reused key gave 500; production config test; filename expectation; A14 sessions                          | `peek` raised an access refusal outside a transaction; a test key with identical bytes; supertest strips paths; the clock advance expired sessions                             | `peek` raises `CONFLICT`; random test key; expectation corrected (unit test covers traversal); actors sign in again                                         |
| Independent security review    | H1, M2, L3–L7                                                                                                          | Code                                                                                                                                                                           | Fixed with regression tests (`BATCH-2.10-SECURITY-REVIEW.md`)                                                                                               |
| Full 15-check run on `74609b4` | Check 10: 1 of 751 failed (`concurrent document verifiers and racing versions or archive`); the 14 other checks passed | The test assumed every losing version upload had already stored bytes, but a loser can be refused before storing (no orphan). Archive and version can also win in either order | The test asserts the invariants instead (one winner; every stored object committed with its version or orphaned); passed 3/3 alone, then the full run above |

## Integrity statements

- No test was skipped, disabled, retried or weakened to pass; no threshold or axe rule changed.
- No GitHub Actions run was started.
- No real document, credential, Drive identifier or Workspace configuration was used.

## Limits of this evidence

- A single local run in one environment, not the repository's CI.
- The Google Drive adapter is tested only against a mocked Drive API. `drive.file` sufficiency and live behaviour are untested (`docs/GOOGLE-WORKSPACE-SETUP.md` §5).
- **Not ready for real production documents**: P28 items and P30 (malware scanning) are open, and production document routes answer `503`.
