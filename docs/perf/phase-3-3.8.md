# Phase 3, Batch 3.8 — S31 Full-Volume Acceptance Performance

Local acceptance measurement, not a benchmark:

- **Test:** `apps/api/test/s31-acceptance.perf-spec.ts`, run with `pnpm --filter @iok/api test:perf:s31` (its own vitest config; not part of `test:integration`).
- **Environment:** a disposable PostgreSQL **17.11** container (`shared_buffers` 128 MB, `max_wal_size` 1 GB, 4 vCPU), with the API in-process over HTTP. Synthetic data only.
- **Database:** each run creates and drops its own scratch database next to the guarded `*_test` database. No production connection or credential was used.

## Dataset (S31, TEST-AND-ACCEPTANCE-PLAN §5), as measured

| Item                                     | Target          | Seeded                                                                                                                                          |
| ---------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Persons                                  | 400             | 400 (plus 96 supply substitutes in coverage)                                                                                                    |
| Assignments / programs                   | 800 / 20        | 800 / 20 (plus 96 `SUPPLY_POOL`)                                                                                                                |
| Templates                                | 1,500           | 1,500                                                                                                                                           |
| Duties in the 26-week horizon            | ≈ 150,000       | 145,600                                                                                                                                         |
| Historical duties                        | ≈ 850,000       | 849,600                                                                                                                                         |
| Coverage requests / coverage assignments | 10,000 / 12,000 | 10,000 / 12,000 (one program-month dense: 600 requests)                                                                                         |
| Overlap authorizations                   | 2,000           | 2,000 (400 active standing, 1,600 revoked temporary)                                                                                            |
| Published through the G7 workflow        | —               | 4 weeks of all 20 programs (22,400 duties, 22,400 notifications)                                                                                |
| Final database                           | —               | 995,859 duties, 1,019,741 revisions, 25,046 publication items, 26,440 notifications; **1.04 GB** (`shift_occurrences` 674 MB, revisions 262 MB) |

- **Seed time:** 104–106 s for the base, plus 9.5 s for coverage.
- **Invariant view:** empty after the seed, after every stage, and at the end.

## Runs, with failures preserved

| Run | Result       | Cause                                                                                                                                                                                                                                                                                                           |
| --- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| r1  | 0 tests ran  | Harness error: `RATE_LIMIT_MAX` was set above the configuration maximum. Fixed in the test.                                                                                                                                                                                                                     |
| r2  | 6 of 10      | Harness error: the publication window started today, so today's 09:00 duties had already started. The API correctly required `STARTED_DUTY_CHANGE`. Dependent tests cascaded. Windows now start tomorrow.                                                                                                       |
| r3  | 7 of 10      | Harness error 1: the seeded substitutes hold a different position, and the API correctly required `POSITION_DIFFERENT` (the known fixture position mismatch); the harness now acknowledges exactly the listed warnings, as a publisher does. Harness error 2: a duplicate key in the notification-history seed. |
| r4  | **10 of 10** | Disturbed: another integration test file ran against the same server during part of the run. Kept for comparison only.                                                                                                                                                                                          |
| r5  | **10 of 10** | **Clean, the reported run.** Nothing else used the server. Also runs the weekly invariant command at full volume.                                                                                                                                                                                               |
| r6  | 10 of 10     | Plan-capture run with `auto_explain` (statements ≥ 1 s, ANALYZE on), so its timings are inflated. Used only for query plans. `auto_explain` was reset afterwards.                                                                                                                                               |

No product failure occurred in any run.

## Results (r5; every sample was recorded; p95 of 20 samples is the maximum sample)

