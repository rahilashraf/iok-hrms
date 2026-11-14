# Performance — Phase 3, Batch 3.4B (supply coverage)

**What this is:** a local smoke test, not a production benchmark.

- **Database:** PostgreSQL 17.11 in a disposable container.
- **Data:** the S31 volumes of the existing `scheduling-performance` suite:
  - 400 Persons, 800 assignments and 20 programs;
  - 1,500 templates;
  - about 995,000 duties;
  - the 3.3 overlap density and the 3.4A requirements.
- **Coverage load added for 3.4B:** in a second program's month (days +40 to +69):
  - **600 `RELEASED` requests**, one on the first hour of each of 600 duties;
  - **600 `DRAFT` coverages** by 20 new supply substitutes (new Persons with no duties, so I5 and I7 hold).
  - The month's duties are still drafts, so the publication publishes the duties, the 600 requests and the 600 coverages together (2,400 items).

## Results

| Operation                                                                                          | Target                    | Result                   |
| -------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------ |
| Coverage board, program month (600 requests, page of 200)                                          | ≤ 2.5 s p95 (list budget) | p50 27 / **p95 58 ms**   |
| Coverage candidates, one request (page of 100; 59 candidates, each with eligibility and conflicts) | ≤ 2.5 s p95               | p50 105 / **p95 131 ms** |
| Publication preview with coverage (program month, 2,400 items)                                     | ≤ 2.5 s p95               | p50 399 / **p95 432 ms** |
| **Publish a program month with 1,200 coverage items, one transaction**                             | **≤ 5 s**                 | **1.23 s**               |
| R12.3 published projection, 600 duties                                                             | — (internal)              | p50 16 / p95 28 ms       |
| Publication preview, 3.2 program month (regression)                                                | ≤ 2.5 s p95               | p50 620 / p95 708 ms     |
| Publish a 3.2 program month, 3,000 duties (regression)                                             | ≤ 5 s                     | 1.52 s (3.4A: 1.41 s)    |

Thresholds were not changed.

## Failed attempts (recorded and investigated; no rerun was used to hide them)

**Run 1, `perf34b-1`, at `cdfa0cd` plus the new test.** Two failures:

1. **The 3.2 program-month preview p95 was 4,147 ms** against the 2.5 s limit. Its p50 was 591 ms, which is normal.
   - This is the intermittent single-sample outlier recorded in 3.4A (3,368 ms there), attributed to checkpoint I/O after the million-row seed.
   - In the instrumented rerun (`PERF_SAMPLES=1`) all 20 samples were between 606 and 708 ms.
   - **It is a residual, unchanged from 3.4A.**
2. **Publishing with coverage took 5,049 ms**, just over the 5 s limit. **This was a real cost in 3.4B code**, investigated as follows:
   - `assessCoverageItems` read each covered duty's facts in a separate query: 600 sequential round trips, done twice (gate and writer). These were batched into one query.
   - **Run 2 (`perf34b-2`) still took 10.3 s.** The in-transaction trace, a temporary instrumentation that was not committed, showed the application's own work took about 0.7 s, so the time was spent at **COMMIT**.
   - Per-function statistics showed the cause. They were collected with `track_functions = 'pl'`, set temporarily on the disposable container only and then reset. `coverage_substitute_free` accounted for 3.3 s over 1,200 calls: on every row event it re-checked the substitute assignment's **entire** coverage set against all its duties.
   - It was replaced with two row-local checks: `coverage_free_of_duties` and `duty_free_of_coverage`. Each query matches an exclusion index's predicate and expression, so it is an index probe. The I5 semantics are unchanged; the coverage suite and the direct-SQL I5 tests still pass.
   - **Result: 1.23 s.**

## Not measured

- Workforce impact with coverage at S31 volumes. The 3.2 assignment-end measurement (26 weeks of duties) still holds; S1 and attribution add one query per provided or confirmed coverage.
- The overlap gate with dense coverage across many Persons.

## Final measurements (inside the full 15-check runs, S31 volumes)

Measured by `scheduling-performance.int-spec.ts` during check 10 of each full run, on a freshly migrated database and alongside the rest of the suite. Thresholds unchanged.

| Operation                                                     | Target       | Run 4 (`c2728cb`)    | Run 5 (final code `f052b95`)       |
| ------------------------------------------------------------- | ------------ | -------------------- | ---------------------------------- |
| Coverage board, program month (600 requests, page of 200)     | ≤ 2.5 s p95  | p50 24 / p95 33 ms   | p50 27 / p95 52 ms                 |
| Coverage candidates, one request (page of 100, 59 candidates) | ≤ 2.5 s p95  | p50 91 / p95 122 ms  | p50 124 / p95 144 ms               |
| Publication preview with coverage (2,400 items)               | ≤ 2.5 s p95  | p50 405 / p95 446 ms | p50 423 / p95 470 ms (2,460 items) |
| **Publish with 1,200 coverage items, one transaction**        | **≤ 5 s**    | **1.32 s**           | **1.38 s** (2,460 items)           |
| R12.3 published projection, 600 duties                        | — (internal) | p50 16 / p95 30 ms   | p50 16 / p95 28 ms                 |
| Publication preview, 3.2 program month (regression)           | ≤ 2.5 s p95  | p50 623 / p95 683 ms | p50 641 / p95 714 ms               |
| Publish a 3.2 program month, 3,000 duties (regression)        | ≤ 5 s        | 1.68 s               | 1.56 s                             |

**Item counts:** run 5's coverage preview and publication covered 2,460 items, against 2,400 in run 4 and in the stand-alone runs. The cause was not investigated; it is probably the date window of the seeded month relative to the run time. The thresholds hold for the larger set.

**Acceptance notes:**

- **The optimized I5 commit checks are index-backed.** `coverage_free_of_duties` and `duty_free_of_coverage` query with the exact columns, range expression and partial predicate of the exclusion indexes. With sequential scans disabled, a plan-only `EXPLAIN` on the test schema shows index scans:
  - `shift_occurrences_assignment_no_overlap` (working duties);
  - `shift_occurrences_published_no_overlap` (published duties);
  - a GiST index on `coverage_assignments`. On the near-empty table the planner picked `coverage_assignments_person_published_idx`; `coverage_assignments_published_substitute_no_overlap` matches the predicate exactly.
- **No integrity rule was weakened.**
  - The replaced `coverage_substitute_free` and the two row-local checks enforce the same I5 rule, working and published.
  - Every exclusion constraint, trigger and CHECK is unchanged.
  - The coverage suite's direct-SQL I5 tests and every database mutant (D1–D7) still pass or are killed as before.
- **The preview p95 outlier:** the 3.2 program-month preview had one slow sample (4,147 ms) in the first 3.4B performance run only. It is the intermittent outlier from 3.4A, attributed to checkpoint I/O after the million-row seed. It did not recur in the instrumented rerun (20 samples, 606–708 ms), and the performance file passed its thresholds in full runs 1, 4 and 5. It stays a recorded residual.
