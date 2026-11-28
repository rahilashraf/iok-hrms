# Phase 4, Batch 4.5B-1 — Local Verification

**Final executable commit:** `6318a3d544125080d0e7d0ad7bb4ee066f0159d1` (protected substitutes, Owner option B, §1.0d; later commits change documentation only). Earlier executable commits: `9996223` (PB11, runs E and F, §1.0b; PB15 re-measurement §1.0c), `f588c88` (PB8/PB9, run D), `ab093e8` (M3, run C), `b1d6cd5` (runs A and B).
**Baseline:** `main` `b0f2a890bf1bd237f83a51a04d5dbae70be1e166` (tree `7b90e1df1008fe2062c8daf60a77a2ec97a130eb`).
**Environment:** a local container with PostgreSQL 17 (Docker), Node 24 and pnpm; synthetic data only.

- **Databases:** the runs recreated `iok_hrms_test` and the E2E database. Integration, migration, race and performance specs create and drop their own scratch databases.
- **CI:** GitHub Actions were not triggered (Owner restriction; commits carry `[skip ci]`).

## 1. Final full verification

| Run   | Commit            | Scope                               |
| ----- | ----------------- | ----------------------------------- |
| **A** | `f20a942`         | Every stage                         |
| **B** | `b1d6cd5` (final) | Every stage the change could affect |

**Why run B:** in run A every stage passed except **check 02 (lint)**, which found three errors:

- an untyped `String(...)` of a revision-snapshot field in `rederiveAssignment`;
- an `async` test helper without `await`;
- a redundant union type in a test.

The fix (`b1d6cd5`):

- types the snapshot fields (same values; behaviour unchanged);
- touches the two test files.

**Stages run only in run A** (unaffected by the fix):

- browser E2E twice: the web app and the API's HTTP behaviour are unchanged;
- dependency audits: dependencies unchanged;
- backup and restore: no migration change;
- the performance stages and S31: the fix is a type annotation in a Phase 2 path they do not measure differently.

**Stages run on `b1d6cd5` (run B):** see §1.1 (filled from the run-B summary).

**Run A (`f20a942`):**

| #   | Check                                      | Result                        | Detail                                                 |
| --- | ------------------------------------------ | ----------------------------- | ------------------------------------------------------ |
| 01  | `pnpm format:check`                        | Pass                          |                                                        |
| 02  | `pnpm lint`                                | **Fail → fixed in `b1d6cd5`** | three errors (above)                                   |
| 03  | `pnpm typecheck`                           | Pass                          |                                                        |
| 04  | `pnpm test` (unit)                         | Pass                          | api 593, web 137, contracts 164                        |
| 05  | `prisma validate`                          | Pass                          |                                                        |
| 06  | Fresh test and E2E databases               | Pass                          |                                                        |
| 07  | `prisma migrate deploy` (fresh)            | Pass                          | includes `20261203120000_attendance_recompute_reasons` |
| 07c | Migration repeatability                    | Pass                          | "No pending migrations"                                |
| 08  | `pnpm db:drift`                            | Pass                          | no difference                                          |
| 09  | `prisma migrate status`                    | Pass                          |                                                        |
| 10  | `pnpm test:integration`                    | Pass                          | **1,518 passed, 0 failed, 0 skipped** (122 files)      |
| 10b | `pnpm test:perf:smoke`                     | Pass                          | 14 / 14                                                |
| 11  | `pnpm build`                               | Pass                          |                                                        |
| 12  | Browser (Playwright) E2E, first pass       | Pass                          | 159 / 159                                              |
| 12b | Browser E2E, second pass                   | Pass                          | 159 / 159                                              |
| 13  | `pnpm audit --prod --audit-level high`     | Pass                          | no known vulnerabilities                               |
| 13b | `pnpm audit --audit-level high`            | Pass                          | no known vulnerabilities                               |
| 14  | Secret scan (gitleaks, full history)       | Pass                          | 481 commits, no leaks                                  |
| 15  | Backup and restore rehearsal               | Pass                          | restored database up to date (PostgreSQL 17 client)    |
| 16  | S31 full-volume gate                       | Pass                          | 10 / 10                                                |
| 17  | Kiosk performance (4.2)                    | Pass                          | 2 / 2                                                  |
| 18  | Capture performance (4.3A)                 | Pass                          | 3 / 3                                                  |
| 19  | Administration and jobs performance (4.3B) | Pass                          | 2 / 2                                                  |
| 20  | Presence performance (4.4)                 | Pass                          | 5 / 5                                                  |
| 21  | Derivation performance (4.5A)              | Pass                          | 2 / 2                                                  |