| Operation                                                                                    | Rows | Runs | r5 p50 / p95 / max (ms) | r4 p50 / p95 / max (ms) | ARCHITECTURE §16 target                       |
| -------------------------------------------------------------------------------------------- | ---- | ---- | ----------------------- | ----------------------- | --------------------------------------------- |
| G7 preview, program 4 weeks (≈ 1,120 pending), 20 programs                                   | —    | 20   | 356 / 393 / 393         | 435 / 502 / 502         | —                                             |
| G7 publish (token re-check under locks), program 4 weeks, 20 programs                        | —    | 20   | 1071 / 1199 / 1199      | 1289 / 1453 / 1453      | ≤ 5 s per publication (program month ≈ 3,000) |
| program week calendar (published + working, one page of 500)                                 | 280  | 20   | 18 / 41 / 41            | 18 / 59 / 59            | ≤ 250 / 600 ms                                |
| Person 4-week schedule (management read)                                                     | 56   | 20   | 7 / 10 / 10             | 7 / 11 / 11             | ≤ 100 / 250 ms                                |
| organization-wide week, first page of 500                                                    | 500  | 20   | 28 / 33 / 33            | 28 / 35 / 35            | —                                             |
| organization-wide week, all pages (cursor walk)                                              | 5600 | 5    | 308 / 325 / 325         | 324 / 350 / 350         | —                                             |
| overlaps, one Person, 93 days (WORKING)                                                      | 93   | 20   | 13 / 19 / 19            | 14 / 24 / 24            | —                                             |
| overlaps, organization week, page of 500 (PUBLISHED)                                         | 500  | 20   | 2025 / 2109 / 2109      | 2056 / 2188 / 2188      | —                                             |
| overlap authorizations of one Person (5 rows)                                                | 5    | 20   | 5 / 9 / 9               | 7 / 12 / 12             | —                                             |
| coverage board, dense program, 2 weeks (280 requests)                                        | 200  | 20   | 26 / 38 / 38            | 27 / 86 / 86            | ≤ 300 / 700 ms                                |
| coverage board, dense program-month, page of 200 (600 requests)                              | 200  | 20   | 26 / 37 / 37            | 26 / 34 / 34            | —                                             |
| coverage board, ordinary program, 2 weeks                                                    | 42   | 20   | 15 / 26 / 26            | 16 / 21 / 21            | ≤ 300 / 700 ms                                |
| coverage candidates, dense program request (page of 100)                                     | 59   | 20   | 104 / 125 / 125         | 118 / 155 / 155         | —                                             |
| G7 preview with coverage, ordinary program 4 weeks                                           | 196  | 1    | 85 / 85 / 85            | 110 / 110 / 110         | —                                             |
| G7 publish with coverage, ordinary program 4 weeks                                           | 196  | 1    | 284 / 284 / 284         | 393 / 393 / 393         | ≤ 5 s                                         |
| G7 preview, dense program-month with 600 requests                                            | 2400 | 1    | 528 / 528 / 528         | 511 / 511 / 511         | —                                             |
| G7 publish, dense program-month with 600 requests                                            | 2400 | 1    | 2281 / 2281 / 2281      | 2187 / 2187 / 2187      | ≤ 5 s                                         |
| workforce impact preview, assignment END (≈ 180 future duties, published coverage)           | —    | 20   | 22 / 30 / 30            | 27 / 55 / 55            | —                                             |
| workforce impact resolution (END, attribute covered parts, cancel the rest; one transaction) | —    | 1    | 183 / 183 / 183         | 209 / 209 / 209         | ≤ 5 s                                         |
| timetable save, 558 cells (93 days × 6)                                                      | —    | 1    | 1056 / 1056 / 1056      | 924 / 924 / 924         | —                                             |
| timetable resubmit, 558 cells (no writes)                                                    | —    | 1    | 67 / 67 / 67            | 65 / 65 / 65            | —                                             |
| timetable reassign 93 Dhuhr holders                                                          | —    | 1    | 245 / 245 / 245         | 263 / 263 / 263         | —                                             |
| timetable read, 93-day grid                                                                  | 558  | 20   | 21 / 32 / 32            | 22 / 45 / 45            | —                                             |
| /me/schedule, 4 weeks (two programs, published)                                              | 27   | 20   | 14 / 22 / 22            | 14 / 29 / 29            | ≤ 100 / 250 ms                                |
| /me/notifications, first page of 50 (history 2090)                                           | 50   | 20   | 12 / 15 / 15            | 11 / 19 / 19            | —                                             |
| /me/notifications, 4th page of 50 (cursor)                                                   | 50   | 20   | 50 / 72 / 72            | 48 / 67 / 67            | —                                             |
| /me/notifications/read-all (2090 notices)                                                    | —    | 1    | 12 / 12 / 12            | 12 / 12 / 12            | —                                             |
| expected segments, one Person, one day (internal service)                                    | 1    | 20   | 5 / 7 / 7               | 5 / 7 / 7               | ≤ 30 / 80 ms                                  |
| expected segments endpoint, substitute, 31 days                                              | 21   | 20   | 14 / 24 / 24            | 14 / 16 / 16            | —                                             |
| expected segments endpoint, holder, 28 days                                                  | 54   | 20   | 15 / 20 / 20            | 13 / 21 / 21            | —                                             |
| iok-cli schedule-invariants-check (full S31 database)                                        | —    | 1    | 9936 / 9936 / 9936      | —                       | —                                             |

