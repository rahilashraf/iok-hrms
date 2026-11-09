# Phase 3, Batch 3.1A — Performance Smoke

Local smoke, not a benchmark: `apps/api/test/scheduling-performance.int-spec.ts`, run on a
disposable PostgreSQL **17.11** container (local, 4 vCPU), API in-process over HTTP, synthetic
data only, 20 runs per measurement.

## Dataset (S31, seeded by SQL in a scratch database)

| Item                                                          | Count     |
| ------------------------------------------------------------- | --------- |
| Persons                                                       | 400       |
| Assignments (20 programs)                                     | 800       |
| Templates                                                     | 1,500     |
| Duties in the 26-week horizon                                 | 145,600   |
| Historical duties                                             | 849,600   |
| Duty revisions                                                | ≈ 995,000 |
| Seed time (triggers off for the bulk insert, then re-enabled) | 116 s     |

The invariant view was empty after the seed.

## Results (ARCHITECTURE §16 targets)

| Operation                                    | Target p50 / p95 | Measured p50 / p95                      | Rows |
| -------------------------------------------- | ---------------- | --------------------------------------- | ---- |
| Program week calendar                        | 250 / 600 ms     | **19 / 69 ms**                          | 280  |
| Organization-wide week, one page of 500      | —                | 24 / 43 ms                              | 500  |
| Person 4-week schedule                       | 100 / 250 ms     | **7 / 15 ms**                           | 56   |
| Overlap check per mutation (SQL, index scan) | ≤ 20 ms          | **< 1 ms**                              | —    |
| One-off duty creation (whole API request)    | —                | 15 / 24 ms                              | 1    |
| Materialize one template for 26 weeks (API)  | ≤ 300 ms         | **305 / 325 ms** (1 run each, two runs) | 183  |
| Invariant view, full scan of ≈ 1 M duties    | —                | 6.4 s                                   | —    |

## Notes

- The program-week figure covers 280 duties (40 assignments × 7 days). §16 assumes ≈ 1,500 per
  program week; the dataset has the S31 totals but spreads them across 20 programs.
- Materialization of a **daily** 26-week template (183 duties, one HTTP request including
  locks, overlap check, inserts, revisions and audit) took 305 ms and 325 ms in two separate runs (the second during the full
  15-check run), 5–25 ms over the 300 ms target. **Marginally over target; recorded, not hidden.** Typical templates (1–5 weekdays) materialize 26–130 duties.
- The invariant view is an audit tool (weekly, after restores), not a request path; 6.4 s for a
  full scan of ≈ 1 M duties is acceptable for that use.
- The overlap plan uses the GiST exclusion index (no sequential scan, asserted by the test).
- The full 15-check run on `7cd1086` repeated the smoke: program week 19 / 66 ms, person 4 weeks
  8 / 22 ms, one-off creation 17 / 31 ms, invariant view 6.0 s.
