# Performance — Phase 3, Batch 3.5 (notifications and expected work)

**What this is:** a local smoke test, not a production benchmark.

- **Database:** PostgreSQL 17.11 in a disposable container.
- **Data:** the S31 volumes of the existing `scheduling-performance` suite (400 Persons, 800 assignments, 20 programs, 1,500 templates, about 995,000 duties, the 3.3 overlap density, the 3.4A requirements and the 3.4B coverage load).
- **Added for 3.5** (test "serves Batch 3.5 self-service and expected work at S31 volumes"):
  - a substitute linked to an account, with a month of published coverage, so `/me/schedule` and the expected-segments endpoint return real coverage segments;
  - a notification history of 104 notices for that Person (every program-month publication now writes notices in its transaction).
- **Publication cost now includes notices:** the 3.2 program-month publication (3,000 duties) and the 3.4B coverage publication (2,430 items) write one notice per recipient and subject, plus the undeliverable check before and after writing.

## Results (15-check run 1, `checks-35`, on `12e9c89`)

| Operation                                                         | Target                    | Result                    |
| ----------------------------------------------------------------- | ------------------------- | ------------------------- |
| Expected segments, one Person, one day (internal Phase 4 service) | ≤ 80 ms p95 (S31)         | p50 3 / **p95 4 ms**      |
| Expected-segments endpoint, substitute, 31 days                   | ≤ 2.5 s p95 (list budget) | p50 10 / **p95 13 ms**    |
| `/me/schedule`, 4 weeks                                           | ≤ 250 ms p95 (S31)        | p50 13 / **p95 39 ms**    |
| `/me/notifications`, first page of 50 (history 104)               | ≤ 2.5 s p95               | p50 8 / **p95 17 ms**     |
| `/me/notifications/:id/read` (idempotent)                         | —                         | p50 7 / p95 9 ms          |
| `/me/notifications/read-all` (104 notices)                        | —                         | 8 ms                      |
| **Publish a program month, 3,000 duties, with notices**           | **≤ 5 s**                 | **1.85 s** (3.4B: 1.52 s) |
| Publication preview, program month (with the undeliverable view)  | ≤ 2.5 s p95               | p50 642 / p95 745 ms      |
| Publish a program month with 1,200 coverage items, with notices   | ≤ 5 s                     | 1.47 s (3.4B: 1.23 s)     |
| Publication preview with coverage (program month)                 | ≤ 2.5 s p95               | p50 419 / p95 475 ms      |
| Coverage board, program month (now with `undeliverable`)          | ≤ 2.5 s p95               | p50 27 / p95 51 ms        |

Thresholds were not changed. The notice write adds about 0.3 s to a 3,000-duty publication (one `unnest` insert plus the guard trigger per row).

## Development runs (recorded, not hidden)

- **Program-month preview p95 3,439 ms** in one development run: the known single-sample outlier recorded in 3.4A and 3.4B (checkpoint I/O after the million-row seed). A `PERF_SAMPLES` rerun gave 638–817 ms. Run 1 above: 745 ms.
- **Coverage publication `409`** in the S31 measurement in 2 of 5 development runs. It was not reproduced afterwards, and it did not occur in the 15-check runs. A permanent diagnostic prints the body if it recurs. **It is not explained and remains open** (BATCH-3.5-NOTES §9).

## Not measured

- Undeliverable detection with thousands of account-holding recipients (synthetic recipients mostly have no account; the check is two batched queries regardless).
- Notification lists for a Person with tens of thousands of notices (the recipient index serves the keyset page; retention hides, never deletes).
