# Phase 4, Batch 4.3B — Local Verification

**Final executable commit:** `e49e93c31259dd730b9053c85d13e53c1b18f8c8` (later commits change documentation only).
**Baseline:** `main` `37f57242d867c51b0d3adb2ba46dc491bf04ab06` (tree `dd227bdb53c0e3aaea3398a854665ca600b3afab`).
**Environment:** local container; PostgreSQL 17 (Docker), Node 24, pnpm; synthetic data only. Every run recreates `iok_hrms_test` and the E2E database; integration, migration, race and performance specs that need isolation create and drop their own scratch databases. GitHub Actions were not triggered (Owner restriction; commits carry `[skip ci]`).

## 1. Final full verification (run B, `e49e93c`, clean tree)

| #   | Check                                   | Result | Detail                                                                                                                                                           |
| --- | --------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | `pnpm format:check`                     | Pass   |                                                                                                                                                                  |
| 02  | `pnpm lint`                             | Pass   |                                                                                                                                                                  |
| 03  | `pnpm typecheck`                        | Pass   |                                                                                                                                                                  |
| 04  | `pnpm test` (unit)                      | Pass   | api 562, web 137, contracts 164                                                                                                                                  |
| 05  | `prisma validate`                       | Pass   |                                                                                                                                                                  |
| 06  | Fresh test database                     | Pass   |                                                                                                                                                                  |
| 07  | `prisma migrate deploy`                 | Pass   | includes `20261130120000_attendance_physical_jobs`                                                                                                               |
| 08  | `pnpm db:drift`                         | Pass   | no difference                                                                                                                                                    |
| 09  | `prisma migrate status`                 | Pass   | up to date                                                                                                                                                       |
| 10  | `pnpm test:integration`                 | Pass   | **1,430 passed, 0 failed, 1 skipped** of 1,431 (115 files). The skip is the time-of-day RM3-C test (run started about 21:20 Toronto), verified separately (§1.1) |
| 10b | `pnpm test:perf:smoke`                  | Pass   | 14 / 14                                                                                                                                                          |
| 11  | `pnpm build`                            | Pass   |                                                                                                                                                                  |
| 12  | Browser (Playwright) E2E, first pass    | Pass   | 159 / 159                                                                                                                                                        |
| 12b | Browser E2E, second pass                | Pass   | 159 / 159                                                                                                                                                        |
| 13  | `pnpm audit --prod --audit-level high`  | Pass   | no known vulnerabilities                                                                                                                                         |
| 13b | `pnpm audit --audit-level high` (full)  | Pass   | no known vulnerabilities                                                                                                                                         |
| 14  | Secret scan (gitleaks, full history)    | Pass   | 440 commits, no leaks                                                                                                                                            |
| 15  | Backup and restore rehearsal            | Pass   | restored database up to date                                                                                                                                     |
| 16  | S31 full-volume gate (`test:perf:s31`)  | Pass   | 10 / 10                                                                                                                                                          |
| 17  | Kiosk performance (4.2)                 | Pass   | 2 / 2; identify within target                                                                                                                                    |
| 18  | Capture performance (4.3A)              | Pass   | 3 / 3; see §2                                                                                                                                                    |
| 19  | Attendance jobs performance (4.3B, new) | Pass   | 2 / 2; see §2                                                                                                                                                    |

Included in check 10: the 4.3B specs `attendance-administration` (25), `attendance-administration-concurrency` (12 race categories), and `attendance-physical-jobs-migration` (1: upgrade of a database populated at the last 4.3A migration — existing recompute requests become generation 1 / processed 0 and are drained by the consumer); the 4.3A capture specs unchanged and passing; route protection with both new routes.

### 1.1 The skipped test, verified separately

RM3-C ("a later JOINT holder duty in a started slot is cancelled only as the organization exception", `schedules-slot-protection-corrections.int-spec.ts`) deliberately skips when its three-hour slot, started ten minutes ago, would cross local midnight in Toronto. Separate run on the same code after Toronto midnight: **passed** (§1.2).

### 1.2 RM3-C separate run

Run at 05:12 UTC (00:12 Toronto) on 2026-11-23 at `dc347ed` (no application or test changes since `e49e93c`): `schedules-slot-protection-corrections.int-spec.ts` **9 / 9 passed, 0 skipped**, including RM3-C (178 ms). With run B, every one of the 1,431 integration tests has passed on the final code.

An earlier attempt to wait for midnight in the background was stopped by the session's background time limit before it ran; it produced no result and was simply restarted.

## 2. Performance (final run)

Thresholds unchanged (TEST-AND-ACCEPTANCE-PLAN §3).

| Measurement                                      | Result                              | Target                 |
| ------------------------------------------------ | ----------------------------------- | ---------------------- |
| `POST /attendance/events` CLOCK_IN (n = 400)     | p50 12.0 ms, p95 17.1 ms, max 25 ms | ≤ 150 / 400 ms         |
| Physical recompute, 400 Person-days              | 942 ms (425 Person-days/s)          | ≥ 50 Person-days/s     |
| Detection run, 400 overdue sessions              | 1,683 ms (4.2 ms/session)           | ≤ 5 s per run          |
| Detection run, nothing to do                     | 1 ms                                | —                      |
| `POST /kiosk/actions` CLOCK_IN while jobs run    | p50 13.2 ms, p95 21.7 ms            | ≤ 150 / 400 ms         |
| Cleanup run, 5,000 expired nonces                | 10 ms                               | bounded                |
| Capture CLOCK_IN / BREAK_START / BREAK_END / OUT | p95 18.9 / 24.0 / 18.9 / 18.2 ms    | ≤ 150 / 400 ms         |
| Capture burst: whole round of 10 (wall clock)    | p95 120.9 ms                        | all ≤ 1.5 s, none fail |
| Person-lock hold (capture CLOCK_IN)              | p50 6.7 ms, p95 10.0 ms             | ≤ 15 ms p95            |

