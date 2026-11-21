# Phase 4, Batch 4.1B — Local Verification

**Final executable code verified: `29f0284`.**

- Run 6 ran the full suite on it, from a clean `pnpm install --frozen-lockfile`, on a clean tree.
- The two dependency commits are `d854b00` (Next.js and the `effect` override) and `29f0284` (ESLint 10.15.0 and `typescript-eslint` 8.73.0, 4.1B-Q1).
- Every other commit is documentation only.
- Runs 1–4 verified `d854b00` and are kept below as history.

**Environment:**

- PostgreSQL 17 (Docker) and Node 24, with `CI=1`.
- `CLAUDECODE=1` is set, so Next.js's agent-upgrade gate is active in every build (NOTES §4).
- Synthetic data only, in disposable databases (`iok_hrms_test`, `iok_hrms_e2e_test` and per-suite scratch databases).
- The Docker daemon stopped twice during this work:
  - once before run 1, after which the Prisma database checks were re-run;
  - once during run 5, which invalidated it (§0).

  Each time, the daemon and `iok-pg17` were started again.

- Every `node_modules` was deleted and reinstalled with `pnpm install --frozen-lockfile` before run 2 (security review SR5) and again after `29f0284`, before runs 5 and 6.
- GitHub Actions were not triggered.

Every failure, refusal, skip, interruption and retry is recorded below.

## 0. Run 6 (final, full suite) on `29f0284` (clean install, clean tree)

| #     | Check                                                                      | Result                                                                                                                                               |
| ----- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                                                     | Pass                                                                                                                                                 |
| 02    | Lint (ESLint 10.15.0, `typescript-eslint` 8.73.0, configuration unchanged) | Pass: 0 errors, 0 warnings                                                                                                                           |
| 03    | Typecheck                                                                  | Pass                                                                                                                                                 |
| 04    | Unit                                                                       | Pass: contracts 161, web 137, API 540 (**838/838**)                                                                                                  |
| 05–09 | Prisma, fresh DB, migrate, drift, status                                   | Pass: schema valid; 43 migrations applied to a fresh database; "No difference detected"; "Database schema is up to date"                             |
| 10    | Integration (fresh database)                                               | **1,291/1,291 passed, 0 failed, 0 skipped** (106 files, 849 s, started 20:06 UTC = 15:06 Toronto). The time-of-day RM3-C test ran and passed (§2.2). |
| 10b   | Performance smoke                                                          | **14/14** (233 s); thresholds unchanged                                                                                                              |
| 11    | Build                                                                      | Pass: Next.js 16.4.6; **no refusal**                                                                                                                 |
| 12    | Browser, first pass                                                        | **159/159** (6.7 min); no refusal                                                                                                                    |
| 12b   | Browser, second pass                                                       | **159/159** (6.4 min, same database); no refusal                                                                                                     |
| 13    | Dependency audit (`--prod --audit-level high`)                             | **Pass: "No known vulnerabilities found"** (§4)                                                                                                      |
| 14    | Secret scan                                                                | Pass: 393 commits, no leaks                                                                                                                          |
| 15    | Backup and restore                                                         | Pass (11 checks)                                                                                                                                     |
| S31   | Phase 3 full-volume performance gate                                       | **10/10** (452 s); thresholds unchanged                                                                                                              |

**After run 6, on `29f0284` (HEAD `83614fa`):**

- `prisma --version` reports 7.10.1; `format --check`, `generate` and `migrate deploy` (nothing pending) all pass.
- `pnpm audit` and `pnpm audit --prod`: "No known vulnerabilities found".
- `pnpm why` finds one version each of `minimatch` (11.0.9) and `effect` (3.22.5).
- `prisma/build/cli.js` still embeds `effect` 3.20.0 (an open residual).

**Run 5 (interrupted; invalid) on `29f0284`:**

- Checks 01–05, 11, 13 and 14 passed.
- Every database-dependent check failed with "connection refused", because the Docker daemon had stopped. Those checks are 06–10, 10b, 12, 12b, 15 and S31.
- Not counted as evidence. The daemon and `iok-pg17` were restarted, and run 6 repeated the whole suite.

**Targeted checks on `29f0284` before run 5:** lint and typecheck passed, both audits were clean, and peers and engines were checked (NOTES §5).

## 1. Run 2 (full suite) on `d854b00` (HEAD `2bd5233`, clean install, clean tree)

