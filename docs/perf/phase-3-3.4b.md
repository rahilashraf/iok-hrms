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