Production hardware is not represented (R-4.3A-4).

## 3. Mutation testing (final code)

30 mutants, each applied to the source, run against the named specs, and restored. **29 killed, 1 equivalent, 0 surviving.** "Behavioural" means a test assertion on API results, rows or flags failed; "guard" means a database guard refused the mutated write (the API returned 500 instead of the expected refusal).

| Id  | Mutation                                                          | Result     | Kill                                                                            |
| --- | ----------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------- |
| B01 | Detection writes a CLOCK_OUT instead of the marker                | Killed     | behavioural                                                                     |
| B02 | Detection re-processes a non-OPEN session                         | Killed     | behavioural (race spec)                                                         |
| B03 | Detection skips the horizon re-check                              | Killed     | behavioural                                                                     |
| B04 | Detection without the Person lock                                 | Killed     | behavioural (race: `NOT_CLOCKED_IN` vs `SESSION_MAX_EXCEEDED`)                  |
| B05 | Detection without SYSTEM audit                                    | Killed     | behavioural                                                                     |
| B06 | Manual entry bypasses scope checks                                | Killed     | behavioural (201 instead of 403)                                                |
| B07 | Manual entry accepts a future instant                             | Killed     | guard (500 instead of 400)                                                      |
| B08 | Manual entry inserts before later evidence                        | Killed     | behavioural (201 instead of 409)                                                |
| B09 | Self-entry allowed                                                | Killed     | behavioural                                                                     |
| B10 | Age protection skipped                                            | Killed     | behavioural                                                                     |
| B11 | Manual CLOCK_IN without MANUAL TIMED eligibility                  | Killed     | behavioural                                                                     |
| B12 | Consumer acknowledges without computing                           | Killed     | behavioural (no day row)                                                        |
| B13 | Producer loses a new generation (`DO NOTHING`)                    | Killed     | behavioural                                                                     |
| B14 | Second worker re-processes an acknowledged generation             | Killed     | behavioural (race)                                                              |
| B15 | Failure not recorded (no retry/backoff)                           | Killed     | behavioural                                                                     |
| B16 | Physical-only day marked fully derived (`processed_at`)           | Killed     | behavioural                                                                     |
| B17 | Expired key reuse after cleanup allowed                           | Killed     | behavioural (`ALREADY_CLOCKED_IN` instead of `CONFLICT`)                        |
| B18 | Cleanup deletes unexpired tokens                                  | Killed     | behavioural (race spec)                                                         |
| B19 | Cleanup deletes retained security events                          | Killed     | behavioural                                                                     |
| B20 | Cleanup deletes request keys within their replay period           | Killed     | behavioural                                                                     |
| B21 | Leadership without the lock                                       | Killed     | behavioural                                                                     |
| B22 | OPEN/UNRESOLVED sessions counted as physical time                 | Equivalent | non-closed sessions have no end, so their duration is NULL and `sum` ignores it |
| B23 | Detection marker written out of evidence order                    | Killed     | behavioural (clock-skew test, added after the first mutation run)               |
| B24 | Manual clock-out past the horizon                                 | Killed     | guard (500 instead of 409)                                                      |
| B25 | A date with no assignment accepted below ORGANIZATION (review M1) | Killed     | behavioural                                                                     |
| B26 | Another program's open session revealed (review L1)               | Killed     | behavioural (409 instead of 403)                                                |
| B27 | Manual entry under default transaction limits (review M3)         | Killed     | behavioural (500 under a 6.5 s held lock)                                       |
| B28 | Detection head-of-line blocking (review L4)                       | Killed     | behavioural                                                                     |
| B29 | Leader lock session without bounded waits (review M2)             | Killed     | behavioural                                                                     |
| B30 | Generation jumps accepted by the guard (review L3)                | Killed     | behavioural                                                                     |

First mutation run (before the review): B23 survived; a clock-skew test was added and B23 was then killed. B01–B24 were re-run on the final code with the same results; B25–B30 were added for the review fixes.

## 4. Earlier runs, failures and corrective actions (recorded as they happened)

| Run | Commit    | Outcome                                                                                                                                                                                                           | Action                                                                                                                                                                            |
| --- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | `515fe3a` | 18/19 checks pass. Integration: 1 failed of 1,431 — `phase2-acceptance` A18 inventory listed the two new authorized tables (`attendance_days`, `attendance_job_runs`) as unexpected. RM3-C skipped (time of day). | Inventory updated with the authorized tables and a comment (no assertion weakened: the column and other table checks are unchanged); file re-run 12/12; full run repeated (run B) |
| B   | `e49e93c` | **19/19 pass** (this record, §1)                                                                                                                                                                                  | —                                                                                                                                                                                 |

Targeted runs during the review round: `attendance-administration` 25/25, `attendance-administration-concurrency` 12/12, the 4.3A capture specs and route protection (92/92 together); each review regression test was shown to fail without its fix.
