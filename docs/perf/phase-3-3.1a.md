# Phase 3, Batch 3.1A — Performance Smoke

Local smoke, not a benchmark: `apps/api/test/scheduling-performance.int-spec.ts`, run on a
disposable PostgreSQL **17.11** container (local, 4 vCPU), API in-process over HTTP, synthetic
data only, 20 runs per measurement unless stated.

## Dataset (S31, seeded by SQL in a scratch database)

| Item                                                          | Count     |
| ------------------------------------------------------------- | --------- |
| Persons                                                       | 400       |
| Assignments (20 programs)                                     | 800       |
| Templates                                                     | 1,500     |
| Duties in the 26-week horizon                                 | 145,600   |
| Historical duties                                             | 849,600   |
| Duty revisions                                                | ≈ 995,000 |
| Seed time (triggers off for the bulk insert, then re-enabled) | 96–116 s  |

The invariant view was empty after the seed. For the dense calendar check, one program's week
is raised to exactly **1,500 duties** (extra afternoon duties for its assignments).

## Results (ARCHITECTURE §16 targets), after the review optimization

| Operation                                                | Target p50 / p95 | Measured p50 / p95 | Rows  |
| -------------------------------------------------------- | ---------------- | ------------------ | ----- |
| Program week calendar, dense (all pages of 500)          | 250 / 600 ms     | **59 / 67 ms**     | 1,500 |
| Program week calendar, S31 spread (one page)             | 250 / 600 ms     | 17 / 55 ms         | 280   |
| Organization-wide week, one page of 500                  | —                | 25 / 32 ms         | 500   |
| Person 4-week schedule                                   | 100 / 250 ms     | **7 / 10 ms**      | 56    |
| Overlap check per mutation (SQL, index scan)             | ≤ 20 ms          | **< 1 ms**         | —     |
| One-off duty creation (whole API request)                | —                | 13 / 23 ms         | 1     |
| Materialize a daily template for 26 weeks (API, 20 runs) | ≤ 300 ms         | **139 / 150 ms**   | 182   |
| Invariant view, full scan of ≈ 1 M duties                | —                | 5.8 s              | —     |

The 15-check run on the final commit (`6280fec`, other suites running alongside on the same
machine) repeated the smoke: materialization p50 170 / p95 191 ms, dense program week 74 / 88
ms, person 4 weeks 7 / 13 ms, one-off creation 12 / 27 ms.

## Materialization: investigation and optimization (owner review, 2026-11-09)

Before: 305 ms and 325 ms (one run each) for a daily 26-week template (183 duties). Phase
timing on the S31 dataset showed where the time went:

| Phase (one activation, S31 data)                        | Before   |
| ------------------------------------------------------- | -------- |
| Resolve wall times, read existing dates, location check | 53 ms    |
| Overlap check                                           | 41 ms    |
| Insert duties (`createManyAndReturn`)                   | 151 ms   |
| Insert revision snapshots (`createMany`)                | 80 ms    |
| Template update, revision, audit, commit                | ≈ 30 ms  |
| **Total**                                               | ≈ 380 ms |

The same 183-row insert as plain SQL took **16 ms** on the same data, including every index,
the exclusion constraints and the triggers (removing the GiST person index, the I1 exclusion or
the guard trigger saved only 2–5 ms each). The cost was the ORM's bulk path, not the database.

**Change:** duties and their revision-1 snapshots are inserted by one set-based statement (a
data-modifying CTE over `unnest` arrays, UUIDv7 ids), then read back once. The snapshot is
copied from the inserted rows, so it equals the working copy by construction, and the deferred
revision check still verifies it at commit. No guarantee was relaxed.

**After:** p50 139 ms / p95 150 ms over 20 activations on 20 different S31 assignments; ≈ 60 ms
on a small database. The 300 ms target is met without changing it.

## Notes

- The program week in the S31 spread has 280 duties (40 assignments × 7 days); the dense
  variant measures the §16 assumption of ≈ 1,500 duties per program week, read in three pages
  of 500.
- The invariant view is an audit tool (weekly, after restores), not a request path.
- The overlap plan uses the GiST exclusion index (no sequential scan, asserted by the test).