| #     | Check                                                    | Result                                                                                                                                                                                     |
| ----- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 01    | Format                                                   | Pass                                                                                                                                                                                       |
| 02    | Lint (ESLint 10.14.0, `@next/eslint-plugin-next` 16.4.6) | Pass                                                                                                                                                                                       |
| 03    | Typecheck                                                | Pass                                                                                                                                                                                       |
| 04    | Unit                                                     | Pass: contracts 161, web 137, API 540 (**838/838**)                                                                                                                                        |
| 05–09 | Prisma, fresh DB, migrate, drift, status                 | Pass: schema valid; all 43 migrations applied to a fresh database; "No difference detected"; "Database schema is up to date"                                                               |
| 10    | Integration                                              | **Exit 1: 1,289 passed, 1 failed, 1 skipped (1,291)**, 106 files, 907 s. The failure is a pre-existing fixture collision and the skip is time-of-day conditional (§2). Runs 3 and 4 below. |
| 10b   | Performance smoke                                        | **14/14** (256 s); thresholds unchanged                                                                                                                                                    |
| 11    | Build                                                    | Pass: Next.js 16.4.6; **no refusal**                                                                                                                                                       |
| 12    | Browser, first pass                                      | **159/159** (6.7 min); its build had no refusal                                                                                                                                            |
| 12b   | Browser, second pass                                     | **159/159** (6.5 min, same database); its build had no refusal                                                                                                                             |
| 13    | Dependency audit (`--prod --audit-level high`)           | **Pass: "No known vulnerabilities found"** (§4)                                                                                                                                            |
| 14    | Secret scan                                              | Pass: 387 commits, no leaks                                                                                                                                                                |
| 15    | Backup and restore                                       | Pass                                                                                                                                                                                       |
| S31   | Phase 3 full-volume performance gate                     | **10/10** (411 s); thresholds unchanged                                                                                                                                                    |

**Next.js build-gate refusals in run 2: none** (checks 11, 12 and 12b). The 4.1A run 6 had three refusals, each followed by a passing retry (D-10).

**Integration re-runs on `d854b00`:**

- **Run 3 (invalid; operator error):** 1,287 passed, 3 failed, 1 skipped. I ran it against the database left by run 2 and the targeted re-runs, without the fresh database that check 06 creates. Three tests that assume a fresh database then failed:
  - `people.int-spec.ts` › "creates an adult with … a work email and phone" and › "matches a work email or phone exactly": both use fixed work phones (`(519) 555-0142`, `+15195550177`) that the previous run had already stored, so `POST /people` returned 409 `POSSIBLE_DUPLICATE`.
  - `people-concurrency.int-spec.ts` › "one confirmation token used twice at once creates exactly one Person": it counts duplicate reviews across the whole database by a fixed reason, and found the previous run's row as well (2, expected 1).
  - The run-2 failure (`schedules-publication-concurrency`) passed in run 3.
  - Run 3 is not counted as evidence either way.
- **Run 4 (fresh database, as check 06):** **exit 0: 1,290 passed, 0 failed, 1 skipped (1,291)**, 106 files, 800 s, started 04:05 UTC (23:05 Toronto). The skip is the same time-of-day skip as run 2 (§2.2). This was the integration result of record for `d854b00`; run 6 supersedes it.

## 2. Integration failure and skip in run 2

### 2.1 Failure: a fixture name collision (pre-existing test-harness defect, not a regression)

- **Test:** `schedules-publication-concurrency.int-spec.ts` › "impact token vs a concurrent schedule change: a stale token never silently resolves".
- **Where it failed:** in fixture setup, before any behaviour under test. `fresh()` (line 39) calls `w.person()`, and `POST /people` returned **409** instead of 201.
- **Cause:**
  - The helper `test/support/work.ts` names every fixture person `Amina Work<letters>`, where `letters()` keeps only the `a`–`f` characters of a random UUID (at most 8).
  - Name matching is exact on the normalized name key. Person creation without e-mail or phone can return 409 only as `POSSIBLE_DUPLICATE` (`people.service.ts` 476), when an existing person has the same name key.
  - The shared integration database held 698 such people after the run; 32 of them had surnames shorter than 8 letters.
  - A simulation of 698 draws of `letters()` (20,000 trials) gives a collision probability of **about 14% per full run**.
- **Not caused by this batch:**
  - `test/support/work.ts` and all of `src` and `test` are unchanged from `a3ecc49`; it was last changed in Batch 2.4.
  - The duplicate check is the intended product behaviour.
- **Re-run:** the spec file passed **6/6 three times in a row**, and passed again in runs 3 and 4.
- **Not fixed here:** deferred by Owner decision to a future test-infrastructure maintenance workstream. No fixture changes are authorized in this batch, and full integration runs use fresh disposable databases. Suggested fix (test-only): derive the surname from the full UUID so names cannot collide.

### 2.2 Skip: time-of-day conditional (pre-existing)

