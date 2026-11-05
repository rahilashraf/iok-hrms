# Phase 2, Batch 2.6 — Local Verification Report (PR #19)

**Why this report exists.** GitHub Actions could not run for PR #19 because the account's
monthly Actions minutes are exhausted (all jobs were refused before a runner was assigned:
`runner_id: 0`, no steps, 0 billable ms, on attempts 1–3 of run 42106358576). As instructed by
the repository owner, the full verification suite was run in the Claude Code development
environment instead. **This is not GitHub CI.** GitHub Actions must be re-run once the
allowance resets; this report does not claim a CI pass.

## What was verified

| Item            | Value                                                                                                                                                                                                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request    | rahilashraf/iok-hrms#19 (Phase 2, Batch 2.6: Workforce frontend)                                                                                                                                                                                                                                      |
| Commit verified | `4af0f0e4ba78f984b93cd5b354863276b44a7679` (the PR head after the protected-details security fix; equal to `origin/claude/nifty-volta-0qn5za`). An earlier full run on `541d7c0` also passed (83 browser tests); this report records the run on the final code commit                                 |
| Working tree    | clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                                                                                                                                                                                       |
| Baseline        | `main` at `19a8b71609d3180fb67b18b5de2d96b75c7e20f4`                                                                                                                                                                                                                                                  |
| Date            | 2026-11-05 (UTC)                                                                                                                                                                                                                                                                                      |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium                                                                                                                                                                                 |
| Data            | Synthetic only. Disposable local databases `iok_hrms_test` (integration, recreated before the run) and `iok_hrms_e2e_test` (browser tests, dropped and recreated by `e2e/prepare-db.ts`); the backup rehearsal restores into and then drops a disposable database. No production data or credentials. |

This report is a documentation-only addition committed on top of the verified commit; it
changes no code or test.

## Results

All 15 checks completed with **exit code 0**. Each ran as a separate process; the command is
exactly as executed from the repository root (environment: `DATABASE_URL` pointing at the local
`iok_hrms_test` database, `NODE_ENV=test`).

| #   | Check                   | Command                                                                                                      | Exit | Duration | Result                                                                                                                               |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------ | ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Formatting              | `pnpm format:check`                                                                                          | 0    | 6 s      | All matched files use Prettier code style                                                                                            |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                                    | 0    | 27 s     | No errors, no warnings                                                                                                               |
| 3   | Typechecking            | `pnpm typecheck`                                                                                             | 0    | 10 s     | All packages pass                                                                                                                    |
| 4   | Unit tests              | `pnpm test`                                                                                                  | 0    | 8 s      | contracts **115/115** (11 files); web **77/77** (7 files); API **425/425** (35 files)                                                |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                                         | 0    | <1 s     | Schema valid                                                                                                                         |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE iok_hrms_test'` | 0    | <1 s     | Recreated empty                                                                                                                      |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                                        | 0    | 1 s      | All 15 migrations applied                                                                                                            |
| 8   | Schema drift            | `pnpm db:drift`                                                                                              | 0    | 1 s      | No difference detected                                                                                                               |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                             | 0    | 1 s      | 15 migrations found; database schema is up to date                                                                                   |
| 10  | API integration         | `pnpm test:integration`                                                                                      | 0    | 135 s    | **555/555** tests, **48/48** files                                                                                                   |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                                           | 0    | 11 s     | All three built; web routes include `/workforce`, `/workforce/new`, `/workforce/people/[id]`, `/workforce/assignments`, `/my-record` |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`               | 0    | 165 s    | **85/85** passed, 0 failed, 0 skipped, 0 flaky                                                                                       |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                                       | 0    | <1 s     | No known vulnerabilities                                                                                                             |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                                          | 0    | 1 s      | 44 commits scanned; no leaks found                                                                                                   |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                                   | 0    | 3 s      | All 8 checks PASS (below)                                                                                                            |

### Browser tests by file (85)

| File                  | Tests  | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a11y.e2e.ts`         | 6      | Phase 1 axe suite                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `admin.e2e.ts`        | 16     | Users, invitations, roles, delegation, sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `auth.e2e.ts`         | 11     | Sign-in, MFA, enrollment, recovery, sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `links.e2e.ts`        | 3      | Activation and reset links                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `organization.e2e.ts` | 17     | Batch 2.2 organization pages (incl. axe)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `phase1.e2e.ts`       | 9      | Phase 1 boundaries and audit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `proxy.e2e.ts`        | 3      | Same-origin forwarding, CSRF                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `shell.e2e.ts`        | 3      | Sidebar, mobile drawer, account menu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `workforce.e2e.ts`    | **17** | Batch 2.6: navigation and permission boundaries; Add Person; duplicate confirmation (visible and hidden); A1–A3 + A20; A4–A6; A7 (without supervision, Batch 2.7); end, cancel, transfer; stale edit; protected reveal/concealment (audited, no storage leak); A12; A8 (link, My Record, SELF only via `/me/*`, unlink); deactivation warning; assignment list and 503 retry; **axe at 1440, 820, 390 and 320 px with no horizontal overflow**; keyboard dialog focus; **protected details never re-displayed by a late response** (hide during the initial reveal, hide during the post-edit re-read, another Person opened mid-request; My record likewise) |

