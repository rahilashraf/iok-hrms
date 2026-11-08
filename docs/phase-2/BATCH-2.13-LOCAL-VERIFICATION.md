# Phase 2, Batch 2.13 — Local Verification Report

**Why this report exists.** Under the approved local-verification policy, the full suite was run
in the Claude Code development environment. **This is not GitHub CI.** Commits are pushed with
`[skip ci]`, and no GitHub Action was triggered.

## What was verified

| Item            | Value                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 2, Batch 2.13: final integration, security, accessibility and acceptance                                                                                                                                                    |
| Commit verified | Latest: `a08afda` (§0); earlier `c4aeb3d` (§0a). Original: `1b97d9040334461441d1939fd7ec36230faef040`, the final code and test commit. Later commits change documentation only (this report and figures in the acceptance report) |
| Working tree    | Clean before and after the run (`git status --porcelain` empty; HEAD unchanged)                                                                                                                                                   |
| Baseline        | `main` at `a29225a8c4066db59f10c46595e1e87d9aba6f64` (Batch 2.11 merge)                                                                                                                                                           |
| Date            | 2026-11-08 (UTC)                                                                                                                                                                                                                  |
| Environment     | Linux container; 4 vCPU; 16 GiB; Node.js v24.22.2; pnpm 10.34.9; PostgreSQL 16.15 (local); Playwright with the pre-installed Chromium                                                                                             |
| Data            | Synthetic only; disposable local `*_test` databases; the in-memory document store                                                                                                                                                 |
| Google Drive    | **Not contacted.** No credentials, no Workspace changes, no live Drive test; production storage stays gated (`503`)                                                                                                               |

## 0. Final verification after decisions B13-7 and B13-8 (`a08afda`)

Decisions B13-7 and B13-8 (approved 2026-11-08) were implemented, along with the findings of
two independent reviews. The 15 checks were then run on the final application-code commit,
`a08afda591e261aee8e8a102fed0d5425829e6f0`. All finished with **exit code 0**, and the tree was
clean at the start. One documentation-only commit (`bce23a4`) was pushed during the run.

| #   | Check                                       | Exit | Duration | Result                                                                                                                                         |
| --- | ------------------------------------------- | ---- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                                  | 0    | 10 s     | Clean                                                                                                                                          |
| 2   | Linting                                     | 0    | 40 s     | No errors, no warnings                                                                                                                         |
| 3   | Typechecking                                | 0    | 13 s     | All packages                                                                                                                                   |
| 4   | Unit tests                                  | 0    | 10 s     | contracts **128/128** (+2: identity verification, link response); web **102/102**; API **451/451**                                             |
| 5–9 | Prisma, fresh DB, migrations, drift, status | 0    | 6 s      | Valid; **24** migrations (new: `20261115120000_credential_provenance`); no drift; up to date                                                   |
| 10  | API integration                             | 0    | 350 s    | **807/807** tests, **71/71** files. +16 tests since `c4aeb3d`: `account-link-credentials` 13, `credential-provenance-migration` 2, bootstrap 1 |
| 11  | Production builds                           | 0    | 14 s     | All three                                                                                                                                      |
| 12  | Browser + accessibility                     | 0    | 345 s    | **130/130** (+1: "B13-7/B13-8" identity-verification flow), 0 flaky                                                                            |
| 13  | Dependency audit                            | 0    | 1 s      | No known vulnerabilities                                                                                                                       |
| 14  | Secret scan                                 | 0    | 12 s     | 128 commits; no leaks                                                                                                                          |
| 15  | Backup and restore                          | 0    | 5 s      | All PASS (new columns included)                                                                                                                |

**Mutation checks.** Each control was disabled in turn and the B13-8 suite was rerun. Every one
made the suite fail:

| Mutation                                   | Failures |
| ------------------------------------------ | -------- |
| M1: no session revocation at link          | 2 of 10  |
| M2: no `RESET_REQUIRED` at link            | 4 of 10  |
| M3: every reset link trusted               | 2 of 10  |
| M4: no identity check                      | 3 of 10  |
| M5: bootstrap ignores links                | 3 of 13  |
| M6: every invitation trusted               | 2 of 10  |
| M7: no MFA revocation at link              | 1 of 12  |
| M8: no re-check at redemption (reset)      | 1 of 12  |
| M9: no re-check at redemption (activation) | 1 of 12  |
| M10: separation of duties ignores the link | 1 of 13  |
| M11: MFA revoked only for `PASSWORD_SET`   | 1 of 13  |
| M12: no issuer-active check                | 1 of 13  |

The defence-in-depth refusals at redemption are backed by the database CHECK. Disabling one of
them alone cannot be observed, because the CHECK still refuses.

