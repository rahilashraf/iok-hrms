# Performance — Phase 3, Batch 3.3 (overlap detection and authorization)

**Run:** a local smoke test, not a production benchmark.

- **Database:** PostgreSQL 17.11 in a disposable container.
- **Data:** S31 volumes seeded by the existing `scheduling-performance` suite.
  - 400 Persons, 800 assignments, 20 programs.
  - 1,500 templates.
  - About 995,000 duties. About 145,000 of them fall in the 26-week horizon.
- **Overlap density:** every Person has two assignments, each with a daily 09:00–12:00 duty, so every Person has one cross-assignment overlap per day. That is about 400 × 1,000 working overlaps, a worst case for detection.

The Batch 3.3 tests were added to that suite (run of 2026-11-11, `perf-33b`).

| Operation                                                               | Target (ARCHITECTURE §16) | Result                                                                    |
| ----------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------- |
| **Overlap check for one duty (post-publication state, classified)**     | **≤ 20 ms per mutation**  | **p50 3 ms / p95 8 ms** (20 runs)                                         |
| Overlap detection, one Person, 4 weeks (working view, classified)       | —                         | p50 4 / p95 5 ms (28 overlaps)                                            |
| Overlap gate alone, program month (3,000 pending duties)                | —                         | p50 129 / p95 179 ms                                                      |
| Publication preview, program month (3,000 pending changes)              | — (3.2: 487 / 518 ms)     | p50 616 / p95 713 ms (+~130 ms: the overlap gate)                         |
| **Publish a program month (3,000 changes), one transaction**            | **≤ 5 s**                 | **1.70 s** (3.2: 1.37 s)                                                  |
| `GET /schedules/overlaps`, organization week, first 500                 | —                         | p50 100 / p95 140 ms                                                      |
| `GET /schedules/overlaps`, one Person, 93 days                          | —                         | p50 19 / p95 25 ms (93 overlaps)                                          |
| Assignment end with impact resolution (3.2, regression)                 | —                         | 69 ms                                                                     |
| Program week / Person 4 weeks / materialize 26 weeks (3.1A, regression) | ≤ 250·600 / 100·250 / 300 | 22·73 / 9·18 / 177·208 ms                                                 |
| Invariant view, full scan (audit query, not a request path)             | —                         | 7.2 s (3.2: 6.4 s; run-to-run noise, no new invariant rows in this batch) |

## Findings during measurement

- **Outlier on the first run.** The first run measured the program-month preview at a p95 of 3.7 s, with a normal p50 of 619 ms. The detection SQL used optional predicates of the form `param IS NULL OR …`. Prisma reuses prepared statements, and once PostgreSQL switches to a generic plan those predicates plan poorly.
  - **Fix:** the detection SQL now emits only the predicates in use.
  - The time window is now a range-overlap predicate in each branch, so it matches the existing gist indexes: `(person_id, tstzrange(start_at, end_at))` and the new `(person_id, tstzrange(published_start_at, published_end_at))`.
  - The publication gate is windowed to the span of the duties being published, which loses nothing because every pair includes one of them. Before this, the gate scanned each Person's whole history.
  - After the fix, the preview p95 is 713 ms.
- **Overlap list cost.** `GET /schedules/overlaps` recomputes the range for each page. This is bounded by the 93-day limit, by the Persons the caller can see, and by the index window. **Residual (security review L5):** pushing a keyset cursor down into SQL is deferred.

The publication-month test still publishes all 3,000 changes: the seed's two assignments per Person are in different programs, and the other program's duties are unpublished drafts, so the post-publication state has no overlap to block.