Accessibility: the axe checks (WCAG 2.0–2.2 A/AA tags) in `a11y.e2e.ts`, `organization.e2e.ts`
and `workforce.e2e.ts` reported **zero violations**; none is disabled or excluded.

### Backup and restore rehearsal

```
PASS: fingerprints match
PASS: audit_events still rejects UPDATE and DELETE
PASS: protected legal identity still enforced
PASS: person history append-only, people undeletable, age predicate present
PASS: engagements and assignments undeletable; containment and lifecycle guards present
PASS: account links unique and guarded; ACCOUNT_UNLINKED present
PASS: no schema drift on the restored database
PASS: prisma migrate status reports the restored database up to date
```

(Source `iok_hrms_test`, dump 704 KB; the restored database and the dump were removed.)

## Security review: protected-details UI (2026-11-05)

| Question                                            | Finding                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Does hiding clear the displayed information?        | Yes, before and after the fix: values are held only in component state and set to null on hide.                                                                                                                                                                                                                                                                                                              |
| Can an in-flight request restore data after hiding? | **Yes, before the fix (defect).** On a person profile, saving a protected-details edit starts a re-read; clicking "Hide protected details" while it was in flight let the response re-display the data. **Fixed in `4af0f0e`:** `use-protected-reveal.ts` aborts the request and invalidates its generation on hide, so a late response or error is discarded. Hide is offered while a request is in flight. |
| Another Person opened mid-request?                  | Safe: the section is remounted per Person (keyed) and the hook cancels on unmount; now covered by a test.                                                                                                                                                                                                                                                                                                    |
| Session or page change?                             | Safe: the component unmounts (navigation, sign-out) and the request is cancelled.                                                                                                                                                                                                                                                                                                                            |
| My record?                                          | Same unguarded load before the fix (narrower: no re-read path); now uses the same hook; covered by a test.                                                                                                                                                                                                                                                                                                   |
| Leaks elsewhere?                                    | None found: no protected value in the URL, page title, browser storage or logs (asserted).                                                                                                                                                                                                                                                                                                                   |

Evidence: the post-edit re-read scenario was run against the **previous** components and failed
(the hidden contact re-appeared: expected 0 elements, received 1); with the fix, both new tests
and the existing protected-details test pass. Only the two components, the new hook, the tests
and the batch notes changed; no API or contract change.

## Integrity statements

- No test was skipped, disabled, retried or weakened; no assertion, threshold or axe rule was
  changed for this run. The suites ran exactly as committed at `4af0f0e`.
- Batch 2.6 contains no migration and no backend change; steps 5–10 are regression checks.
- No GitHub Actions run was started for this verification.

## Limits of this evidence

- This is a single local run in one environment, not the repository's CI. It does not prove
  behaviour on GitHub's hosted runners (for example different CPU timing or browser build).
- Performance figures from local runs are not production measurements.
- **Required follow-up:** when the Actions allowance resets, run CI once on the PR head (this
  report's commit is documentation only and was pushed with `[skip ci]` so that no run was
  attempted while the allowance is exhausted) and confirm all three jobs pass before merging.

PR #19 is not merged, nothing is deployed, and Batch 2.7 has not been started.
