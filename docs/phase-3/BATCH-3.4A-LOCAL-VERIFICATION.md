# Phase 3, Batch 3.4A — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment. Commits carry `[skip ci]`, and no GitHub Action was triggered.

| Item            | Value                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.4A: eligibility enforcement for scheduling (backend, plus one Phase 2 compatibility field, P34A-13)                                                                                                                                                                                                                                                |
| Commit verified | **Option A round (2026-11-12):** final **product** code `eff499b8efb9bd4adf79052e6c08383c683a248d` (unchanged); final **test** code `a0d6397861c12d08e1fa2488e8b419a1c40963c9`. See that section for the 15-check results. **Earlier rounds:** R-1 (`eff499b`, 14/15 twice, root cause below), acceptance (`0ee6088`, 15/15) and the first round (`4de208b`, 15/15) |
| Working tree    | Clean at the start of the run (`dirty=0`)                                                                                                                                                                                                                                                                                                                           |
| Baseline        | `main` at `534c2c8171fea1d7e860539151fa28825154bc1d` (Batch 3.3, PR #30)                                                                                                                                                                                                                                                                                            |
| Date            | 2026-11-12 (acceptance round); 2026-11-11 (previous round)                                                                                                                                                                                                                                                                                                          |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** in a disposable local container; non-superuser owner role                                                                                                                                                                                                                                                |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                                                                                                                                                                                       |
| Production      | **Not touched.** No Railway access, no deployment, no change to production data                                                                                                                                                                                                                                                                                     |

## Option A round (2026-11-12): test-only `deadlock_timeout` and final verification

**Owner decision:** Option A was approved. PostgreSQL's deadlock detection drops to **100 ms on disposable test databases only**, to fix the T1/I1 runtime variance diagnosed in the R-1 round (below). No product code changed. The final product code is still `eff499b`.

### The change (test infrastructure and documentation only)

| File                                              | Change                                                                                                                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/support/schedule-sql.ts`           | `TEST_DEADLOCK_TIMEOUT = '100ms'` and `connectForRaces(url)`, described below                                                                                                                                                                     |
| `apps/api/test/schedules-concurrency.int-spec.ts` | The race connections use `connectForRaces`: T1/T2 `a`/`b`, the 8 T8 workers, and the T10 scratch `m1`/`m2`. A new first test, "test configuration (Option A)", checks the effective value on both race connections and a genuine deadlock (below) |
| `docs/LOCAL-SETUP.md`                             | How the setting is applied, and which servers may and may not be configured                                                                                                                                                                       |

**What `connectForRaces(url)` does:**

1. It runs the repository's guard, `assertSafeTestDatabase`, on the exact URL it connects to, so only local `*_test` targets pass.
2. If the effective value is not `100ms`, it sets it **per session**.
3. If the role may not set it, it fails loudly and names the container-level fix. **No privilege is granted.**
4. It re-reads `SHOW deadlock_timeout` and fails on any other value. The races therefore never run silently at the 1 s default.

**Unchanged:** the 15 s timeout, the lap counts (`RUNS` 200, `STRESS_OPS` 2000), the barriers and jitter, the accepted codes (`23P01`/`40P01`, `23514`/`40P01`, `40P01`/`23505`), the committed-exactly-once checks, the invariant-view checks, application code, migrations, the CI workflow and docker compose.

### Where the setting applies

| Environment                                                                                                                      | Mechanism                                                                                                                                                               | Effective value                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **CI** (`.github/workflows/ci.yml`)                                                                                              | The tests connect as the service container's `POSTGRES_USER` `iok`, a superuser, so the **session** `SET` succeeds. No workflow change                                  | 100 ms on the race sessions only                                                              |
| **docker compose** (local)                                                                                                       | Same: the compose user is the container superuser, so the session `SET` applies. **The compose server is not reconfigured**; it also hosts `iok_hrms_dev`               | 100 ms on the race sessions only                                                              |
| **This verification container** (`iok-pg17`, disposable, test databases only), with the **non-superuser** role `iok_local_owner` | The session `SET` is refused (`42501`), as demonstrated. The container's own superuser ran `ALTER SYSTEM SET deadlock_timeout = '100ms'` and reloaded the configuration | `SHOW` returns `100ms` from the configuration file for `iok_local_owner`; nothing was granted |
| **Staging and production**                                                                                                       | Not touched; the helper is test code and refuses non-`*_test` targets                                                                                                   | PostgreSQL default                                                                            |

**Negative control,** before the container was configured: the suite failed at once with "deadlock_timeout must be 100ms … configure the disposable test container instead". It did not run the races at 1 s.

### The new configuration test

The test (about 110 ms):

- **Effective value:** `SHOW deadlock_timeout` is `100ms` on both race connections.
- **A genuine deadlock:** two sessions take advisory locks in opposite order. Exactly one gets `40P01`, and the other acquires its lock and **commits**. Detection takes **< 1,000 ms**, which proves the 1 s default is not in effect.
- **Clean-up:** both sessions are usable afterwards, and no advisory lock is left. Both transactions are ended in a `finally` block, so a failure cannot poison the later races (a review fix).

### Stability: `schedules-concurrency` on freshly recreated, migrated databases

Every run used effective `deadlock_timeout` 100 ms.

| Code                  | Run | Result | File | Config test | T1/I1  | Deadlocks in T1/I1 | T1/I2  | D1     | T8     | Deadlocks in the file |
| --------------------- | --- | ------ | ---- | ----------- | ------ | ------------------ | ------ | ------ | ------ | --------------------- |
| `cc7dd1d`             | 1   | 12/12  | 94 s | 0.11 s      | 4.83 s | ~8                 | 35.8 s | 13.7 s | 32.3 s | 676                   |
| `cc7dd1d`             | 2   | 12/12  | 81 s | 0.11 s      | 2.12 s | ~18                | 29.8 s | 13.8 s | 27.8 s | 608                   |
| `cc7dd1d`             | 3   | 12/12  | 82 s | 0.11 s      | 2.47 s | ~18                | 30.9 s | 13.3 s | 27.7 s | 608                   |
| **`a0d6397`** (final) | 1   | 12/12  | 86 s | 0.11 s      | 3.20 s | ~27                | 30.8 s | 13.8 s | 31.0 s | 658                   |
| **`a0d6397`** (final) | 2   | 12/12  | 81 s | 0.11 s      | 2.99 s | ~26                | 30.6 s | 14.1 s | 25.4 s | 602                   |
| **`a0d6397`** (final) | 3   | 12/12  | 85 s | 0.11 s      | 2.35 s | ~18                | 32.0 s | 13.8 s | 29.5 s | 643                   |

**Before Option A:**

- T1/I1 took 9.3 s, up to more than 15 s (a timeout);
- T1/I2 took about 207 s;
- T8 took about 236 s;
- the file took about 280 s.

**What the numbers show:**

- Deadlocks are still produced and detected in volume (600+ per file), so **the races remain fully adversarial**.
- Up to 27 deadlocked laps now cost about 3 s instead of about 27 s. The runtime no longer depends on how many laps deadlock.
- The per-lap assertions held throughout: exactly one commit, the loser `23P01` or `40P01`, the invariant view empty.

### Full 15-check runs on the final commit `a0d6397`

**Before each run:**

- no stale API, Next.js, Playwright or `prepare-db` processes;
- a clean tree;
- `DATABASE_URL` and `E2E_DATABASE_URL` on local `*_test` databases, with effective `deadlock_timeout` 100 ms;
- `CI=1`;
- the pressure sampler and the JSON reporter on.

**Run 1** (`checks-optA2`): **14 of 15.** Checks 1–9 and 11–15 passed:

- unit 148 + 102 + 507;
- 37 migrations, no drift;
- builds;
- browser and accessibility **130/130**;
- no known vulnerabilities;
- gitleaks clean;
- backup and restore 11/11.

**Check 10:** 1,058 passed, 1 failed, **0 skipped**. **`schedules-concurrency` passed completely.** Inside the full run, T1/I1 took 2.0 s, and I/O pressure during the file was 0.28%.

- **The one failure** was the S31 program-month **preview p95: 3,365 ms** against 2.5 s. Its p50 was a normal 566 ms: one slow sample in 20. It is the intermittent outlier documented in `../perf/phase-3-3.4a.md`.
- **The JSON reporter's timestamps confirm the I/O cause.** During the performance file, I/O pressure peaked at **21.4% "full"**, with 23 samples above 5%, while CPU pressure was at most 0.19%. The file seeds about a million rows right before measuring; checkpoint and write-back I/O from that seed is the likely source of the stall.
- **This is a pre-existing sensitivity of the 3.1A/3.2 performance suite**, unrelated to Option A or to 3.4A. **The threshold was not changed.**
- **The 3.1B RM3-C test executed and passed** in this run, at about 11:30 Toronto time, outside its self-skip window.

**Run 2** (`checks-optA3`, on `a0d6397`): **14 of 15.** Check 10: 1,058 passed, 1 failed, 0 skipped.

- `schedules-concurrency` passed: T1/I1 took 2.5 s.
- **The preview passed** (p95 641 ms).
- **The failure was a defect in my own 3.4A race barrier** (test code), in the M2 test "control and race for activation".
  - The barrier saw the request's ungranted lock in `pg_locks` before the backend had set `wait_event_type = 'Lock'` in `pg_stat_activity`. PostgreSQL sets that field just before the backend sleeps.
  - The self-verification then asserted on that in-between observation.
  - **Fix (`c4eecd9`):** the polling loop waits until both conditions hold. It is still condition-based, and no assertion was weakened.
  - **After the fix:** the eligibility suite passed **26/26 on three consecutive runs**, on freshly migrated databases. Mutants **E25–E32 were re-run and are all still killed**, each by its targeted race test.

**Run 3** (`checks-optA4`, on `c4eecd9`): **14 of 15.** Check 10: 1,058 passed, 1 failed, 0 skipped.

- `schedules-concurrency` passed, the preview passed (p95 613 ms), and the eligibility suite passed.
- **The failure was the Phase 2 test `work.int-spec.ts` A6.** Its setup step, creating a person, got `409` after 20 ms. A6 is a pre-existing Phase 2 test, unchanged since Batch 2.7, and shares no code with Option A or 3.4A.
- **The likely cause is a random test-data collision.**
  - The helper names every person "Amina Work⟨suffix⟩". The suffix keeps only the a–f characters of a random UUID, truncated to 8. That is shorter than 8 characters in about 5.4% of draws, and only 1,296 values at 4 letters.
  - The Phase 2 duplicate rule refuses an exact `name_key` match (`409 POSSIBLE_DUPLICATE`).
  - By the end of the run the shared test database held **745** "Amina" people.
- **Not fully confirmed:** the log truncates the response body.
- **Not systematic:** `work.int-spec.ts` alone on fresh databases passed **20/20 three times**.
- **Recommended follow-up, outside this authorization:** make that fixture's suffix full-entropy, as `schedules-concurrency` already does.

**Run 4** (`checks-optA5`, on `c4eecd9`, the final test code): ✅ **15 of 15.**

| #   | Check                   | Exit | Duration | Result                                                     |
| --- | ----------------------- | ---- | -------- | ---------------------------------------------------------- |
| 1   | Formatting              | 0    | 12 s     | Clean                                                      |
| 2   | Linting                 | 0    | 40 s     | No errors, no warnings                                     |
| 3   | Typechecking            | 0    | 14 s     | All packages                                               |
| 4   | Unit tests              | 0    | 11 s     | contracts 148/148, web 102/102, API 507/507                |
| 5   | Prisma validate         | 0    | 2 s      | Valid                                                      |
| 6   | Fresh database          | 0    | 0 s      | Dropped and recreated                                      |
| 7   | Migrations              | 0    | 1 s      | 37 migrations                                              |
| 8   | Drift                   | 0    | 2 s      | No difference                                              |
| 9   | Migration status        | 0    | 1 s      | Up to date                                                 |
| 10  | API integration         | 0    | 857 s    | **1,059/1,059** tests in **93/93** files, **none skipped** |
| 11  | Production builds       | 0    | 14 s     | All three                                                  |
| 12  | Browser + accessibility | 0    | 350 s    | **130/130** (`CI=1`; servers started by Playwright)        |
| 13  | Dependency audit        | 0    | 1 s      | No known vulnerabilities                                   |
| 14  | Secret scan (gitleaks)  | 0    | 1 s      | 253 commits; no leaks                                      |
| 15  | Backup and restore      | 0    | 7 s      | All 11 PASS                                                |

**What check 10 included:**

- the Option A configuration test (0.11 s);
- T1/I1 in **1.9 s**;
- the eligibility suite 26/26 (H1 race: end first 12, classification first 0);
- **the 3.1B RM3-C test, which executed and passed** (outside its near-midnight self-skip window);
- performance: preview p50 551 / p95 632 ms; publish 1.44 s; engine p95 25 ms;
- peak I/O pressure: 5.3%.

**After the run:** no API, Next.js, Playwright or `prepare-db` processes remained.

**Summary of the Option A round:**

- **Four full runs on the final test code, `a0d6397` then `c4eecd9`.** `schedules-concurrency` passed in every one.
- **The three 14/15 runs** each had a different, investigated failure, unrelated to the deadlock change:
  - an I/O-correlated preview outlier;
  - a defect in my M2 barrier's self-check, now fixed;
  - a Phase 2 random-name collision.
- **The final run passed 15 of 15.**
- **No threshold was changed and no test was skipped.**

## R-1 round (2026-11-12): the 15 checks on `1c741e5` (code = `eff499b`)

**The change under test:** R-1. `UNCLASSIFIED` → `ADVISORY` is Owner-only (one condition in `classify`), with two new tests.

**Targeted verification before the full runs:**

- **Eligibility suite:** **26/26** on three consecutive runs.
- **Affected suites:** migration, route protection, organization, documents, qualifications, and the access and organization concurrency suites: **93/93**.
- **Unit:** 507/507.
- **Mutants E25–E32:** all killed; E31 (R-1 reverted) by both R-1 tests.
- **Independent re-review:** no Critical, High or Medium findings.

**Before each run:**

- no stale processes;
- a clean tree;
- only `*_test` databases;
- `CI=1`;
- the pressure (PSI) sampler running.

**Two full runs, both 14 of 15.** Checks 1–9 and 11–15 passed in both. Check 10 failed in both, on the same 3.1A test file. **Neither is reported as a pass.**

| Run                                                | Check 10               | Failures                                                                                                                                                            |
| -------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks-r1`                                        | 1,055 passed, 3 failed | `schedules-concurrency` T1/I1 (timeout at 15 s), then T1/I2 as a consequence; and the S31 program-month preview p95 (one slow sample; I/O pressure peaked at 18.6%) |
| `checks-r1b` (instrumented: JSON reporter and PSI) | 1,055 passed, 3 failed | `schedules-concurrency` T1/I1 (timeout at 15 s), then T1/I2 and D1 as consequences. **The preview passed**                                                          |

**The other results were the same in both runs:**

- unit 148 + 102 + 507;
- 37 migrations, with no drift;
- browser and accessibility **130/130**;
- no known vulnerabilities;
- gitleaks: 246 commits, no leaks;
- backup and restore 11/11;
- eligibility suite 26/26 within check 10;
- H1 race (`r1b`): end first 11, classification first 1.

**Root cause of the T1/I1 timeouts, established in `checks-r1b`.** This **corrects the acceptance round's attribution to I/O stalls.**

1. **I/O and CPU were idle.** In `r1b`, the JSON reporter's file start times put T1/I1 in a window where I/O pressure peaked at **0.18%** and CPU pressure at 3.9%.
2. **The file uses its own fresh scratch database**, so database size is not a factor either.
3. **The Postgres log shows exactly one `deadlock detected` per second** throughout T1/I1 (14:34:00 → 14:34:16, 16 deadlocks). `deadlock_timeout` is **1 s**.
4. **Why each deadlock costs a second.** T1/I1 deliberately races two transactions to commit together. When both deferred exclusion checks wait on each other, PostgreSQL detects the deadlock only after `deadlock_timeout` and aborts one transaction. The test accepts that outcome (`40P01`) as correct; exactly one transaction committed on every lap that finished.
5. **So the runtime is roughly the number of laps that deadlock, times 1 s.** That number varies from run to run by chance.
6. **The passing diagnostic run (T1/I1 in 9.3 s) also logged one deadlock per second**, but only about 9 deadlocked laps. The failing runs reached 15 or more.

**Conclusion:**

- **The failure is a pre-existing Phase 3.1A test-design fragility.** The 15 s budget is exceeded whenever 15 or more of the 200 laps deadlock.
- **It is not a 3.4A regression.** No 3.4A migration or trigger touches `shift_occurrences`, and the test inserts with raw SQL.
- **The follow-on failures (I2, D1) are artifacts.** Vitest does not stop a timed-out test's loop, which keeps using the shared connections `a` and `b`.
- **The preview outlier is a separate, intermittent single-sample effect** documented in `../perf/phase-3-3.4a.md`. It passed in `r1b`.

**Not done:** no threshold was changed, no test was skipped, and no further blind reruns were made.

**Options for the owner** (any of them changes test infrastructure, so it needs approval):

- (a) lower `deadlock_timeout` for the **disposable test cluster** only (for example 100 ms in the test container and CI service configuration). The assertions and the 15 s budget stay unchanged, and deadlocks are detected faster;
- (b) record T1/I1's deadlock count and budget its runtime per deadlock;
- (c) accept a rerun, with the explanation above, as the verification for this round.

## Acceptance round (2026-11-12): the 15 checks on `3577ed2` (code = `0ee6088`)

**Before the run:**

- no stale API, Next.js, Playwright, `prepare-db` or vitest processes;
- the working tree was clean (`dirty=0`);
- the suites target only local `*_test` databases (`iok_hrms_test`, `iok_hrms_e2e_test`, uniquely named scratch databases), enforced by `test-database-guard.ts`;
- **`CI=1`**, so Playwright reused no server;
- a pressure (PSI) sampler recorded I/O and CPU stalls every second.

| #   | Check                         | Exit | Duration | Result                                                                                                                  |
| --- | ----------------------------- | ---- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 11 s     | Clean                                                                                                                   |
| 2   | Linting                       | 0    | 34 s     | No errors, no warnings                                                                                                  |
| 3   | Typechecking                  | 0    | 15 s     | All packages                                                                                                            |
| 4   | Unit tests                    | 0    | 12 s     | contracts **148/148**, web **102/102**, API **507/507**                                                                 |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                                                                   |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                                                                                   |
| 7   | Migrations                    | 0    | 2 s      | **37** migrations                                                                                                       |
| 8   | Drift                         | 0    | 2 s      | No difference                                                                                                           |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                                              |
| 10  | API integration               | 0    | 1,241 s  | **1,055 passed, 1 skipped** (1,056) in **93/93** files, the S31 performance suite included. The skip is explained below |
| 11  | Production builds             | 0    | 11 s     | All three                                                                                                               |
| 12  | Browser + accessibility       | 0    | 337 s    | **130/130** (`CI=1`, servers started by Playwright)                                                                     |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                                                |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 2 s      | 242 commits; no leaks                                                                                                   |
| 15  | Backup and restore            | 0    | 8 s      | All 11 PASS                                                                                                             |

**The one skipped test** is `schedules-slot-protection-corrections.int-spec.ts:528`, "RM3-C: a later JOINT holder duty in a started slot…", from Batch 3.1B.

- It calls `ctx.skip()` by design when its three-hour slot, starting 10 minutes before "now", would cross local midnight in Toronto. A Salah slot never crosses midnight.
- The run reached it at about 21:40 Toronto time, so it skipped. It is a pre-existing time-of-day guard, not a hidden failure.
- **It did not execute in this run.** It executed and passed in the previous round's full run (`4de208b`: 1,050 passed, none skipped).

**Acceptance-round evidence:**

- **Eligibility suite:** 24/24 (H1 race in this run: end first 12, classification first 0).
- **Performance:**
  - engine: 3,000 duties p95 27 ms; one duty p95 2 ms;
  - preview: p50 571 / p95 621 ms;
  - publish: 1.39 s;
  - report: p95 2,533 ms; state: p95 227 ms.
- **I/O pressure during the run:** peak "full" 6.9%; 12 samples above 5%.

### Acceptance-round runs before the passing one, kept for the record

**Affected-suites run (before the full checks), on the non-fresh shared `iok_hrms_test`, immediately after a Docker restart:** 186 of 188 passed.

- `schedules-concurrency` T1/I1 (200 laps of committing transactions; limit 15 s) timed out.
- T1/I2 then failed at run 0 (`committed: 0`). Vitest does not stop a timed-out test's loop, so I1 kept racing on the same two connections while I2 ran. I2's failure is a consequence of I1's, not a separate defect.
- Run alone afterwards, the file passed 11/11, with T1/I1 at **9.5 s**.

**Full 15-check run on `3577ed2` (fresh database, `CI=1`): 14 of 15 passed; check 10 failed** with 1,053 passed and 3 failed. **No product code was involved.** The code under test is identical to `4de208b`, where these tests passed, and this round changed only the eligibility test file.

- `schedules-concurrency` T1/I1 timed out at 15 s, and T1/I2 again followed as its consequence.
- The S31 program-month preview had a p95 of **3,260 ms** against the 2.5 s limit. Its p50 was a normal 548 ms: one slow sample in 20, the outlier pattern documented in `../perf/phase-3-3.4a.md`.

**Investigation, rather than a blind rerun:**

1. Host I/O pressure at the end of that run was `io full avg10` **10.5%**.
2. `pg_test_fsync` on the database volume afterwards measured about 270 µs per fsync (3,600–4,400 per second), so the disk is healthy when it is not stalled.
3. Postgres checkpoint write times are dominated by pacing, so they are not evidence either way.
4. **A diagnostic run** of the two affected files alone, on a freshly recreated and migrated database, with the pressure sampler running, passed **23/23**:
   - T1/I1 took 9.3 s;
   - the preview samples were 539–625 ms in run order;
   - peak `io full` was 4.3%, and never above 5%.
5. **Conclusion at the time (corrected in the R-1 round, above):** the failures coincide with transient I/O stalls in this shared container. For T1/I1 this was wrong: its timeouts come from deadlock detection (`deadlock_timeout` 1 s per deadlocked lap). Both tests are wall-clock bound, and T1/I1 normally uses about 62% of its limit.
6. **Thresholds were not changed.**
7. The passing run above was made with the sampler running, so any recurrence could be correlated with pressure. Its peak was 6.9%.
8. **Recommendation:** treat T1/I1's margin as a known CI-environment sensitivity. If it recurs on GitHub CI, profile it there before considering any change to the test.

**Concurrency tests added in this round:**

- six permission-revocation race tests, each self-verifying its race window;
- mutants E25–E30, each killed by its targeted test (results in `BATCH-3.4A-SECURITY-REVIEW.md`).

**Fixes to this round's own test code:**

- the race barrier first held the lock in shared mode, so the shared-lock end operation never waited; it was changed to exclusive, as a real revocation holds it;
- a lint error (an unused initial value), fixed in `0ee6088`.

Neither changed product behaviour.

## Previous round: the 15 checks (`4de208b`, 2026-11-11)

| #   | Check                         | Exit | Duration | Result                                                                                                                                                                       |
| --- | ----------------------------- | ---- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 11 s     | Clean                                                                                                                                                                        |
| 2   | Linting                       | 0    | 37 s     | No errors, no warnings                                                                                                                                                       |
| 3   | Typechecking                  | 0    | 13 s     | All packages                                                                                                                                                                 |
| 4   | Unit tests                    | 0    | 10 s     | contracts **148/148**, web **102/102**, API **507/507**                                                                                                                      |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                                                                                                                                        |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                                                                                                                                        |
| 7   | Migrations                    | 0    | 2 s      | **37** migrations, applied as the non-superuser owner                                                                                                                        |
| 8   | Drift                         | 0    | 1 s      | No difference                                                                                                                                                                |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                                                                                                   |
| 10  | API integration               | 0    | 1,216 s  | **1,050/1,050** tests in **93/93** files, none skipped (3.3: 1,025 in 91), the S31 performance suite included                                                                |
| 11  | Production builds             | 0    | 12 s     | All three                                                                                                                                                                    |
| 12  | Browser + accessibility       | 0    | 351 s    | **130/130**. `CI=1`: Playwright started its own API (after `prepare-db.ts` recreated and migrated the e2e database) and its own Next.js server; nothing was reused           |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                                                                                                     |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 2 s      | 237 commits; no leaks                                                                                                                                                        |
| 15  | Backup and restore            | 0    | 7 s      | All 11 PASS. The fingerprints include `eligibility_requirements` with `enforcement`, `scheduling_settings` and the publication snapshots; the new guard triggers are present |

**Performance inside check 10 (S31):**

- engine: 3,000 duties p95 **25 ms**; one duty p95 **2 ms**;
- publication preview: p50 557 / p95 **639 ms** (limit 2.5 s);
- publishing a program month: **1.33 s** (target ≤ 5 s);
- report: p95 2,402 ms; state: p95 231 ms.

**H1 race in this run:** the Admin's end ran first in 11 laps and the Owner's classification ran first in 1; both orderings were observed.

**After the run:** no API, Next.js, Playwright or `prepare-db` processes remained.

### Earlier runs in this batch, kept for the record

**Run on `b76bc6b`: stopped after check 4 failed.** Two unit tests failed. Neither was a behaviour defect.

- **The audit action catalogue** (`audit-actions.spec.ts`) requires every `organization.*` action the API records to be listed in `AUDIT_ACTIONS`, so the audit viewer can filter by it. `organization.eligibility_requirement.classified` and `organization.scheduling_eligibility.activated` were missing. They were added to the catalogue.
- **The snapshot unit test** (`eligibility.spec.ts`) predated the security review's M1 fix, which adds `acknowledgementReason` to snapshots. The expectation was updated, and the test now also asserts that a reason is recorded with an eligibility acknowledgement.

Both were fixed in `1de2ea4`. The remaining checks of that run were stopped.

**Run on `1de2ea4`: checks 1–9 passed; stopped by me during check 10.** While the verification report was being written, I found that bulk one-off creation (`POST /schedules/occurrences/bulk`) had no eligibility test. The run was stopped. The test was added in `089a91c`; its first version expected one finding where the API correctly returns one per item, and that expectation was corrected. A mutant removing the bulk check (E24) was killed.

**Run on `089a91c`: checks 1–9 and 11 passed; check 10 failed; stopped during check 12.** Integration ran 1,034 tests with none failing, but **two files failed to load**: `scope-parity.int-spec.ts` and `scoped-performance.int-spec.ts`. Nest reported "can't resolve dependencies of the DocumentsService … index [4]" (`PeopleService` was `undefined` at runtime).

- **Cause: a runtime import cycle introduced by 3.4A.** `eligibility.ts` imported `bestQualification` from `qualifications.service.ts`, which closed the cycle `people.service → slot-safeguarding → scheduling.service → eligibility → qualifications.service → documents.service → people.service`.
- Those two suites build their Nest module starting from `PeopleService`, so they hit the cycle. The rest of the suite boots through `AppModule`, whose import order happens to avoid it. That is why the targeted runs earlier in this batch did not show the problem.
- **Fix (`f9a164e`):** `bestQualification` moved unchanged into the dependency-free module `documents/qualification-standing.ts`. A static check confirms `documents.service` is no longer reachable from `people.service`. The two suites, plus the qualifications, documents and eligibility suites, then passed: **72/72**.
- **Hazard after the fix:** one standalone unit run immediately after the fix showed 1 failed out of 507. It came while the killed check processes (Next.js and Playwright) were still exiting, and its output was not captured. Eleven further consecutive runs passed 507/507, and check 4 below is the authoritative result. **The test was not identified. This is recorded as an unexplained, intermittent failure.**

**Run on `f9a164e`: 14 of 15 checks passed; check 12 (browser) failed for an environmental reason, which was then corrected.**

- **Integration:** 1,049/1,049 tests in 93/93 files, the performance suite included.
- **First failure, environmental:** almost every browser test failed within about 90 ms with `relation "users" does not exist`.
  - **Cause:** when I stopped the `089a91c` run, an e2e database-preparation process and its API server (`dist/main.js`) survived. Playwright's `reuseExistingServer` (enabled outside CI) attached to them. So the freshly recreated e2e database was never migrated.
  - I killed the stale processes and re-ran check 12 alone on the same code. That time Playwright started its own servers, `prepare-db.ts` ran `prisma migrate deploy` on the new database, and 128 tests passed.
- **Second failure, a real 3.4A regression:** `a11y.e2e.ts` "reflows at 320 CSS px (WCAG 1.4.10)" failed on `/roles/new`. Its dependent summary test did not run.
  - **Diagnosis:** a temporary, uncommitted diagnostic listed the overflowing elements. Every item in the Organization permission group was 325 px wide in a 320 px viewport.
  - **Cause:** the new key `organization.manage_safeguarding` (32 characters, the longest in the catalogue; the previous longest was 28) is rendered as unbreakable `<code>`, and it set the list's minimum width.
  - **Fix (`dd9c58e`):** permission keys in the role editor and role view, and audit action names (3.4A adds a 47-character action), use the codebase's existing `break-all` convention.
  - **Verification:** the web app was rebuilt, and `a11y.e2e.ts` and `admin.e2e.ts` passed 22/22 under `CI=1`.
- **Also in `dd9c58e`:** the security review's H1 bypass-attempt test (see the security review).

**Before the final run:**

- no stale API, Next.js, Playwright, `prepare-db` or vitest processes;
- the working tree was clean;
- the suites target only local `*_test` databases, enforced by `test-database-guard.ts`. Scratch databases have unique names; a few left by interrupted runs were not reused.
- The final run exported **`CI=1`**, which disables Playwright's `reuseExistingServer`. It is the only effect of `CI` in this repository; I checked with a search.

**Run on `dd9c58e` (`CI=1`): checks 1–2 passed; check 3 (typecheck) failed and the run was stopped.**

- **Cause:** the new H1 test probed `DELETE` through the shared test client, whose method type has no `delete`.
- **Why it was missed:** my pre-commit typecheck was piped through `grep`, which hid both the error and the exit code.
- **Fix (`4de208b`):** `PATCH` and `PUT` go through the client, and `DELETE` through supertest. Typecheck, lint and format were then run with their **exit codes checked** (all 0), and the eligibility suite passed 18/18.

All 15 checks were then re-run on `4de208b`.

**Lessons recorded:**

- Targeted suite runs missed three defects that only the full checks caught:
  - the unit-test pins after `4c41aea`;
  - the import cycle, which is visible only to suites that build their own Nest module;
  - the 320 px reflow.
- A check's exit code must never be piped through `grep` (the `dd9c58e` typecheck).
- Stopping a check run must also stop its e2e servers; the final run's `CI=1` prevents any reuse.

No test was weakened, skipped or retried to obtain a pass.

## Batch 3.4A evidence beyond the 15 checks

All of the following are included in checks 4 and 10 unless stated otherwise.

| Area                     | Evidence                                                                                                                                                                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eligibility enforcement  | `eligibility-enforcement.int-spec.ts`: **18 tests**, in their own scratch database because activation is one-way (listed below)                                                                                                                                                                       |
| Migration and direct SQL | `eligibility-migration.int-spec.ts`: **5 tests**: fresh install; redeploy; the guards through direct SQL, including activation completeness; and the upgrade from `20261121120000_overlap_authorizations`, where existing requirements become `UNCLASSIFIED` and the Phase 2 fingerprint is unchanged |
| Unit                     | `eligibility.spec.ts`: **6 tests** of the tiers, disclosure and snapshots                                                                                                                                                                                                                             |
| Pins                     | Route protection: 4 new routes. Permission catalogue: `organization.manage_safeguarding`. Upgrade fingerprints of 10 migration tests. Audit action catalogue. Publication problem and warning code sets                                                                                               |
| Mutation testing         | **24 of 24 source mutants and 5 of 5 database mutants killed**, after two survivors were found and the tests strengthened (below)                                                                                                                                                                     |
| Performance (S31)        | Engine, 3,000 duties: p95 **29–33 ms**. One duty: p95 **2 ms**. Program-month publish: **1.41 s** (target ≤ 5 s). One preview outlier was investigated (not a code defect) and the threshold was kept. See [`../perf/phase-3-3.4a.md`](../perf/phase-3-3.4a.md)                                       |
| Security review          | Independent and read-only. **1 High, 4 Medium, 5 Low.** The High finding and the Medium findings M1–M3 were fixed with regression tests, and M4 was mitigated. L2 and L5 were fixed; L1, L3 and L4 are documented as residuals. See [`BATCH-3.4A-SECURITY-REVIEW.md`](BATCH-3.4A-SECURITY-REVIEW.md)  |
| Backup and restore       | Check 15. It fingerprints `eligibility_requirements`, `scheduling_settings` and the publication snapshots, checks the new guard triggers, and refuses a `DELETE` of `scheduling_settings` after restore                                                                                               |

**Tests in `eligibility-enforcement.int-spec.ts`:**

1. R11.5: creating a requirement requires `BLOCKING` or `ADVISORY`.
2. S43 classification authority: upgrades need `organization.manage`; downgrades need the Owner; both are audited.
3. Security review H1: ending a `BLOCKING` requirement needs the Owner.
4. **H1 bypass attempts** (after activation):
   - ending on past, current and future dates;
   - a classification downgrade;
   - recreating an `ADVISORY` copy over the same period, today or later (`409` clash);
   - an additive `ADVISORY` requirement of another scope, after which the `BLOCKING` requirement still refuses one-off creation (`NOT_ELIGIBLE`) and publication (`SAFEGUARDING_REQUIREMENT_UNMET`);
   - `PATCH` or `DELETE` (no such routes);
   - an Admin end racing an Owner upgrade over 12 laps: the end succeeds only on the `ADVISORY` version, and a `BLOCKING` requirement is never ended by the Admin.
5. Security review M3, M4 and L5: report counts, pending counts and SELF access.
6. Before activation: unmet requirements are shown but block nothing; publications record `NOT_ACTIVE` and a snapshot.
7. Before activation: a one-off duty for an ineligible holder is created normally.
8. The preflight report (counts only); the static route is not captured by `GET /:id`.
9. Activation is refused while requirements are unclassified, with stale counts, or without Owner authority; after it succeeds it is one-way.
10. `UNVERIFIED`, `EXPIRED` by the end of an overnight duty, and `REVOKED` never meet a blocking requirement (one-off creation refused).
11. **Bulk one-off creation:** a blocking failure refuses the whole request with one finding per item, and nothing is written. Advisory warnings need acknowledgement with a reason; each created duty is audited.
12. A met requirement never blocks; its snapshot records the evidence and does not change when the qualification is archived later.
13. **S35:** publication is blocked when the holder stops meeting a `BLOCKING` requirement. A cancellation of their duty is not blocked.
14. **R3 tier 2:** `ADVISORY` unmet and `EXPIRING_SOON` warn and need acknowledgement **with a reason**, which is stored in the snapshot and the audit (M1).
15. An unclassified requirement, which can only exist through the migration or SQL, blocks with its own code.
16. Workforce impact: a `REASSIGN` target that fails a blocking requirement is refused; ineligible successors stay drafts.
17. Move-future-duties: an ineligible successor stays a draft; an eligible one is published (the control).
18. **Race:** a classification upgrade and a publication serialize under the access lock (8 laps). Each lap's outcome matches the rule set the publication saw.

**Acceptance criteria affected by 3.4A:**

| Criterion                          | 3.4A evidence                                                                                                                                     | Remainder                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| SA40 (eligibility tiers, snapshot) | Tests 10–15: missing or unmet blocks; advisory and expiring warn and need acknowledgement; the snapshot is stored and does not change             | The position-suitability warning and coverage candidates are **3.4B** |
| SA42 (Scenario F, one-off duty)    | Tests 7, 10 and 11: eligibility on one-off creation, single and bulk, with the 3.1A `ONE_OFF` origin and audit and the 3.3 overlap gate unchanged | The coverer context is **3.4B**                                       |
| SA44–SA47 (workforce impact)       | Tests 16 and 17, plus the 3.2 impact suites unchanged in check 10                                                                                 | `OPEN_COVERAGE` and coverage revalidation are **3.4B**                |
| SA49 (route protection)            | The 4 new routes are pinned                                                                                                                       | —                                                                     |
| SA55 (serialized publish)          | Tests 4 and 18, plus the 3.2 and 3.3 races unchanged                                                                                              | —                                                                     |
| SA35–SA39, SA41, SA43, SA53, SA54  | —                                                                                                                                                 | **3.4B** (coverage)                                                   |

**Mutation testing.** Each mutant was applied to a temporary copy of a file; none was committed.

- **Source mutants E01–E17**, written before the review, cover:
  - the tiers;
  - activation;
  - the evaluation date;
  - the gates in publish, preview, one-off creation and impact;
  - snapshots;
  - Owner authority;
  - the activation conditions;
  - report counts and disclosure.

  16 of the 17 were killed at first. **E15 survived:** the report treated a revoked or unverified qualification as met. Assertions that revoked and unverified qualifications stay unmet were added (`8f3b5d3`), and E15 is now killed. E15's first version also had invalid SQL; that was corrected before the result above was recorded.

- **Source mutants E18–E23** cover the security fixes: H1, M1 on publish, M1 on one-off creation, M3, M4 and L5. All six were killed.
- **Source mutant E24** removes the bulk one-off check. It is killed by test 11.
- **Database mutants D1–D5:**
  - **D1** (the `UNCLASSIFIED` guard), **D2** (one-way activation) and **D3** (no delete) were killed.
  - **D4** (the activation completeness CHECK) **survived at first.** A direct-SQL case updating the settings without an actor was added (`8f3b5d3`), and D4 is now killed.
  - **D5** (granting `manage_safeguarding` to Admin) cannot be deployed: the Phase 2 delegable-permission trigger refuses it, so the database itself blocks this mutant.
