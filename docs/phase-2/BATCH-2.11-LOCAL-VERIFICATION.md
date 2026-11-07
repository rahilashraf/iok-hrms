# Phase 2, Batch 2.11 — Local Verification Report

**Why this report exists.** Under the approved local-verification policy, the full suite was run
in the Claude Code development environment. **This is not GitHub CI**; commits are pushed with
`[skip ci]` and no GitHub Action was triggered.

## What was verified

| Item            | Value                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.11: documents, qualifications and eligibility frontend                                                               |
| Commit verified | `baecfe76338a79349f4ba0cc9b6b09d3a4779802` (the final code commit; this report is docs only)                                          |
| Working tree    | Clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                       |
| Baseline        | `main` at `48585485f53e8f0c4dc4923ec39f0fcf13cb98ce` (Batch 2.10 merge)                                                               |
| Date            | 2026-11-07 (UTC)                                                                                                                      |
| Environment     | Linux container; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium                 |
| Data            | Synthetic only: generated PDF/PNG/JPEG files, the in-memory document store (`DOCUMENT_STORAGE=memory`), disposable `*_test` databases |
| Google Drive    | **Not contacted.** No credentials, no Workspace changes, no live Drive test; production storage stays gated (`503`)                   |

## Results

All 15 checks completed with **exit code 0**, each as a separate process from the repository root.

| #   | Check                   | Command                                                                                          | Exit | Duration | Result                                                                    |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------ | ---- | -------- | ------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                              | 0    | 9 s      | All files use Prettier code style                                         |
| 2   | Linting                 | `pnpm lint` (`eslint . --max-warnings=0`)                                                        | 0    | 39 s     | No errors, no warnings                                                    |
| 3   | Typechecking            | `pnpm typecheck`                                                                                 | 0    | 13 s     | All packages pass                                                         |
| 4   | Unit tests              | `pnpm test`                                                                                      | 0    | 10 s     | contracts **125/125**; web **101/101** (was 93); API **451/451**          |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                             | 0    | 1 s      | Valid                                                                     |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE IF EXISTS iok_hrms_test WITH (FORCE)' -c 'CREATE DATABASE …'` | 0    | <1 s     | Recreated empty                                                           |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                            | 0    | 2 s      | 22 applied (**no new migration** in this batch)                           |
| 8   | Schema drift            | `pnpm db:drift`                                                                                  | 0    | 1 s      | No difference                                                             |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                                 | 0    | 1 s      | 22 found; up to date                                                      |
| 10  | API integration         | `pnpm test:integration`                                                                          | 0    | 287 s    | **756/756** tests, 65/65 files (was 755: + document-options test)         |
| 11  | Production builds       | `pnpm build` (contracts, API, web)                                                               | 0    | 13 s     | All three built                                                           |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e`   | 0    | 228 s    | **125/125** passed (was 105; +20 documents), 0 failed, 0 skipped, 0 flaky |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                           | 0    | <1 s     | No known vulnerabilities                                                  |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                              | 0    | 1 s      | 104 commits; no leaks                                                     |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                       | 0    | 4 s      | 9/9 PASS                                                                  |

Screenshots (32, desktop and phone) were recaptured from `e2e/documents.screenshots.capture.ts`
after the review fixes; they are not part of the 15 checks.

## Failures found along the way (and how they were resolved)

No test was disabled, skipped or weakened.

1. **Order dependency.** The first full browser run failed
   `organization.e2e.ts › empty state is shown when no programs exist`, because the documents
   suite (then `documents.e2e.ts`) ran first and created programs. Fixed by renaming it to
   `workforce-documents.e2e.ts` so it runs after the empty-database test (files run in name
   order with one worker), with a comment in `organization.e2e.ts`.
2. **Selector and fixture fixes during development.** Several issues surfaced while the new
   suite was being written:
   - strict-mode duplicates: two "Upload document" buttons (the empty-state one was renamed)
     and loose text matchers (now exact or prefix);
   - a success regex that also matched "Nothing was uploaded.";
   - duplicate titles across reruns in the expiring report (titles now carry a per-run tag);
   - a screenshot fixture that omitted the expiry date its category requires.
3. **Full-suite run on `717bbb3` (check 12 exit 1, 2 of 120 failed).**
   - The archived-filter check read the list before the filtered reload. It now waits for the
     reloaded content (`expect.poll`); the expiring report's 7-day check now waits for the
     7-day summary as well.
   - After that failure, the worker restart rebuilt the fixture world. A synthetic family name
     collided with an earlier one (all digits of the random tag had mapped to the same letter),
     and the API correctly answered `409 POSSIBLE_DUPLICATE`. Each digit now maps to its own
     letter.
   - The suite then passed twice in a row against the same database, and the full 15 checks
     passed on `baecfe7` (above).
4. **Independent review fixes** (see `BATCH-2.11-SECURITY-REVIEW.md`): M1 (server-side filter,
   with a test), M2, M3 and the Low items. After the fixes, the documents E2E (20/20), the
   affected API integration files (48/48) and the screenshots were rerun before the full suite.

## Not verified

- Live Google Drive, real malware scanning and production document storage: deliberately gated
  and out of scope.
- GitHub Actions: not triggered (owner instruction).
- Browsers other than Chromium.
