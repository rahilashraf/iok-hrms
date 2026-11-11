# Performance — Phase 3, Batch 3.2 (publication and workforce impact)

**Run:** local smoke on PostgreSQL 17.11 (a disposable container), S31 volumes seeded by the existing `scheduling-performance` suite:

- 400 Persons, 800 assignments, 20 programs;
- 1,500 templates;
- about 995,000 duties, of which about 145,000 are in the 26-week horizon.

The Batch 3.2 tests were added to that suite. **This is not a production benchmark.**

| Operation                                                                              | Target (ARCHITECTURE §16)        | Result                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------ |
| Publication preview, one program month (3,000 pending changes)                         | — (the read side of publication) | p50 487 ms / p95 518 ms (20 runs)                            |
| **Publish a program month (3,000 pending changes), one transaction**                   | **≤ 5 s**                        | **1.37 s** (one run: a publication consumes the pending set) |
| Assignment end with an impact resolution (181 future duties cancelled, exclusive lock) | —                                | 70 ms                                                        |
| Program week calendar (3.1A, regression)                                               | ≤ 250 / 600 ms                   | 24 / 63 ms                                                   |
| Person 4-week schedule (3.1A, regression)                                              | ≤ 100 / 250 ms                   | 10 / 11 ms                                                   |
| Materialize 26 weeks (3.1A, regression)                                                | ≤ 300 ms                         | p50 179 / p95 209 ms                                         |
| Dense program week, 1,500 duties (3.1A, regression)                                    | ≤ 250 / 600 ms                   | 75 / 94 ms                                                   |
| Invariant view, full scan (audit query, not a request path)                            | —                                | 6.4 s (3.1B: 6.4 s; the PUBI rows add no measurable time)    |

**Notes:**

- The publish includes everything in one transaction:
  - the access, program, timetable, Person and row locks;
  - the plan recomputed under the locks, including the L4 revision check;
  - the I2 precheck;
  - the set-based writes of the 3,000 duties, their PUBLISHED revisions, the publication and its 3,000 items, and the audit event;
  - the deferred commit checks.
- The seed leaves all horizon duties as drafts, so every item is an `ADDED` change, which is the heaviest kind: each one also writes a revision.
- Timing variance on this machine is large. On unmodified `main`, the 3.1A concurrency test T1/I1 (200 laps) took between 8.4 s and 17.5 s across runs, against its 15 s timeout. The branch's times were in the same range.
