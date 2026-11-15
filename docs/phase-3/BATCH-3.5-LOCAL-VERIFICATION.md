# Phase 3, Batch 3.5 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. No GitHub Action was triggered manually.

| Item            | Value                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.5: notifications and expected work APIs (backend, database, API contracts)                                                                                                                         |
| Commit verified | **Run 3 on `e687315`**, a documentation-only commit whose `apps` and `packages` are identical to **`c476912`, the final code** (product and tests). Earlier: run 1 on `12e9c89` (14/15), run 2 on `c476912` (14/15) |
| Later commits   | Documentation only (`[skip ci]`); listed in the PR                                                                                                                                                                  |
| Baseline        | `main` at `8adb7592a881ba7a27906f9d8ce92c908ff98dc9` (Batch 3.4B, rahilashraf/iok-hrms#32), confirmed before work began                                                                                             |
| Date            | 2026-11-15                                                                                                                                                                                                          |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** in a disposable local container; non-superuser owner role                                                                                                |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                                       |
| Production      | **Not touched.** No Railway access, no deployment, no production migration, safeguarding enforcement not activated anywhere but scratch test databases                                                              |

The test-only `deadlock_timeout` (3.4A Option A) is unchanged.

## Before each run

- no stale API, Next.js, Playwright or `prepare-db` processes;
- a clean tree (`dirty=0`);
- `DATABASE_URL` and `E2E_DATABASE_URL` on local `*_test` databases only;
- `CI=1`;
- the pressure sampler and the JSON reporter on.

## 15-check runs

### Run 1 (`checks-35`, on `12e9c89`): 14 of 15; check 4 had 4 failures

Checks 1–3 and 5–15 passed. Check 10: **1,117/1,117** in 95 files. Check 12: 130/130.

**Check 4 (unit) failed: 4 of 155 contracts tests** in `packages/contracts/src/schedules.spec.ts` (the 3.2–3.4B publication pins).

- **Cause (an intended contract change, pins not yet updated):** those pins used `UNDELIVERABLE_RECIPIENTS` as their example of an _unknown_ warning ("Notifications are Batch 3.5: … stays refused") and pinned the exact warning list and publication shape. Batch 3.5 makes it a valid warning (R5.2) and adds the required `undeliverable` field to publications. The contracts suite had not been run after the contract change; that was my omission.
- **Fix (`c476912`, test only):** the negative examples use a truly unknown code (`NOT_A_WARNING`, `SELF_PREPARED` for impact resolutions); the pinned warning list gains `UNDELIVERABLE_RECIPIENTS`; new positive assertions: publish and impact acknowledgement accepted, and a publication without `undeliverable` refused. No other assertion changed.
- Because test code changed, all 15 checks were rerun.

### Run 2 (`checks-35r2`, on `c476912`): 14 of 15; check 10 had 1 failure

Checks 1–9 and 11–15 passed (unit: contracts 155/155, web 102/102, API 518/518). Check 12: 130/130.

**Check 10: 1,116 passed, 1 failed** (1,117 tests, 95 files): `scoped-review.int-spec.ts` "Q3: deactivation of a Person anchoring supervisor-scope grants … is refused with 409". **The failure was in the setup**, `w.person(owner)` (`test/support/work.ts`), which got `409` instead of `201` from `POST /people`.

- **Cause (pre-existing test-data collision, established by elimination):** the only `409` `POST /people` can return on this path is `POSSIBLE_DUPLICATE` (no idempotency conflict, no token sent; the fixture sends no email or phone, so only an exact `name_key` match can produce a candidate). The fixture name is `Amina Work` plus at most 8 letters drawn from `a`–`f` (about 1.7 million values). The shared test database held 654 such names after the run; by the birthday bound, some collision occurs in roughly one full run in eight.
- **The same mechanism** is recorded in the 3.4A (`work.int-spec.ts` A6) and 3.4B (`schedules-publication-concurrency`) reports. Batch 3.5 does not touch `work.ts`, `scoped-review.int-spec.ts` or the people service.
- **Not rerun away:** it is recorded here and in the residuals. Fixing the shared fixture's entropy is outside this authorization (recommended follow-up, as in 3.4B).

### Run 3 (`checks-35r3`, on `e687315`): ✅ 15 of 15

| #   | Check                   | Exit | Duration | Result                                                     |
| --- | ----------------------- | ---- | -------- | ---------------------------------------------------------- |
| 1   | Formatting              | 0    | 12 s     | Clean                                                      |
| 2   | Linting                 | 0    | 36 s     | No errors, no warnings                                     |
| 3   | Typechecking            | 0    | 13 s     | All packages                                               |
| 4   | Unit tests              | 0    | 11 s     | contracts 155/155, web 102/102, API 518/518                |
| 5   | Prisma validate         | 0    | 1 s      | Valid                                                      |
| 6   | Fresh database          | 0    | 0 s      | Dropped and recreated                                      |
| 7   | Migrations              | 0    | 2 s      | Applied, including `20261124120000_notifications`          |
| 8   | Drift                   | 0    | 1 s      | No difference                                              |
| 9   | Migration status        | 0    | 1 s      | Up to date                                                 |
| 10  | API integration         | 0    | 868 s    | **1,117/1,117** tests in **95/95** files, **none skipped** |
| 11  | Production builds       | 0    | 12 s     | All three                                                  |
| 12  | Browser + accessibility | 0    | 330 s    | **130/130** (`CI=1`; servers started by Playwright)        |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                   |
| 14  | Secret scan (gitleaks)  | 0    | 1 s      | 285 commits; no leaks                                      |
| 15  | Backup and restore      | 0    | 8 s      | All PASS                                                   |

## Other verification

- **Mutation testing:** 24 of 24 mutants killed against `test/notifications.int-spec.ts` (20 source mutants N1–N20, 4 database-guard mutants D1–D4), including 7 for the security-review fixes (N13 rerun, N17–N20, D3, D4).
- **Security review:** `BATCH-3.5-SECURITY-REVIEW.md` (no Critical or High; M1, L2 and part of L3 fixed in `12e9c89`).
- **Performance:** `docs/perf/phase-3-3.5.md` (all S31 targets met in all three runs; no threshold changed).
- **Development-run observations** (not 15-check runs): an intermittent `409` in the S31 coverage-publication measurement (2 of 5 development runs), absent from the three 15-check runs. **Explained in the final acceptance review** (BATCH-3.5-NOTES §10.2): a 3.4B test-fixture defect (`POSITION_DIFFERENT` unacknowledged in about 1 run in 20), reproduced deterministically; no product change.
- **Final acceptance review (2026-11-15):** documentation only. The executable code is still `c476912` (`git diff c476912 HEAD -- apps packages` is empty), so **run 3 remains the applicable verification**; no new 15-check run was needed.

## Not verified here

- GitHub CI (not triggered; head commits are `[skip ci]`).
- Any production or Railway environment.