**Changed behaviour and tests updated to it (not weakened):**

- Linking now ends the account's sessions (B13-8). 17 existing tests that reused a session from
  before the link now sign in again, and their assertions changed from "sessions unchanged" to
  "sessions ended (`ACCOUNT_LINKED`)".
- Owner and HR recoveries in the B13-6 suite now include an identity-verification method (B13-7).
- Fixtures inserted directly (API and browser) are marked trusted, because they stand for
  already-established accounts. Untrusted credentials are created through the real
  Administrator flows in the new suite.
- The first browser run found a real defect: a reissue without a body was refused. It was fixed
  in the contract and covered by an API test.

**Performance smoke:** not re-run. The changes add a few indexed reads to link, recovery and
token-redemption mutations only, none on the measured read paths. The `f2baff5` result stands.

## 0a. Verification after decision B13-6 (`c4aeb3d`)

After decision B13-6 (2026-11-08), the linked-account recovery rule and the re-review's F1 fix
were implemented. The 15 checks were run on the final application-code commit,
`c4aeb3d591a083c1cdf72f1b8d859e5fd2dfa477`. All completed with **exit code 0**. The tree was
clean at start. Two documentation-only commits (`a15b99d`, `5fe4988`) were pushed while steps 10–15
ran; they changed no code, test or configuration.

| #   | Check                                       | Exit | Duration | Result                                                                                |
| --- | ------------------------------------------- | ---- | -------- | ------------------------------------------------------------------------------------- |
| 1   | Formatting                                  | 0    | 10 s     | Clean                                                                                 |
| 2   | Linting                                     | 0    | 40 s     | No errors, no warnings                                                                |
| 3   | Typechecking                                | 0    | 13 s     | All packages                                                                          |
| 4   | Unit tests                                  | 0    | 11 s     | contracts **126/126**; web **102/102**; API **451/451**                               |
| 5–9 | Prisma, fresh DB, migrations, drift, status | 0    | 5 s      | Valid; 23 migrations (none new); no drift; up to date                                 |
| 10  | API integration                             | 0    | 282 s    | **791/791** tests, **69/69** files (+8 tests, +1 file: `account-recovery-escalation`) |
| 11  | Production builds                           | 0    | 14 s     | All three                                                                             |
| 12  | Browser + accessibility                     | 0    | 337 s    | **129/129**, 0 flaky                                                                  |
| 13  | Dependency audit                            | 0    | <1 s     | No known vulnerabilities                                                              |
| 14  | Secret scan                                 | 0    | 1 s      | 119 commits; no leaks                                                                 |
| 15  | Backup and restore                          | 0    | 5 s      | All PASS                                                                              |

**Focused runs and mutation checks (fresh test database):**

- The recovery, linking, invitation, password-reset and user-administration suites (7 files) passed
  **94/94**.
- **B13-6 mutation:** with the recovery check removed, 5 of the 7 original attack-chain tests
  fail.
- **F1 mutation:** with the new-invitation guard disabled, test 4b fails.
- **Rejected change (F2):** ending sessions at link time made **14** existing tests fail in
  `account-link`, `account-link-escalation` and `account-link-concurrency`. Those tests assert the
  approved Batch 2.5 behaviour that SELF access works at once. The change was reverted, and
  decision B13-8 is requested. No test was changed to accommodate it.
- **Stale data:** a direct `vitest` run on a reused database again showed the 3 known
  `people.int-spec` failures from fixed phone numbers. They pass on a fresh database and in check 10.

**Performance smoke:** not re-run. The change adds one indexed lookup to invitation and recovery
mutations only; the last result (`f2baff5`) stands.

## 0b. Verification after the owner decisions B13-1 to B13-5 (`f2baff5`)

After decisions B13-1 to B13-5 (2026-11-08), the account-linking fix, the role-dependency rule
and the re-review fix (A2) were implemented. The 15 checks were run on the final application-code
commit, `f2baff55d7fd5f63b58c2dfd18f96d9510246e02`. All completed with **exit code 0**, and the
tree was clean before and after.