- **Test:** `schedules-slot-protection-corrections.int-spec.ts`, line 528 (`ctx.skip()`, since Batch 3.1B).
- **Condition:** the test builds a 3-hour slot that started 10 minutes ago. It skips when that slot would cross local midnight in `America/Toronto`, because a Salah slot never does.
- **Run 2:** started 03:05 UTC (22:05 Toronto), so the slot crossed midnight and the test skipped as designed.
- **The skipped test is RM3-C:** "a later JOINT holder duty in a started slot is cancelled only as the organization exception" (line 512).
- **Run 4:** started 04:05 UTC (23:05 Toronto), so the test skipped as designed.
- **Run 6** (15:06 Toronto): the test **ran and passed**, as part of 1,291/1,291.
- **Run without the skip (for `d854b00`):**
  - A first targeted re-run at 05:01 UTC (00:01 Toronto) **still skipped**: the slot starts 10 minutes before "now", so it began before midnight.
  - A second targeted re-run at **05:11 UTC (00:11 Toronto)**, on the same code and the run 4 database: **9/9 passed, 0 skipped**.

## 3. Run 1 (stopped)

- **Code:** `d854b00`.
- **Checks 01–09:** all passed.
- **Stopped** before check 10 so that `node_modules` could be reinstalled clean (review SR5). No later check ran on that install.

## 4. Dependency audit, before and after

| Audit               | Baseline `a3ecc49` | After `d854b00`                                               | Final `29f0284` |
| ------------------- | ------------------ | ------------------------------------------------------------- | --------------- |
| `pnpm audit --prod` | 1 high, 7 moderate | 0                                                             | **0**           |
| `pnpm audit` (all)  | 1 high, 8 moderate | 1 moderate: `minimatch` GHSA-g3hv-75wg-m249, development-only | **0**           |

- **A clean audit is not complete remediation.** No audit can see two bundled copies:
  - `prisma/build/cli.js` still embeds `effect` 3.20.0 (GHSA-7589-6fvf-x4pw open; NOTES §3, review SR1).
  - Next.js 16.4.6 bundles a pre-11 `minimatch` in its build-time file tracer (GHSA-g3hv-75wg-m249 open for that code; NOTES §5, re-review RR1, 4.1B-Q2).
- No audit suppression or ignore list was used.

## 5. Targeted evidence

| Item                                                    | Result                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installed `effect`                                      | One copy, 3.22.5. `@prisma/config` resolves to it; no 3.20.0 package remains.                                                                                                                                                                       |
| Bundled `effect`                                        | `prisma/build/cli.js` still contains `effect` 3.20.0 (`var x7t="3.20.0"`). Not edited (residual).                                                                                                                                                   |
| Prisma tooling with the override                        | `prisma --version`, `validate`, `generate` and `format --check` pass. `migrate deploy` on a fresh database: "All migrations have been successfully applied"; a repeat run has nothing pending. Drift: "No difference detected". Status: up to date. |
| Transactions                                            | Exercised by the full integration suite (locks, barriers, concurrency races) on the overridden configuration loader.                                                                                                                                |
| Next.js versions                                        | `next`, `@next/env`, `@next/eslint-plugin-next` and the SWC binaries are 16.4.6; no 16.4.2 copy remains. React 19.3.1 and TypeScript 6.0.3 are unchanged.                                                                                           |
| Build gate, cold                                        | Three consecutive production builds with `.next/cache/next-agentic-upgrade-retries/` deleted first: all succeeded with no refusal and no "could not check advisories" warning.                                                                      |
| ESLint 10.15.0 experiment                               | Did not clear `minimatch` 10.2.6 (still required by `typescript-eslint` 8.72.1). Reverted; the lockfile was rebuilt from the baseline (NOTES §5).                                                                                                   |
| ESLint 10.15.0 + `typescript-eslint` 8.73.0 (`29f0284`) | One installed `minimatch`, 11.0.9; all dependents declare ^11; no override. Peers satisfied under `strictPeerDependencies`. Lint configuration unchanged, 0 warnings. Full audit clean.                                                             |
| Lockfile                                                | Only the intended packages changed; `pnpm install --frozen-lockfile` succeeds.                                                                                                                                                                      |

## 6. Performance compared with Batch 4.1A

| Gate                  | 4.1A (run 6)                                   | 4.1B run 2 (`d854b00`) | 4.1B run 6 (`29f0284`) |
| --------------------- | ---------------------------------------------- | ---------------------- | ---------------------- |
| 10b performance smoke | 12/14 then 14/14 (fixture defect, since fixed) | 14/14, 256 s           | **14/14**, 233 s       |
| S31 full-volume gate  | 10/10, 423 s                                   | 10/10, 411 s           | **10/10**, 452 s       |

Thresholds and performance fixtures are unchanged.

## 7. Not done

- No mutation testing (no application source changed; NOTES §7).
- No GitHub Actions, deployment or production migration.
