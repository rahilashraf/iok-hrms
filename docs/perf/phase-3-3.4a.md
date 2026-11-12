# Performance — Phase 3, Batch 3.4A (eligibility enforcement for scheduling)

**What this is:** a local smoke test, not a production benchmark.

- **Database:** PostgreSQL 17.11 in a disposable container.
- **Data:** S31 volumes seeded by the existing `scheduling-performance` suite, plus the 3.3 overlap density (seed about 96–102 s):
  - 400 Persons, 800 assignments and 20 programs;
  - 1,500 templates;
  - about 995,000 duties.
- **Eligibility load added for 3.4A:**
  - **20 `BLOCKING` requirements** (one per program, one synthetic qualification type), so every duty has an applicable requirement;
  - **no qualifications are seeded**, so every evaluation runs the full join (requirement → qualification → latest verification) and ends **unmet**. That is the result the gate, the report and the counts must handle at scale. (The test's code comment still says "a qualification for every other Person"; it is stale and the code inserts none.)
  - Activation is not performed: the perf database is shared by the whole suite, and activation is one-way.

**Runs (all full suite runs, 12 tests each):**

| Run                                                                                                | Result                                                                |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `perf-34a`, the first full run of the 3.4A test (`b4b3d86`)                                        | **11/12: the preview p95 failed** (see below)                         |
| `perf-34a-diag`, `-diag1`, `-diag2`, `-diag3`, on the working tree between `b4b3d86` and `b76bc6b` | 12/12 each; `diag1`–`diag3` ran after the security fixes of `4c41aea` |

The sample logging is committed as `b76bc6b` and does not change any measurement.

## Results

| Operation                                                                          | Target                                                       | `perf-34a`                                      | `perf-34a-diag3`         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------- | ------------------------ |
| **Eligibility engine, 3,000 duties** (program month, every duty with requirements) | — (inside the preview and publish budgets)                   | p50 24 / p95 33 ms                              | p50 23 / p95 29 ms       |
| **Eligibility engine, one duty** (one-off creation path)                           | ≤ 20 ms per mutation (as the overlap check)                  | p50 1 / p95 2 ms                                | p50 2 / p95 2 ms         |
| Classification report, 20 requirements, with counts                                | — (an Owner/administrator preflight, not a request hot path) | p50 2,058 / p95 2,785 ms                        | p50 2,272 / p95 2,559 ms |
| Scheduling eligibility state, with pending counts (Owner, before activation)       | —                                                            | p50 186 / p95 236 ms                            | p50 198 / p95 238 ms     |
| Publication preview, program month (3,000 pending changes)                         | ≤ 2.5 s p95 (suite limit)                                    | p50 576 / **p95 3,368 ms (failed)**             | p50 550 / p95 618 ms     |
| **Publish a program month (3,000 changes), one transaction**                       | **≤ 5 s**                                                    | (not reached; the suite stopped at the preview) | **1.41 s** (3.3: 1.70 s) |
| Overlap gate, program month (3.3, regression)                                      | —                                                            | p50 91 / p95 108 ms                             | p50 83 / p95 105 ms      |
| Overlap check, one duty (3.3, regression)                                          | ≤ 20 ms                                                      | p50 3 / p95 6 ms                                | p50 3 / p95 4 ms         |
| Assignment end with impact resolution (3.2, regression)                            | —                                                            | 71 ms                                           | 71 ms                    |
| Program week / Person 4 weeks / materialize 26 weeks (3.1A, regression)            | ≤ 250·600 / 100·250 / 300                                    | 19·57 / 7·12 / 149·162 ms                       | 18·53 / 6·7 / 152·180 ms |
| Invariant view, full scan (audit query)                                            | —                                                            | 6.1 s                                           | 5.9 s                    |

**The engine's cost inside a publication:** the gate adds about 25–30 ms to a 3,000-duty preview or publish, so the preview p50 is unchanged from 3.3 within noise (3.3: 616 ms).

**The report:** it costs about 100 ms per requirement over a million duties, because it counts future duties per requirement. After the security review (M3/M4), the counts are computed only for organization-wide `documents.read` callers, and the state counts only for the Owner before activation. A cache is a recorded residual and can be added if the report is used often.

**Final verification run** (check 10 on `4de208b`):

- engine: 3,000 duties p95 25 ms; one duty p95 2 ms;
- preview: p50 557 / p95 639 ms;
- publishing a program month: 1.33 s;
- report: p95 2,402 ms; state: p95 231 ms.

## The preview outlier in `perf-34a` (failed attempt, investigated; threshold not changed)

**What failed:** in the full `perf-34a` run, the program-month preview had a p95 of **3,368 ms** against the suite's 2.5 s limit, with a normal p50 of 576 ms. 3.3 had once seen a similar single outlier, of 3.1 s.

**The 3.3 cause was ruled out:** that outlier was a generic-plan switch after five executions of a prepared statement, fixed in 3.3. To check whether it had returned, `timed()` gained an opt-in diagnostic, `PERF_SAMPLES=1`, which prints the samples in run order (`b76bc6b`, test-only).

**Four further full runs passed.** The three with sample logging show no outlier:

| Run     | Preview samples, in run order (ms)                                                                 |
| ------- | -------------------------------------------------------------------------------------------------- |
| `diag1` | 612, 545, 561, 534, 533, 530, 534, 532, 536, 526, 532, 526, 640, 531, 526, 524, 536, 531, 531, 551 |
| `diag2` | 610, 545, 569, 547, 541, 537, 540, 538, 530, 547, 545, 558, 553, 531, 536, 531, 539, 542, 540, 548 |
| `diag3` | 592, 618, 554, 561, 550, 534, 546, 547, 564, 553, 545, 552, 538, 537, 533, 529, 551, 552, 533, 534 |

None of them has a slow sixth or later run, which a plan switch would produce.

**Likely cause: checkpoint I/O.** The PostgreSQL log for the failing run shows long checkpoints straight after the million-row seed, for example `checkpoint complete: … write=98.889 s … distance=539395 kB`. A single sample of 3.4 s inside such a checkpoint is consistent with an I/O stall in the disposable container, not with the query plan.

**Decision:**

- The **2.5 s limit was not weakened**, and the test was not changed to retry.
- The failure is recorded here.
- The suite also runs inside check 10 of the 15-check verification; see the verification report for that result.
- **Residual:** if the outlier recurs in a production-like environment, re-check with `PERF_SAMPLES=1` and `log_checkpoints`.

## Not measured

- Activation itself. It is one-way, and its counting queries are the state counts above.
- The engine against qualification histories larger than the seeded one-per-Person. They were not measured; with no qualifications seeded, the verification lookup is exercised only for its join, not for large histories. This is a residual.