**Resources (r5):**

- PostgreSQL container: peak CPU 301 % (of 4 vCPU), peak memory 1.14 GiB.
- Host pressure (PSI avg10): IO "some" up to 5.1 %, CPU "some" up to 2.6 %.

Every §16 target is met. Publishing a program month (about 3,000 changes) and the integration smoke figures continue to be measured by `scheduling-performance.int-spec.ts` in every 15-check run (see the verification report).

## Finding F-P1 — organization-wide published overlaps page (no §16 target)

`GET /schedules/overlaps?view=PUBLISHED`, one organization week, page of 500, took **2.0–2.2 s** in r3–r5. In r6 it took 3.5–3.6 s, inflated by `auto_explain`; in r2 the page returned 0 rows because nothing had been published. In this dataset every Person has an authorized cross-program overlap every day (2,800 published overlaps a week).

Plan (r6, `auto_explain`):

- The materialized CTE `d` holds 5,600 published duties but is **estimated at 1 row**.
- PostgreSQL therefore self-joins it with a **nested loop**: 5,600 × 5,600, `Rows Removed by Join Filter: 31,357,200`, with 2,800 pairs kept, instead of hashing on `person_id`. Each authorization lookup itself is a cheap index probe (0.003 ms).
- Person-scoped overlap reads take 13–24 ms and are unaffected.

**Recommended fix (not made in 3.8; it is a product change outside the approved corrections):**

- Join the duties by Person with a hash-joinable shape. Examples: aggregate `d` per Person and pair within each group; or drop `MATERIALIZED` and use a LATERAL probe on the existing GiST Person index.
- Then re-measure with this test.
- Severity: performance only (correct results, management view, worst-case density). Recorded as an open, non-blocking item.

## Investigation — intermittent program-month preview p95 failures (brief §7)

**History:** 3.4A 3,368 ms; Batch 3.6 run 1 3,569 ms; G7-1 4,413 ms; Batch 3.7 run 1 3,534 ms. In each case a single 15-check run failed against the 2.5 s limit, and the next run passed.

**Evidence gathered in 3.8:**

1. **Measurement method.** The smoke takes 20 samples, and its "p95" is `samples[min(19, floor(20 × 0.95))]`, which is the **maximum**. One slow sample fails the test.
2. **Resource pressure at the failure moment.** The PSI sampler ran during every recent 15-check run. Aligning it with the vitest JSON timings of the preview test:

   | Run      | Preview test | IO pressure "some" (avg10) during the measurement window  |
   | -------- | ------------ | --------------------------------------------------------- |
   | 3.6 G7-1 | **failed**   | rises from 0.6 % to **21.5 %** at the start of the window |
   | 3.7 r1   | **failed**   | rises from 0.2 % to **18.6 %** at the start of the window |
   | 3.6 G7-2 | passed       | ≤ 0.9 %                                                   |
   | 3.7 r2   | passed       | ≤ 0.4 %                                                   |

   CPU pressure stayed below 0.5 % in all four. The failures coincide with an IO stall, not with CPU contention or a plan change.