### 1.0d Run G: protected substitutes, Owner option B (`6318a3d`, final)

The change touches `slot-management.ts` (`slotAdmitsProtectedSql`), comments in `coverage-substitute.ts`, and the derivation acceptance spec. It does not touch the derivation, migrations, contracts, dependencies or the web app. Environment: Node 24.22.1, PostgreSQL 17.11, recreated `iok_hrms_test`.

| #       | Check                                                                 | Result                                                            |
| ------- | --------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 01–04   | `pnpm verify` (format, lint, typecheck, unit, build)                  | Pass (api 593, web 137, contracts 164)                            |
| 10      | Integration (fresh database; includes every deterministic race suite) | **1,526 passed, 0 failed** (one new test)                         |
| 12, 12b | Browser E2E, twice                                                    | 159 / 159, 159 / 159                                              |
| 13      | Scheduling performance smoke                                          | 14 / 14                                                           |
| 16      | S31 full-volume gate                                                  | 10 / 10 (coverage candidates p95 135 ms; G7 publish p95 1,469 ms) |
| 14      | gitleaks                                                              | no leaks                                                          |

**Mutation testing (option B): 3 of 3 killed.**

- **B1** restores the never-published allowance (the decision's required mutation).
- **B2** accepts a CANCELLED published revision.
- **B3** ignores the working management.

**Not re-run** (unaffected):

- **Derivation throughput:** the derivation never calls `slotAdmitsProtectedSql`, and the environment did not change materially. PB15 keeps its §1.0c result (9/9 on `9996223`; full 54–57/s, backlog 53–59/s), with all earlier failed measurements preserved.
- **Migration checks:** run C.
- **Kiosk, capture, jobs and presence performance:** runs C/A.
- **Audits and the backup rehearsal:** run A.

### 1.0c PB15: controlled derivation throughput re-measurement (2026-11-27)

**Owner authorization:** a read-only performance investigation. No application code, threshold, fixture or benchmark condition was changed.

**Environment, verified before the runs:**

- **VM:** freshly rebooted (uptime 0 min, load 0.06), 4 vCPUs, 16 GB RAM, no cgroup CPU limit visible, root disk 45% used.
- **Software:** Node 24.22.1, PostgreSQL 17.11 (Docker `iok-pg17`, no container CPU or memory limits).
- **PostgreSQL settings:** `shared_buffers` 128 MB, `work_mem` 4 MB, `jit` on, `fsync` on, `synchronous_commit` on, `deadlock_timeout` 100 ms (the test-only setting, 3.4A Option A), `max_connections` 100.
- **Database state:** 21 databases (1.9 GB in total), including two leftover scale-test scratch databases from earlier interrupted runs (923 MB and 677 MB, idle). They were left in place, not dropped.
- **Code:** working tree clean at PR head `06201ab`; documentation only since the final executable commit `9996223`. The perf spec, perf config, `attendance-derivation/` and `attendance-jobs/` are byte-identical between `f588c88` and `9996223`.
- **No other processes:** no verification, mutation, browser or database-reset process was running.

**Method:**

- The canonical spec `test/attendance-derivation-performance.perf-spec.ts` (`vitest.perf.config.ts`), normal workload: 200 Person-days, its own scratch database per invocation.
- One warm-up, then five measured runs, then an interleaved same-environment comparison. For the comparison, `f588c88`'s `apps/api/src` was checked out temporarily and restored afterwards (tree clean).
- **Every invocation is listed** below. Throughput is in Person-days/s; p50 and p95 are per-Person-day derivation, in ms.

| Time (UTC) | Sources   | Invocation                        | 1-min load | Full   | Backlog | p50  | p95  | Kiosk p95 (ms) | Result       |
| ---------- | --------- | --------------------------------- | ---------- | ------ | ------- | ---- | ---- | -------------- | ------------ |
| 21:55:55   | `9996223` | warm-up                           | 0.06       | 57     | 56      | 16.7 | 20.5 | 25.2           | 2 passed     |
| 21:56:34   | `9996223` | 1                                 | 0.61       | 56     | 55      | 17.0 | 22.9 | 40.6           | 2 passed     |
| 21:57:14   | `9996223` | 2                                 | 0.88       | 57     | 53      | 16.9 | 22.1 | 24.8           | 2 passed     |
| 21:57:58   | `9996223` | 3                                 | 1.11       | 55     | 57      | 17.2 | 22.6 | 33.6           | 2 passed     |
| 21:58:37   | `9996223` | 4                                 | 1.02       | 56     | 55      | 17.0 | 22.8 | 29.1           | 2 passed     |
| 21:59:16   | `9996223` | 5                                 | 1.30       | 57     | 57      | 16.7 | 22.9 | 31.7           | 2 passed     |
| 22:00:02   | `f588c88` | 1 (first after the source switch) | 1.08       | **46** | **50**  | 21.5 | 32.0 | —              | **2 failed** |
| 22:00:44   | `f588c88` | 2                                 | 1.09       | 57     | 56      | 16.9 | 21.6 | 25.9           | 2 passed     |
| 22:01:23   | `f588c88` | 3                                 | 1.14       | 57     | 57      | 17.0 | 22.5 | 29.1           | 2 passed     |
| 22:02:01   | `9996223` | repeat 1                          | 1.07       | 54     | 59      | 16.8 | 22.7 | 25.0           | 2 passed     |
| 22:02:40   | `9996223` | repeat 2                          | 1.29       | 55     | 57      | 17.3 | 24.2 | 26.9           | 2 passed     |
| 22:03:19   | `9996223` | repeat 3                          | 1.20       | 56     | 55      | 16.8 | 22.5 | 29.7           | 2 passed     |

(The 50/s backlog figure in the failed `f588c88` run fails the assertion at 49.9…/s; values are rounded.)

**Earlier failed measurements, carried here unchanged** (runs E, F and the repeats, a long-running container after S31 had built and dropped a ~1 GB database):

| Measurement                                 | Full     | Backlog  | p50 (ms) |
| ------------------------------------------- | -------- | -------- | -------- |
| Run E, `c647b3a`                            | 49       | 46       | 19.9     |
| Standalone repeats ×3, `c647b3a`            | 49/49/45 | 48/52/50 | —        |
| A/B ×3 in that container, `f588c88` sources | 48/47/47 | 50/51/47 | —        |
| Run F, `9996223`                            | 49       | 50       | 19.7     |

**Conclusion:** the gate **passes** on the final executable commit `9996223` under controlled conditions: **9 of 9 invocations**, full 54–57/s and backlog 53–59/s, against the unchanged ≥ 50/s threshold.

What the measurements show:

- The same code measured below 50/s only in the degraded container, where per-Person-day p50 was about 20 ms against about 17 ms here.
- The one quiet-environment failure was a different commit with identical derivation code, on the first invocation after its sources were swapped in.
- This does not _prove_ an environmental cause. It is consistent with one: the derivation code is identical across all of these runs, and per-run cost tracked container state rather than commit.

**Bottleneck note (no optimization made):** throughput is roughly 1 / (per-Person-day p50 + overhead). A shift from 17 to 20 ms per Person-day, from CPU or I/O contention, is enough to cross 50/s. The headroom is about 8–14%.

**Recommendation:** treat PB15 as passing for merge-readiness review. Keep the low headroom as an observation, and re-measure the gate in the release environment.

### 1.0b Runs E and F: PB11 (`c647b3a`, then the test-only `9996223`, final)

PB11 (`c647b3a`) touches `slot-management.ts`, `coverage-substitute.ts`, `coverage.service.ts`, `workforce-impact.service.ts` and the derivation acceptance spec. `9996223` changes only that spec. There is no migration, contract, dependency, web or derivation change. Node 24.22.1, PostgreSQL 17, recreated `iok_hrms_test` for each run.

| #       | Check                                                | Run E (`c647b3a`)                                           | Run F (`9996223`, final)                  |
| ------- | ---------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------- |
| 01–04   | `pnpm verify` (format, lint, typecheck, unit, build) | Pass (api 593, web 137, contracts 164)                      | Pass (same counts)                        |
| 10      | Integration (fresh database)                         | **1,525 passed, 0 failed**                                  | **1,525 passed, 0 failed**                |
| 12, 12b | Browser E2E, twice                                   | 159 / 159, 159 / 159                                        | retained from run E (no source change)    |
| 13      | Scheduling performance smoke                         | 14 / 14                                                     | retained from run E                       |
| 16      | S31 full-volume gate                                 | 10 / 10 (G7 publish p95 1,455 ms; impact resolution 174 ms) | retained from run E                       |
| 14      | gitleaks                                             | no leaks                                                    | retained from run E                       |
| 21      | Derivation performance (≥ 50 Person-days/s)          | **FAIL**: full 49/s, backlog 46/s                           | **FAIL**: full 49/s (backlog 50/s passed) |

**Derivation performance (residual PB15):**

- The derivation code is identical to `f588c88`, where run D passed 2/2 (PB11 changes only scheduling files).
- Three standalone repeats on `c647b3a` measured full 45–49/s and backlog 48–52/s.
- An **A/B in the same container with the `f588c88` sources** measured full 47–48/s and backlog 47–51/s. That commit is now below the threshold too, so the drop is environmental (container load after S31 built and dropped a 1 GB database), not a regression.
- The threshold is **unchanged** and the stage is recorded as **failed**. It needs re-measurement on a quiet machine before merge.

**Concurrency:** the deterministic race suites (G1–G4, C1–C8, overlaps, publication and timetable concurrency) ran inside both integration runs and passed with zero deadlocks. PB11 adds no locks.

**PB11 mutation testing: 9 of 9 killed.**

- Coverage permission (N1), the impact duty permission (N2), the covered-duty permission (N3), the protected check (N4) and the REASSIGN_COVERAGE confirm (N8), each reading the working management only.
- The inconsistent state not failing closed (N5).
- The protected check admitting an unpublished promotion (N6).
- The never-published-draft exception removed, from the management rule (N7) and from the protected rule (N9).
- N3 and N8 first **survived**. A coverage and REASSIGN_COVERAGE test was added, and they are now killed.

**Not re-run in runs E and F** (unaffected):

- migration validate, deploy and drift: run C;
- kiosk, capture, jobs and presence performance: runs C/A;
- audits and the backup rehearsal: run A.

### 1.0a Run D: the PB8 and PB9 corrections (`f588c88`, final)

The change (`d9f5c67`, review fix `f588c88`) touches Phase 3 scheduling (`overlap-detection.ts`, new `slot-management.ts`, `publication.service.ts`, `overlap.service.ts`, `coverage-substitute.ts`, `workforce-impact.service.ts`), the derivation input loader (`derivation-inputs.ts`) and the derivation acceptance spec. It has no migration, contract, dependency or web change. Run D covered every stage it can affect. Node 24.22.1, PostgreSQL 17.

| #       | Check                                               | Result                      | Detail                                                                                                                                                                                                                                                     |
| ------- | --------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01–04   | `pnpm verify`: format, lint, typecheck, unit, build | Pass                        | unit: api 593, web 137, contracts 164                                                                                                                                                                                                                      |
| 10      | Integration, first run (reused `iok_hrms_test`)     | **3 failed / 1,520 passed** | `people.int-spec` (2) and `people-concurrency.int-spec` (1): duplicate-person matches against synthetic people left in the reused database by earlier local runs (409 instead of 201). Unrelated to the change; earlier runs always recreate the database. |
| 10      | Integration, re-run (recreated database)            | **Pass**                    | **1,523 passed, 0 failed** (122 files; three new PB8/PB9 tests)                                                                                                                                                                                            |
| —       | Affected suites (before the full run)               | Pass                        | overlaps (+ concurrency), publication (+ concurrency, token), impact, coverage, timetable slot management, derivation, triggers concurrency and migration: 189 / 189                                                                                       |
| 12, 12b | Browser E2E, twice                                  | Pass                        | 159 / 159, 159 / 159                                                                                                                                                                                                                                       |
| 14      | gitleaks                                            | Pass                        | 490 commits, no leaks                                                                                                                                                                                                                                      |
| 13      | Scheduling performance smoke                        | Pass                        | 14 / 14                                                                                                                                                                                                                                                    |
| 16      | S31 full-volume gate                                | Pass                        | 10 / 10                                                                                                                                                                                                                                                    |
| 21      | Derivation performance                              | Pass                        | 2 / 2                                                                                                                                                                                                                                                      |

**Not re-run in run D** (unaffected: no migration, dependency, kiosk, capture, presence-job or web change):

- 05–09 (migration validate, fresh deploy and repeat, drift, status): run C, `ab093e8`;
- the 4.5B-1 recompute migration upgrade spec ran inside integration (pass);
- kiosk (17), capture (18), jobs (19) and presence (20) performance: run C or run A;
- the audits and the backup rehearsal: run A on `f20a942`.

**PB8/PB9 mutation testing (13 mutants, all killed by the PB8/PB9 tests):** the classifier reading WORKING in every state; POST_PUBLICATION ignoring the published slots; PUBLISHED reading the working management; an unknown management permitting authorization; the preview, and separately the publication, omitting the slots; the SLOT attribution ignoring its baseline (re-run after `f588c88`); the governing check ignoring the published, and separately the working, ORGANIZATION; `requirePublished` not failing closed; the overlap approval reading the working management; the derivation's PB9 fail-closed removed; the derivation treating a missing or CANCELLED revision as known. Each test marked (W) fails if the check reads the working management.

**Reviews:** the independent review of `d9f5c67` and the re-review of `f588c88` found no Critical or High findings (SECURITY-REVIEW §7). The re-review's remaining Low point is recorded as PB8-8 there.

### 1.0 Run C: the M3 correction (`ab093e8`, final)

The M3 change (`9904d56`, test `ab093e8`) touches `derivation-inputs.ts` (the derivation's slot-management source and its watermark) and the derivation acceptance spec. Run C covered every stage it can affect.

| #       | Check                                                     | Result                      | Detail                                                                                                                                                                                                                                                       |
| ------- | --------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 01–03   | format, lint, typecheck                                   | Pass                        |                                                                                                                                                                                                                                                              |
| 04      | Unit                                                      | Pass                        | api 593, web 137, contracts 164                                                                                                                                                                                                                              |
| 05–09   | validate, fresh databases, deploy + repeat, drift, status | Pass                        | no migration change                                                                                                                                                                                                                                          |
| 10      | Integration, first run                                    | **1 failed / 1,519 passed** | `move-future-duties` case 2: the audit detail's random successor UUID was masked by the free-text phone-number redaction (`…-552151280693` → `[REDACTED]`). This is the carried-forward **audit UUID redaction** residual; it is random and unrelated to M3. |
| 10      | Integration, re-run (fresh database, same commit)         | **Pass**                    | **1,520 passed, 0 failed, 0 skipped** (122 files)                                                                                                                                                                                                            |
| 11      | Build                                                     | Pass                        |                                                                                                                                                                                                                                                              |
| 12, 12b | Browser E2E, twice                                        | Pass                        | 159 / 159, 159 / 159                                                                                                                                                                                                                                         |
| 14      | gitleaks                                                  | Pass                        | 486 commits, no leaks                                                                                                                                                                                                                                        |
| 19      | Jobs performance (4.3B)                                   | Pass                        | physical recompute 65/s; capture while jobs run p95 25 ms                                                                                                                                                                                                    |
| 20      | Presence performance (4.4)                                | Pass                        | consumer 53/s; lock hold p95 12.8 ms                                                                                                                                                                                                                         |
| 21      | Derivation performance                                    | Pass                        | full derivation 54/s; backlog 55/s; capture while deriving p95 24.9 ms                                                                                                                                                                                       |

**Not re-run in run C** (unaffected: no Phase 3, dependency or migration change):

- the scheduling perf smoke, S31, kiosk and capture performance: run A on `f20a942`;
- the audits and the backup rehearsal: run A on `f20a942`.

**M3 mutation testing:** M3a (the derivation reads the working slot management) and M3b (the watermark hashes the working management and version) were both **killed** by the M3 integration tests. Before that, each substitution was also observed failing directly.

### 1.1 Run B (`b1d6cd5`, final before M3)

| #   | Check                           | Result | Detail                                            |
| --- | ------------------------------- | ------ | ------------------------------------------------- |
| 01  | `pnpm format:check`             | Pass   |                                                   |
| 02  | `pnpm lint`                     | Pass   |                                                   |
| 03  | `pnpm typecheck`                | Pass   |                                                   |
| 04  | `pnpm test` (unit)              | Pass   | api 593, web 137, contracts 164                   |
| 05  | `prisma validate`               | Pass   |                                                   |
| 06  | Fresh test and E2E databases    | Pass   |                                                   |
| 07  | `prisma migrate deploy` (fresh) | Pass   |                                                   |
| 07c | Migration repeatability         | Pass   | "No pending migrations"                           |
| 08  | `pnpm db:drift`                 | Pass   | no difference                                     |
| 09  | `prisma migrate status`         | Pass   |                                                   |
| 10  | `pnpm test:integration`         | Pass   | **1,518 passed, 0 failed, 0 skipped** (122 files) |
| 11  | `pnpm build`                    | Pass   |                                                   |
| 14  | Secret scan (gitleaks)          | Pass   | 483 commits, no leaks                             |

### 1.2 Earlier failed, interrupted and repeated runs (all recorded)

- **Performance, first measurement:**
  - **What happened:** `scheduling-performance`, `attendance-presence-performance` and `attendance-derivation-performance` were run directly after Docker and PostgreSQL were restarted. Five assertions failed:
    - preview p95 3,864 ms;
    - the coverage publication's intermittent `409` (documented since Batch 3.5);
    - the self-service step that depends on that publication;
    - presence lock hold p95 15.6 ms;
    - consumer 47/s.
  - **Rerun:** the same specs immediately afterwards passed 19 / 19 (lock hold p95 11 ms, consumer 52/s).
  - **Comparison:** program-month preview p50 760–772 ms, against 650–673 ms in Phase 3 runs. The ≈ 100 ms is the attendance warning query. The p95 outlier matches the intermittent outlier recorded in BATCH-3.8-LOCAL-VERIFICATION. Runs A and B passed every threshold; no threshold was changed.
- **Early regression run of the whole integration suite (before the review fixes):** 1,513 passed, 3 failed, all Phase 2 people tests with `409` duplicates. That run reused the shared test database, which had not been recreated; the same cause is recorded in 4.5A. Run A (fresh database) passed every test.
- **The first 4.5B-1 mutation pass:** 20 of 23 killed (§4); B16 was then run against the presence suites and killed.
- **4.5A and 4.4 tests updated for the approved behaviour changes:** BATCH-4.5B1-NOTES §8.

## 2. Performance (run A; thresholds unchanged)

| Measurement                                                                         | Result                | Target             |
| ----------------------------------------------------------------------------------- | --------------------- | ------------------ |
| Full derivation, 200 Person-days                                                    | 3,497 ms (57/s)       | ≥ 50/s             |
| Backlog recovery after an expired lease                                             | 3,463 ms (58/s)       | ≥ 50/s             |
| Per-Person-day derivation (Person lock held)                                        | p50 16.8, p95 20.3 ms | measured           |
| Kiosk `CLOCK_IN` while the consumer derives                                         | p50 18.2, p95 25.6 ms | ≤ 150 / 400 ms     |
| 4.4 consumer with presence reconciliation, 230 Person-days                          | 4,306 ms (53/s)       | ≥ 50/s             |
| PRESENCE_CONFIRM p95; its Person-lock hold p95                                      | 25.1 ms; 13.0 ms      | ≤ 400; ≤ 15 ms     |
| **Publication of 400 re-timed duties (generalized hook)**; a confirmation racing it | 268 ms; 299 ms        | publish ≤ 5 s      |
| 4.3A capture `CLOCK_IN` p95; capture Person-lock hold p95                           | 26.3 ms; 9.1 ms       | ≤ 400; ≤ 15 ms     |
| 4.3B physical recompute, 400 Person-days                                            | 63/s                  | ≥ 50/s             |
| **Program-month publication preview (3,000 changes, attendance warning included)**  | p50 772, p95 843 ms   | ≤ 2,500 ms         |
| **Publish a program month (3,000 changes, one transaction, hook included)**         | 2,939 ms              | ≤ 5 s              |
| Publish a program month with 1,200 coverage items                                   | 2,150 ms              | ≤ 5 s              |
| S31 full-volume gate                                                                | 10 / 10               | Phase 3 thresholds |

**Hook and warning overhead:** about +100 ms on the program-month preview (p50 772 ms versus 650–673 ms in Phase 3), and publication within budget. Consumer throughput holds the 4.5A level; the N1 fence adds one shared advisory lock per window.

## 3. Deterministic races and acceptance

**Races** (`attendance-triggers-concurrency.int-spec.ts`, 12 tests). A raw connection holds the contested lock; the competing requests are observed waiting in `pg_stat_activity`; both orders run where the outcome depends on order.

| Race                                                                                                  | Outcome                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| G1: ATTRIBUTE successor holder confirming during the end                                              | **Deadlock reproduced before the fix** (PostgreSQL `deadlock detected`); after it, both succeed                     |
| G2: REASSIGN_COVERAGE target confirming a duty the end cancels                                        | **Deadlock reproduced before the fix**; after it, the end succeeds and no deadlock occurs                           |
| G3: REASSIGN_COVERAGE target clocking in during the end, both orders                                  | serialized; both succeed                                                                                            |
| G4: Move versus the holder's confirmation, both orders                                                | serialized on the Person; never a deadlock                                                                          |
| C1: re-timing publication versus a clock-in, both orders                                              | capture first → `409 WARNINGS_UNACKNOWLEDGED` (W2), then a reviewed republication; publication first → both succeed |
| C2: assignment end versus clock-in, both orders                                                       | serialized; the day is requested, or the clock-in is refused                                                        |
| C3: overlap authorization versus the derivation, both orders                                          | serialized; application-clock instant after the Person lock                                                         |
| C4: policy change committed between the consumer's input read and acknowledgement (presence-only day) | never hidden: a new `POLICY_CHANGED` request                                                                        |
| C5: the hook's NOWAIT backstop on a busy, un-pre-locked Person                                        | `409 CONFLICT`, nothing written; the retry succeeds                                                                 |
| C6 (PB1): the policy producer versus a FOR UPDATE writer upserting a request                          | no cycle (KEY SHARE taken first, ascending)                                                                         |
| C7 (Q1): substitute of unchanged published coverage busy during a re-timing publication               | the publication waits (superset lock) and succeeds                                                                  |
| C8 (N1): consumer during a policy change                                                              | the consumer waits for the fence                                                                                    |

**Other test evidence:**

- **Updated 4.4 races:** R3–R5 (BATCH-4.5B1-NOTES §8). The 4.5A races pass, with the revocation race updated for Q5.
- **Acceptance:** the 4.5B-1 block of `attendance-derivation.int-spec.ts` (11 tests) and `attendance-triggers-migration.int-spec.ts`, which upgrades a populated 4.5A database. TEST-AND-ACCEPTANCE-PLAN §1.7 has the AT status.
- **Unit:** `schedule-evidence.spec.ts` (8 tests).

## 4. Mutation testing

Each mutant was applied to the source and run against the unit spec, then (if those passed) the listed integration specs, then reverted. The tree was clean after every mutant.

| Id  | Mutant                                               | Result                      |
| --- | ---------------------------------------------------- | --------------------------- |
| B01 | Hook drops the old spans                             | Killed (I)                  |
| B02 | Spans ignore substitutes                             | Killed (I)                  |
| B03 | Fingerprint includes the label                       | Killed (I)                  |
| B04 | Warning ignores evidence                             | Killed (I)                  |
| B05 | W2 classification removed                            | Killed (I)                  |
| B06 | Base MAC authorizes a publication                    | Killed (I)                  |
| B07 | No resolution pre-lock (late locks)                  | Killed (I)                  |
| B08 | Superset drops substitutes                           | Killed (I)                  |
| B09 | Approval at transaction start (Q5 reverted)          | Killed (I)                  |
| B10 | Revocation enqueues nothing                          | Killed (I)                  |
| B11 | Assignment end change ignored                        | Killed (U)                  |
| B12 | Assignment creation requests nothing                 | Killed (I)                  |
| B13 | Policy producer without the KEY SHARE pre-lock (PB1) | Killed (I, deadlock)        |
| B14 | Policy producer without the target filter            | Killed (I)                  |
| B15 | Policy dates narrowed                                | Killed (I)                  |
| B16 | Upsert without de-duplication                        | Killed (I, presence suites) |
| B17 | Impact count always zero                             | Killed (I)                  |
| B18 | No overnight look-back                               | Killed (I)                  |
| B19 | Presence requests dropped                            | **Equivalent**              |
| B20 | NOWAIT becomes a wait                                | Killed (I)                  |
| B21 | Nothing material                                     | Killed (U)                  |
| B22 | Policy producer ignores pending requests             | **Equivalent**              |
| B23 | Consumer without the policy fence (N1)               | Killed (I)                  |

**Result: 21 of 23 killed, 2 equivalent; plus M3a and M3b killed (§1.0) — 23 of 25 killed overall.**

- **B19:** under the 4.5A materialization, every confirmed Person-day already has an assignment-day row, which the evidence-or-projection selection requests. The 4.4 presence path is kept as required (4.4-Q1).
- **B22:** made redundant by the N1 fence (B23 killed). It stays as defence in depth with its pending-date index.

## 5. Not run, or not claimed

- GitHub Actions (restricted).
- Production-like hardware (R-4.5A-7, 4.9).
- The 4.5B-2 read endpoints and approval invalidation (4.6).