| #   | Check                                       | Exit | Duration | Result                                                                                                   |
| --- | ------------------------------------------- | ---- | -------- | -------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                                  | 0    | 10 s     | Clean                                                                                                    |
| 2   | Linting                                     | 0    | 42 s     | No errors, no warnings                                                                                   |
| 3   | Typechecking                                | 0    | 12 s     | All packages                                                                                             |
| 4   | Unit tests                                  | 0    | 8 s      | contracts **126/126** (+1: permission dependencies); web **102/102**; API **451/451**                    |
| 5–9 | Prisma, fresh DB, migrations, drift, status | 0    | 4 s      | Valid; 23 migrations; no drift; up to date                                                               |
| 10  | API integration                             | 0    | 270 s    | **783/783** tests, **68/68** files (+15 tests, +2 files: `account-link-escalation`, `role-dependencies`) |
| 11  | Production builds                           | 0    | 11 s     | All three                                                                                                |
| 12  | Browser + accessibility                     | 0    | 336 s    | **129/129**, 0 flaky (A8 now: Admin offered no link; the HR Officer links)                               |
| 13  | Dependency audit                            | 0    | <1 s     | No known vulnerabilities                                                                                 |
| 14  | Secret scan                                 | 0    | 2 s      | 114 commits; no leaks                                                                                    |
| 15  | Backup and restore                          | 0    | 4 s      | All PASS                                                                                                 |

**Also run on `f2baff5`:**

- **Performance smoke:** PASS. Pages 133–243 ms p50; the supervisor's expiring report 235 ms;
  other APIs 7–47 ms. This is unchanged from before the decisions, within noise.

**Mutation checks and reproductions:**

- **B13-1 attack chain:** with the fix reverted, 4 of the 6 attack-chain tests fail.
- **A1 (re-review):** reproduced through the real API with a scratch test, not committed. An
  Admin reset a linked Employee's password, signed in and read the date of birth through `/me`.
  It is recorded as an open High pending decision B13-6.

**Failures along the way:**

- **Old assumption in tests.** Tests that linked accounts as an ordinary Administrator failed
  under B13-1, as intended: 23 tests in `account-link`, `account-link-concurrency` and
  `route-protection`. Their linking actor became the HR Officer, the Admin refusal is now asserted,
  and the "own read is not audited" assertion became "audited once, without values".
- **Stale data.** Two `people.int-spec` failures came only from running vitest directly on a
  test database that still held earlier runs' data. They passed on a fresh database and in
  check 10.
- **Interrupted run.** One 15-check run (on `8690f9d`) was stopped when the re-review's A2 fix
  changed code. It is superseded by the run above.

## 1. Baseline (before any change)

The 15 checks on clean `main` at `a29225a` all completed with exit code 0. The tree was clean at
start and end.

| Check           | Result                                      |
| --------------- | ------------------------------------------- |
| Unit tests      | contracts 125, web 101, API 451             |
| API integration | 756/756                                     |
| Browser and axe | 125/125                                     |
| Other checks    | Audit clean; gitleaks clean; rehearsal PASS |

My work in progress was stashed while the baseline's later steps ran, so steps 10–15 saw unmodified
`main`. Steps 1–4 had started on the clean tree before any edit.

## 2. Final results (`1b97d90`)

All 15 checks completed with **exit code 0**, each as a separate process from the repository root.

| #   | Check                   | Command                                                                                        | Exit | Duration | Result                                                                                        |
| --- | ----------------------- | ---------------------------------------------------------------------------------------------- | ---- | -------- | --------------------------------------------------------------------------------------------- |
| 1   | Formatting              | `pnpm format:check`                                                                            | 0    | 19 s     | All files use Prettier code style                                                             |
| 2   | Linting                 | `pnpm lint` (`--max-warnings=0`)                                                               | 0    | 36 s     | No errors, no warnings                                                                        |
| 3   | Typechecking            | `pnpm typecheck`                                                                               | 0    | 12 s     | All packages pass                                                                             |
| 4   | Unit tests              | `pnpm test`                                                                                    | 0    | 11 s     | contracts **125/125**; web **102/102** (+1: forwarder streaming); API **451/451**             |
| 5   | Prisma schema           | `pnpm --filter @iok/api db:validate`                                                           | 0    | 2 s      | Valid                                                                                         |
| 6   | Fresh database          | `psql …/postgres -c 'DROP DATABASE … WITH (FORCE)' -c 'CREATE DATABASE …'`                     | 0    | <1 s     | Recreated empty                                                                               |
| 7   | Migrations              | `pnpm db:deploy:test`                                                                          | 0    | 1 s      | **23** applied (new: `20261114120000_documents_truncate_guards`)                              |
| 8   | Schema drift            | `pnpm db:drift`                                                                                | 0    | 2 s      | No difference                                                                                 |
| 9   | Migration status        | `cd apps/api && pnpm exec prisma migrate status`                                               | 0    | 1 s      | 23 found; up to date                                                                          |
| 10  | API integration         | `pnpm test:integration`                                                                        | 0    | 293 s    | **768/768** tests, **66/66** files (+12 tests, +1 file)                                       |
| 11  | Production builds       | `pnpm build`                                                                                   | 0    | 12 s     | All three built                                                                               |
| 12  | Browser + accessibility | `cd apps/web && E2E_DATABASE_URL=…/iok_hrms_test CI=1 pnpm exec playwright test --project=e2e` | 0    | 331 s    | **129/129** passed (+4: lifecycle, Phase 2 sweep ×3), 0 failed, 0 skipped, 0 flaky            |
| 13  | Dependency audit        | `pnpm audit --prod --audit-level high`                                                         | 0    | <1 s     | No known vulnerabilities                                                                      |
| 14  | Secret scan             | `gitleaks git --redact --exit-code 1 --no-banner .`                                            | 0    | 7 s      | 110 commits; no leaks                                                                         |
| 15  | Backup and restore      | `bash scripts/backup-restore-rehearsal.sh "$DATABASE_URL"`                                     | 0    | 5 s      | All PASS, including documents and qualifications (fingerprints, guards, metadata consistency) |