3. **Test sequencing and checkpoints.** `scheduling-performance.int-spec.ts` runs **first** in the integration suite, so its 1 M-row seed (about 1 GB) is written just before its measurements.
   - Batch 3.8 run 2 sampled `pg_stat_checkpointer` every 2 s. The last **completed** checkpoint ended about 17–21 s before the preview window.
   - A requested, spread checkpoint (#7) began about 20 s before the window. It completed only when the performance file ended, about 80 s after the window, so it was **running throughout the stall**. It wrote few buffers in that period (`buffers_written` +7).
   - **The checkpoint hypothesis is therefore not excluded, and not confirmed.** Kernel writeback of the seed's dirty page cache is another candidate. The samplers cannot attribute the IO to a process.
4. **Controlled reproductions (bounded; threshold unchanged):**
   - **Isolated runs** (`PERF_SAMPLES=1`, 3.7): preview p95 766, 810 and 754 ms. In the two controlled 3.8 runs below, the first sample was the slowest (1,012 and 709 ms).
   - **IO burst from another database** (0.6 GB bulk write and a forced CHECKPOINT during the preview): peak IO pressure only 3.3 %; preview samples 642–1,012 ms. Not reproduced.
   - **Forced CHECKPOINT at the start of the preview window, with nothing dirty:** the checkpoint took 0.5 s; preview samples 626–709 ms. Not reproduced.
   - **Query plans:** the preview's statements stayed below the 1 s `auto_explain` threshold throughout r6.

**Conclusion:**

- This is environment sensitivity in the shared test container: host IO stalls (a spread checkpoint was in progress in the one run sampled for checkpoints; kernel writeback is the other candidate), amplified by the max-sample method. It occurred in 3 of the last 6 completed 15-check runs (3.6 G7-1, 3.7 r1, 3.8 run 2), each time together with an IO spike. The passing 3.8 run 3 showed IO pressure of at most 0.66 % in the window (preview p95 727 ms).
- It is **not a product performance regression**: the same query runs at 0.6–0.8 s in every undisturbed run, and at S31 full volume in r5 a program's 4-week preview is 356/393 ms.
- The stall could not be reproduced on demand, so the cause is the best-supported explanation, not a proven one.

**No threshold was changed.** Options for the Owner (decision D-6):

- (a) move `scheduling-performance.int-spec.ts` out of check 10 into the dedicated perf configuration;
- (b) issue a CHECKPOINT and wait for writeback after its seed (needs the `pg_checkpoint` role; unproven benefit, since the IO source is not attributed);
- (c) compute p95 by nearest rank (sample 19 of 20, not the maximum). This changes the assertion's meaning, so it needs explicit approval.

## Reproduce

```bash
pnpm --filter @iok/api test:perf:s31
```

Set `S31_PERF_OUT=<file>` to write the JSON report and `S31_RUNS=<n>` to change the sample count. The run creates and drops its own scratch database; it takes about 6–7 minutes on the reference container.

## Batch 3.8C addendum (D-6)

- **The move:** `scheduling-performance.int-spec.ts` became `scheduling-performance.perf-spec.ts` and runs as its own stage: `pnpm test:perf:smoke`, which is stage 10b of the local run and a separate CI step. It no longer runs inside check 10. Its thresholds and assertions are unchanged.
- **3.8C results:**
  - **Stage 10b (run 2, `daf5266`, undisturbed):** 14/14. Program-month preview 650/706 ms.
  - **One earlier trial: failed, and disturbed.** It ran concurrently with builds and other test suites: 13/14, preview p95 3,429 ms. It is not classified as environmental. It is recorded as disturbed, not used as evidence, and the threshold is unchanged.
  - **S31 (`daf5266`):** 10/10, clean, 391 s. See BATCH-3.8C-LOCAL-VERIFICATION.
- **After the P38C-T1 correction (`b3156c7`):**
  - stage 10b: 14/14, preview 616/694 ms;
  - S31 r2: 10/10, clean, 406 s. Every target is met; the overlaps page (D-7) took 2.0–2.1 s.