The test counts include the new acceptance tests:

- `phase2-acceptance.int-spec.ts`: 9;
- `route-protection`: +1 (A18/A19);
- `documents-migration`: +1 (M1);
- `scoped-supervision-visibility`: +1 (L1).

## 3. Additional checks

| Check                                                   | Command                                                                                                  | Result                                                                                                                                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 2 performance smoke (on `1b97d90`)                | `pnpm --filter @iok/web exec playwright test --project=ops e2e/perf-phase2.ops.ts`                       | **PASS** → `docs/perf/phase-2-batch-2.13.md`. Seeded: 5,000 Persons, 15,000 assignments, 3,000 supervision rows, 10,000 documents, 5,000 qualifications. Page p50 137–240 ms; supervisor expiring report 232 ms |
| Rerun safety: whole browser suite twice in one database | `… playwright test --project=e2e --repeat-each=2` (on `77d16c5`)                                         | **260/260** passed, 0 flaky. The tests later touched in `1b97d90` were re-run (21/21) and pass again in check 12                                                                                                |
| Backup rehearsal on populated data                      | `bash scripts/backup-restore-rehearsal.sh …/iok_hrms_test` after the documents and qualifications suites | **PASS:** 11 document and qualification tables fingerprinted; guard refusals carried the guards' own messages; the verification UPDATE guard was exercised (rows present)                                       |
| Mutation checks                                         | Each fix reverted temporarily, then its new test run                                                     | M1 (migration removed) **fails**; L1 (service reverted) **fails**; Phase 1 reflow with long role names (badge fix reverted) **fails**. All pass with the fixes                                                  |
| H1 reproduction                                         | Scratch integration test (not committed)                                                                 | **Reproduced:** Admin invites, activates and links an EMPLOYEE account; `/me/person/protected-details` returns the date of birth, while the Admin's own read is `403`                                           |

## 4. Failures found along the way, and how each was resolved

No test was disabled, skipped or weakened, and no axe rule was changed.

1. **New acceptance assertions guessed wrong request shapes** (`personId` on `/assignments`, the
   supervision response shape). They were corrected to the real contracts. In each case the API
   behaved as specified.
2. **The M1 test first expected the guard message on a plain TRUNCATE.** PostgreSQL's
   foreign-key refusal fires first on referenced tables. The test now asserts any refusal for a
   plain TRUNCATE and the guard's own message for CASCADE.
3. **The Phase 2 accessibility sweep found reflow defects** at 320 px on
   `/organization/legal-employer` and `/team`. Fixed (`CardHeader`, `StatusBadge wrap`).
4. **The performance smoke found a regression:** the supervisor expiring report took 1.3 s, mostly
   JIT compilation. Fixed (`SET LOCAL jit = off`). Its own page-load harness first added a
   network-idle wait that the Phase 1 harness does not use; that was aligned.
5. **The doubled browser run (`--repeat-each=2`)** first ran on four suites and **failed 4 of 114**,
   on rerun-unsafe assertions (work-location row; eligibility counting other suites'
   requirements). The whole suite doubled then **failed 1 of 260** (1 more did not run): a real
   Phase 1 reflow defect, long role names on `/users`, exposed by the new sweep's data. Both were fixed (scoped assertions; wrapping badges; a deterministic reflow test),
   and the doubled run then passed 260/260.
6. **The first final 15-check run was stopped** (not completed) when the independent final
   review's follow-ups changed test files. It is superseded by the run above.
7. **A worker restart** interrupted one local run of the changed tests (exit 137, no test
   failure). It was re-run to completion: 21/21 browser tests and the rehearsal pass.

## 5. Not verified

- Live Google Drive, the `drive.file` scope, malware scanning and production storage: gated, out
  of scope.
- Screen readers, other browsers, real devices and Windows High Contrast (manual;
  `DEPLOYMENT.md` D-12).
- The production deployment checklist (D-1 to D-14): no deployment exists.
- GitHub Actions: not triggered.
