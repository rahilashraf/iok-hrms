# Phase 4, Batch 4.5B-2 — Local Verification

Environment: Node 24, PostgreSQL 17 (Docker), recreated `iok_hrms_test` and `iok_hrms_e2e_test`, synthetic data only. Thresholds are unchanged. Every failed stage is recorded.

## 0. Final verification (run B, `e3dce9b`, final executable code after the L3 correction)

Commits after `e3dce9b` change documentation only. Environment: Node 24.22.1, PostgreSQL 17.11, 4 CPUs, 16 GB, freshly rebooted container with no other test processes; recreated `iok_hrms_test` and `iok_hrms_e2e_test`.

| #             | Check                                                                | Result                                                                                                              |
| ------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 01–03         | Format, lint, typecheck                                              | Pass                                                                                                                |
| 04            | Unit                                                                 | Pass: api 617, web 137, contracts 164                                                                               |
| 05–09         | Prisma validate, fresh database, deploy and re-deploy, drift, status | Pass (no migration)                                                                                                 |
| 10            | Integration on a fresh database                                      | **1,552 passed, 0 failed** (includes route protection, privacy, races and the 26-test day-read spec)                |
| 11            | Build                                                                | Pass                                                                                                                |
| 12, 12b       | Browser E2E, twice                                                   | 159 / 159, 159 / 159                                                                                                |
| 13            | Scheduling performance smoke                                         | 14 / 14                                                                                                             |
| 15a           | Day-read performance (p95 ≤ 300 ms)                                  | Pass: FULL 16.3, CLIPPED 20.0, protected (T1 + T2) 20.2, pending 20.3 ms                                            |
| 15b           | Derivation throughput (≥ 50/s)                                       | **Failed:** full 45/s, backlog 47/s. Reproduces identically on `main` (§3.2)                                        |
| 15c, 15d, 15f | Kiosk, capture, jobs performance                                     | Pass                                                                                                                |
| 15e           | Presence performance                                                 | **Failed:** consumer 43/s (< 50); lock hold p95 14.4 ms (pass in this run). Reproduces identically on `main` (§3.1) |
| 16            | S31                                                                  | 10 / 10 (G7 publish p95 1,516 ms; coverage candidates p95 110 ms)                                                   |
| 14            | gitleaks                                                             | No leaks                                                                                                            |
| 17            | `pnpm audit --prod`                                                  | No known vulnerabilities                                                                                            |
| 18            | Dependency changes since `main`                                      | None                                                                                                                |

**Mutation testing after the L3 correction: 50 of 50 killed** (code `51bcb85`; `e3dce9b` changes only the partner-window casts, which no mutant targets). All 44 earlier mutants still apply and are killed. M30 (unredacted `programId`) and M31 (unredacted `overlapStatus`) are killed, as required. M32 (pieces not merged), M33 (partners not required to be covered), M34 (overlap exception shown with an uncovered partner) and M35 (partner check over loaded pieces only) are also killed.

## 3.1 Presence performance: controlled investigation (Owner request, 2026-11-29)

Canonical workload (`attendance-presence-performance.perf-spec.ts`, unchanged thresholds and fixtures), quiet container, run consecutively. Every measurement is preserved (logs in the session scratchpad):

| Run      | Final `e3dce9b`: lock hold p95 / consumer | `main` `2d23134`: lock hold p95 / consumer |
| -------- | ----------------------------------------- | ------------------------------------------ |
| 1        | 11.7 ms / 45/s                            | 15.7 ms / 44/s                             |
| 2        | 14.1 / 48                                 | 14.1 / 46                                  |
| 3        | 14.0 / 44                                 | 11.7 / 43                                  |
| 4        | 10.8 / 42                                 | 14.8 / 48                                  |
| 5        | 16.1 / 45                                 | 15.2 / 43                                  |
| 6        | 15.7 / 46                                 | 14.1 / 45                                  |
| 7        | 12.1 / 46                                 | 14.6 / 39                                  |
| 8        | 15.7 / 44                                 | 13.7 / 44                                  |
| 9        | 13.3 / 49                                 | 16.0 / 44                                  |
| 10       | 17.0 / 48                                 | 17.7 / 44                                  |
| **Pass** | lock hold 6/10, **consumer 0/10**         | lock hold 6/10, **consumer 0/10**          |

- **Neither mandatory metric passes reliably on either commit.** Consumer throughput never reaches 50/s, and lock hold passes only 6 times in 10.
- **Not attributable to the batch:** the distributions are indistinguishable. The batch changes no presence, capture, consumer or derivation code, and an earlier A/B with the module unregistered (§3) was also indistinguishable.
- **Escalated to the Owner** without any threshold, fixture or application change.

## 3.2 Derivation throughput in run B

Alternating runs, same environment:

| Run | Final full / backlog | `main` full / backlog |
| --- | -------------------- | --------------------- |
| 1   | 44 / 46              | 46 / 47               |
| 2   | 45 / 45              | 48 / 44               |
| 3   | 47 / 46              | 47 / 48               |
| 4   | 47 / 47              | 48 / 48               |
| 5   | 46 / 47              | 47 / 49               |

Both commits fail (≥ 50/s required). Run A (`8683d6d`, the previous day's container) measured 58/s and 59/s. The PB15 headroom observation applies: the environment varies, and the gate must be measured on production-like hardware. **Escalated.**

## 1. Full verification (run A, `8683d6d`, before the L3 correction)

Run A is kept as recorded.

| #             | Check                                                                                          | Result                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 01            | `pnpm format:check`                                                                            | **Failed:** four of this batch's documents were not Prettier-formatted. Fixed in `b8f9485` (documentation only); re-checked: pass        |
| 02–03         | Lint, typecheck                                                                                | Pass                                                                                                                                     |
| 04            | Unit (api, web, contracts)                                                                     | Pass: api 614, web 137, contracts 164                                                                                                    |
| 05–09         | Prisma validate; fresh database; migrate deploy and re-deploy; drift; status                   | Pass (**no migration in this batch**)                                                                                                    |
| 10            | Integration on a fresh database (includes every deterministic race suite and route protection) | **1,549 passed, 0 failed** (123 files)                                                                                                   |
| 11            | Build                                                                                          | Pass                                                                                                                                     |
| 12, 12b       | Browser E2E, twice                                                                             | 159 / 159, 159 / 159                                                                                                                     |
| 13            | Scheduling performance smoke                                                                   | 14 / 14                                                                                                                                  |
| 15a           | **Day-read performance (new, p95 ≤ 300 ms)**                                                   | Pass (see §2)                                                                                                                            |
| 15b           | Derivation throughput (≥ 50/s)                                                                 | Pass: full 58/s, backlog 59/s                                                                                                            |
| 15c, 15d, 15f | Kiosk, capture and jobs performance                                                            | Pass                                                                                                                                     |
| 15e           | Presence performance                                                                           | **Failed** (lock hold p95 19.0 ms > 15; consumer with reconciliation 39/s < 50). Investigated in §3: environmental, reproduces on `main` |
| 16            | S31 full-volume gate                                                                           | 10 / 10 (G7 publish p95 1,411 ms; coverage candidates p95 116 ms)                                                                        |
| 14            | gitleaks                                                                                       | No leaks (508 commits)                                                                                                                   |
| 17            | `pnpm audit --prod`                                                                            | No known vulnerabilities                                                                                                                 |
| 18            | Dependency changes since `main` (`pnpm-lock.yaml`, `package.json`)                             | None                                                                                                                                     |

## 2. Day-read performance (Q16, OD-8)

`test/attendance-day-read-performance.perf-spec.ts`, run A (milliseconds):

| View                                                                                         | n   | p50  | p95  | max  |
| -------------------------------------------------------------------------------------------- | --- | ---- | ---- | ---- |
| FULL (ORGANIZATION): 3 overlapping assignments, 12 sessions with breaks, authorized overlaps | 200 | 9.8  | 11.0 | 17.1 |
| CLIPPED (PROGRAM): completed day with the aggregate                                          | 200 | 11.5 | 15.9 | 22.7 |
| Protected Person (T1 plus the audit transaction T2)                                          | 100 | 11.4 | 16.5 | 18.1 |
| Pending recomputation                                                                        | 100 | 10.9 | 13.0 | 15.5 |

The spec also asserts that the workload exercises the intended paths: 12 FULL sessions, a non-null aggregate, exactly 100 audit rows and a pending, non-current day.

## 3. Presence performance failure (stage 15e)

This batch adds a read-only module (`attendance-read/`) and its registration. It changes no presence, capture, consumer, derivation or migration code.

Alternating runs of `attendance-presence-performance.perf-spec.ts` (unchanged thresholds), in the same container, after run A:

| Run                 | Lock hold p95 (≤ 15 ms) | Consumer (≥ 50/s) | Result   |
| ------------------- | ----------------------- | ----------------- | -------- |
| `main` `2d23134` #1 | 9.6                     | 50                | 5 / 5    |
| branch `8683d6d` #1 | 18.3                    | 51                | 1 failed |
| `main` #2           | 17.6                    | 40                | 2 failed |
| branch #2           | 18.5                    | 42                | 2 failed |
| `main` #3           | 12.0                    | 57                | 5 / 5    |
| branch #3           | 14.0                    | 43                | 1 failed |
| `main` #4           | 9.4                     | 40                | 1 failed |
| branch #4           | 24.8                    | 40                | 2 failed |
| `main` #5           | 11.6                    | 39                | 1 failed |
| branch #5           | 18.1                    | 41                | 2 failed |

Because the branch's lock-hold figures looked higher, a controlled A/B removed only the module registration:

| Run                      | Lock hold p95 | Consumer | Result   |
| ------------------------ | ------------- | -------- | -------- |
| branch without module #1 | 17.9          | 42       | 2 failed |
| branch #1                | 18.3          | 40       | 2 failed |
| branch without module #2 | 12.7          | 40       | 1 failed |
| branch #2                | 11.4          | 45       | 1 failed |
| branch without module #3 | 17.6          | 40       | 2 failed |
| branch #3                | 11.7          | 37       | 1 failed |

**Conclusion:**

- **Consumer throughput:** below 50/s on `main` and the branch alike. This is the container's state, the same headroom observation as PB15.
- **Lock hold:** the p95 is the second-worst of 30 samples and measures only the capture transaction's database lock. With and without the new module it is indistinguishable (11.4–18.3 ms either way).

The stage is recorded as **failed in this environment**. The thresholds are unchanged, and the gate must be re-measured on production-like hardware (PB15). In the same run, the derivation throughput gate passed (58/s and 59/s).

## 3.3 Read-only performance investigation (Owner request, 2026-11-29)

**Code under test:** final executable `e3dce9b`; PR head `0319dec` (documentation after `e3dce9b` only). No threshold, fixture, workload, measurement method or application code was changed.

**Environment** (non-destructive diagnostics):

| Item                | Value                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node, PostgreSQL    | v24.22.1, 17.11 (Docker `postgres` image, port 5433)                                                                                                              |
| CPU                 | 4 vCPU, "Intel Xeon Processor" under KVM, 1 thread per core                                                                                                       |
| RAM                 | 16 GB (15.6 GB available)                                                                                                                                         |
| Container limits    | none (cgroup v1 CPU quota −1, no memory limit; Docker NanoCpus and Memory 0)                                                                                      |
| Storage             | one virtio disk `/dev/vda` (overlayfs; reports rotational, mq-deadline); `pg_test_fsync`: fdatasync about 94 µs (about 10,600 ops/s), open_datasync 85 µs         |
| PostgreSQL settings | `shared_buffers` 160 MB, `fsync` and `synchronous_commit` on, `wal_sync_method` fdatasync, `max_wal_size` 1 GB                                                    |
| Quiet state         | freshly rebooted container; no other test, build or browser process; I/O pressure was allowed to settle below 2% (after the post-boot spike) before the first run |

**Method:**

- Ten iterations on `e3dce9b`, then ten on `main` `2d23134`, in the same session. Each iteration ran the canonical presence spec, then the canonical derivation spec.
- Before each spec: a fixed single-thread CPU micro-benchmark (SHA-256 chain plus sort; lower is faster).
- During each spec: `vmstat 1` (average steal `st` and iowait `wa`, in %).
- Raw logs, vmstat traces and `results.tsv` are preserved in the session scratchpad (`perfinv/`).

| Run      | CPU bench ms (presence / derivation) | Lock hold p95 ms (≤ 15) | Presence consumer /s (≥ 50) | Derivation full / backlog /s (≥ 50) | steal %   | iowait %  |
| -------- | ------------------------------------ | ----------------------- | --------------------------- | ----------------------------------- | --------- | --------- |
| final 1  | 792 / 861                            | 11.4                    | 37                          | 46 / 48                             | 0.5 / 0.4 | 6.1 / 0.2 |
| final 2  | 768 / 700                            | 22.3                    | 35                          | 53 / 53                             | 0.6 / 0.5 | 0.4 / 0.7 |
| final 3  | 722 / 690                            | 14.8                    | 45                          | 53 / 55                             | 0.4 / 0.3 | 0.6 / 0.3 |
| final 4  | 697 / 686                            | 11.4                    | 52                          | 55 / 49                             | 0.3 / 0.4 | 1.0 / 0.6 |
| final 5  | 667 / 830                            | 8.8                     | 53                          | 38 / 39                             | 0.5 / 0.7 | 0.5 / 0.3 |
| final 6  | 820 / 827                            | 21.1                    | 35                          | 38 / 38                             | 0.8 / 1.0 | 0.4 / 0.4 |
| final 7  | 840 / 836                            | 19.6                    | 36                          | 39 / 37                             | 1.0 / 0.9 | 0.5 / 0.4 |
| final 8  | 822 / 805                            | 20.8                    | 35                          | 37 / 38                             | 0.9 / 0.7 | 0.4 / 0.3 |
| final 9  | 811 / 814                            | 15.3                    | 50                          | 38 / 40                             | 0.7 / 0.8 | 0.5 / 0.2 |
| final 10 | 795 / 818                            | 20.2                    | 39                          | 40 / 41                             | 0.7 / 0.8 | 0.4 / 0.3 |
| main 1   | 812 / 777                            | 16.7                    | 37                          | 56 / 57                             | 0.7 / 0.4 | 0.4 / 0.3 |
| main 2   | 702 / 703                            | 13.8                    | 44                          | 53 / 51                             | 0.4 / 0.3 | 0.5 / 0.8 |
| main 3   | 694 / 693                            | 12.8                    | 50                          | 51 / 46                             | 0.2 / 0.3 | 0.5 / 0.5 |
| main 4   | 714 / 825                            | 21.2                    | 39                          | 57 / 55                             | 0.5 / 0.4 | 0.5 / 0.4 |
| main 5   | 797 / 808                            | 19.3                    | 37                          | 44 / 43                             | 0.6 / 0.3 | 0.4 / 0.2 |
| main 6   | 828 / 841                            | 18.6                    | 35                          | 41 / 42                             | 0.6 / 0.2 | 0.5 / 0.5 |
| main 7   | 826 / 830                            | 14.5                    | 37                          | 37 / 40                             | 0.5 / 0.4 | 0.5 / 0.5 |
| main 8   | 800 / 706                            | 12.9                    | 52                          | 54 / 56                             | 0.3 / 0.2 | 0.4 / 0.6 |
| main 9   | 698 / 798                            | 16.8                    | 40                          | 44 / 44                             | 0.2 / 0.3 | 0.3 / 0.5 |
| main 10  | 792 / 825                            | 13.8                    | 50                          | 41 / 42                             | 0.4 / 0.5 | 0.4 / 0.4 |

**Results:**

| Gate                       | Final `e3dce9b`       | `main` `2d23134`      |
| -------------------------- | --------------------- | --------------------- |
| Presence lock hold ≤ 15 ms | 4/10 pass (mean 16.6) | 5/10 pass (mean 16.0) |
| Presence consumer ≥ 50/s   | 3/10 pass (mean 41.7) | 3/10 pass (mean 42.1) |
| Derivation full ≥ 50/s     | 3/10 pass (mean 43.7) | 5/10 pass (mean 47.8) |

**Analysis:**

- **The environment's CPU speed varies by about 13% either side of the mean between minutes.** The fixed micro-benchmark ranged 667–861 ms, while reported steal stayed at 0.2–1.0% and iowait was ≤ 1% (6% only in the first post-boot run). Storage fsync latency is about 0.1 ms, so storage and database I/O are not the constraint. The CPUs are about 72% idle during the specs, which are latency-bound and largely single-threaded.
- **Derivation throughput tracks CPU speed** (Pearson r = −0.71 against the micro-benchmark).
  - With the benchmark under 780 ms, **7 of 7 runs passed on both commits**: final 53, 53, 55/s against `main` 56, 53, 51, 54/s.
  - Above 780 ms, 1 of 13 passed.
  - The difference between the final mean and `main`'s comes from final runs 5–10 falling in a slow-CPU period. Within the same CPU conditions there is no difference.
- **The presence consumer is marginal on both commits** (r = −0.55). Even in fast periods it passed only 3 of 8 (mean 44.8/s). Lock hold (p95 of 30 samples) is noisy on both (r = 0.46).
- **No batch-specific regression is evident:** paired distributions match, and the batch changes no presence, capture, consumer or derivation code. An earlier A/B with the read module unregistered (§3) was also indistinguishable.
- **The environment itself fails the benchmark:** the approved baseline fails the same gates under the same conditions.

**Status: the mandatory presence and derivation gates remain FAILED.** No waiver. A remediation proposal was submitted to the Owner (§3.4).

## 3.4 Remediation proposal (not implemented; requires Owner authorization)

1. **Reference environment (recommended first).** Run the canonical gates on dedicated, production-like hardware with stable CPU (for example a Railway service matching the planned plan, or a pinned VM), with no other workloads. Record a CPU calibration (this micro-benchmark) with each gate run, so that results from different environments are comparable. No threshold or fixture change.
2. **Presence-consumer profiling (read-only, if authorized).** Profile the presence-reconciliation consumer path (`attendance-jobs` consumer with reconciliation), which stays below 50/s even in fast-CPU periods. Identify where the time goes (SQL plans with `EXPLAIN (ANALYZE, BUFFERS)` on the test database, Node CPU profile) and report candidate optimizations. Any code change would be a separate, authorized batch with its own review and verification.
3. **Derivation headroom (PB15).** Derivation passes whenever the CPU is in its faster state but has only about 6–14% headroom. Consider the same profiling for the derivation transaction, so the gate is robust to normal variance.
4. **Measurement-method change (Owner decision only, not proposed by default).** Alternatives such as counting only calibrated-CPU runs, or using medians over N runs, change the measurement method and are listed only for completeness.

## 3.5 Targeted profiling and remediation design (Owner request, 2026-11-29; read-only)

**Baseline verified:**

- the repository is private;
- PR #49 is Draft, with head `a0c8032`;
- the final executable commit is `e3dce9b`, and `main` is `2d23134`;
- the working tree is clean.

**Method (no change to the application, tests, fixtures, thresholds or schema):**

- **Profiled copies of the canonical specs:** temporary, never-committed copies of the two canonical specs, byte-identical except for a wrapper around the measured call:
  - presence: `jobs.recompute.run()`;
  - derivation: the full-derivation loop and the backlog loop.

  The wrapper resets and exports `pg_stat_statements` and records an inspector CPU profile (200 µs sampling).

- **Database statistics:** on the local test container only, `pg_stat_statements` (with planning tracking) and `track_io_timing` were enabled through `ALTER SYSTEM`. They were reset afterwards; `postgresql.auto.conf` is back to its prior content.
- **Round-trip measurements:** a raw `pg` round-trip micro-benchmark, a Prisma-versus-`pg` per-statement benchmark and `EXPLAIN (ANALYZE, BUFFERS, SUMMARY)` of the dominant statement.
- **Effect of the instrumentation:** profiling overhead lowers throughput (32–36/s profiled against about 45/s unprofiled). The figures below are a breakdown, not gate measurements.

### Measured

Per Person-day; consumer transaction (`PhysicalRecomputeJob.processOne`); serial, one connection:

|                                                       | Presence consumer | Derivation full | Derivation backlog |
| ----------------------------------------------------- | ----------------- | --------------- | ------------------ |
| Wall, profiled (ms)                                   | 26.3–28.5         | 26.9–28.7       | 25.6–28.4          |
| Top-level SQL statements                              | 44                | 34              | 34                 |
| Plans (no plan reuse)                                 | 42                | 32              | 32                 |
| **Database planning (ms)**                            | **6.45**          | **5.37**        | **5.54**           |
| Database execution (ms)                               | 1.79–1.88         | 3.15–3.53       | 3.02–3.57          |
| Shared-buffer reads from disk                         | 0                 | 0               | 0                  |
| Node CPU idle, waiting on the database (% of profile) | 62%               | 60%             | 65%                |
| Prisma client runtime CPU (ms)                        | 4.4               | 3.9             | 3.7                |
| `pg` driver CPU (ms)                                  | 1.2               | 0.9             | 0.8                |
| Application derivation CPU (ms)                       | 0.3               | 0.6             | 0.5                |

**Round trips and per-statement cost** (same container, host networking):

| Measurement                                    | p50      | Mean                        |
| ---------------------------------------------- | -------- | --------------------------- |
| Raw `pg` round trip, simple protocol           | 0.060 ms |                             |
| Raw `pg` round trip, extended protocol         | 0.066 ms |                             |
| Raw `pg`, one statement                        |          | 0.077 ms                    |
| Prisma `$queryRaw` (adapter-pg), one statement |          | 0.166 ms (about 2.2×)       |
| Empty Prisma `$transaction`                    |          | 0.26 ms                     |
| Prisma transaction with 10 statements          |          | 1.95 ms (raw `pg`: 0.73 ms) |

**Dominant statement: the derivation input watermark** (`inputWatermark`, review F3).

- It runs twice per window and has the highest cost of any statement.
- Planning: 1.14–1.25 ms per call on the warm connection; 7.2–7.9 ms on a cold backend.
- Execution: 0.25–0.59 ms per call.
- Shape: 10 aggregate subqueries over a 4-way UNION CTE (38 plan nodes). Two of its terms aggregate the whole `attendance_policy_bindings` and `attendance_policy_revisions` tables, so their cost grows with policy history.

**Repeated reads (presence workload).** About 11 read statements run twice per Person-day: occurrences and revisions, policy bindings and revisions, assignment context, coverage, organization time zone and similar. The derivation workload runs them once. The second set comes from `reconcilePresence` → `presenceResponsibilities`, which re-resolves the schedule and policy facts the window load has just read.

**Not observed:**

- no storage or I/O constraint (0 disk reads; fsync about 0.1 ms; iowait ≤ 1%);
- no index problems (every hot statement executes in ≤ 0.06 ms, except the writes and the watermark);
- no pool waits (the consumer is serial on one connection);
- no lock waits in the serial benchmarks;
- negligible JSON and GC cost (GC ≤ 1.2% of the profile).

### Assessment

**Hypotheses, derived from the measurements:**

- The consumer is **latency-bound per statement**, not database-bound or CPU-bound in application code.
- Each statement costs about 0.17 ms in Prisma and the driver plus server-side planning (0.03–1.25 ms). The application's own derivation work is under 1 ms.
- At about 22 ms per Person-day unprofiled, the budget for 50/s is 20 ms. The largest reducible components are:
  1. planning (5.4–6.5 ms);
  2. the per-statement fixed cost (about 0.17 ms × 34–44);
  3. the presence path's duplicate reads.
- The presence lock-hold gate (PRESENCE_CONFIRM capture) runs through the same Prisma statement-by-statement path. Its p95 of 30 samples is sensitive to the CPU variance (§3.3). Not profiled in detail.

### Ranked optimization candidates (hypotheses; none implemented)

| #   | Candidate                                                                                                                                                                                                                                       | Expected saving per Person-day                            | Scope and risk                                                                     | Invariants to preserve                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Reuse the window's already-loaded schedule and policy facts in presence reconciliation instead of re-reading them (`reconcilePresence` / `presenceResponsibilities`).                                                                           | About 3 ms (about 11 statements); presence path only      | Small; medium risk (reconciliation semantics, 4.4 tests)                           | Same snapshot and Person lock; FLAGGED/CONFIRMED semantics; reconciliation results identical (existing 4.4 acceptance and race suites) |
| C2  | Reduce the watermark's planning and execution cost: a simpler shape (separate small statements, or a cached plan through a prepared or server-side function) and no whole-table policy aggregates (a policy-change counter or version instead). | About 2–3 ms (both paths); larger as policy history grows | Small to medium; medium risk. A server-side function or counter needs a migration  | Review F3: any input change between the two reads must roll back; the published-state rules (M3, PB4)                                  |
| C3  | Merge or remove small redundant reads (time zone read 2–3 times; bindings and revisions; the separate `set_config` and advisory-fence statements combined with adjacent ones).                                                                  | About 1–2 ms                                              | Small; low risk                                                                    | Lock order (policy fence shared, then Person); derivation flag before writes                                                           |
| C4  | Plan reuse for the hot path (named prepared statements or server-side functions for the 6–8 most-planned statements).                                                                                                                           | Up to about 3–4 ms of the remaining planning              | Medium; medium risk; may require bypassing the Prisma adapter for these statements | The same SQL semantics; parameter types                                                                                                |
| C5  | Issue the hot-path statements through the raw `pg` driver instead of Prisma `$queryRaw`.                                                                                                                                                        | About 3–4 ms                                              | Large; high risk (stack convention, transaction handling)                          | All of the above; not recommended first                                                                                                |

**Estimate (hypothesis):**

- C1 + C2 + C3 would take presence from about 22 to 15–17 ms (about 60–65/s) and derivation from about 20–22 to 16–18 ms (about 55–62/s) in this container.
- That clears the gates with about 15–25% headroom even in the slower-CPU periods measured in §3.3 (the slowest periods were about 25% slower).
- It must be verified by measurement.

### Recommended reference environment (Investigation C)

**Hardware and configuration:**

- **CPU:** a dedicated (not shared or burstable) x86-64 or ARM64 vCPU, at least 2 (preferably 4). Modern server cores (for example Intel Ice Lake or later, AMD Zen 3 or later, AWS Graviton 3 or later) at ≥ 3 GHz sustained. Single-thread performance matters most, because both gates are serial per connection.
- **RAM:** 8 GB.
- **Storage:** SSD or NVMe with fdatasync ≤ 1 ms (`pg_test_fsync`).
- **Software:** Node 24.x; PostgreSQL 17.x with the repository's configuration (defaults plus `shared_buffers` ≥ 128 MB). The database and the API on the same host, or on a private network with RTT ≤ 0.5 ms.
- **Container limits:** none below 2 dedicated vCPU and 4 GB. No other workloads; CPU frequency scaling at "performance" where it is configurable.

**Calibration per session (recorded, never used as a filter):**

- the fixed CPU micro-benchmark (`perfinv/cpubench.js`; in this container 667–861 ms; a reference machine should be stable within ±5%);
- the `pg` round-trip benchmark (≤ 0.1 ms local);
- `pg_test_fsync`.

**Runs:**

- Fresh scratch databases (the specs create their own), the canonical workloads unchanged.
- Each gate run 10 times consecutively. Every run is reported, and the gate passes only if all 10 pass.
- `main` is run alongside whenever a change is assessed.

**Production note (hypothesis):** on Railway the API and PostgreSQL are separate services on a private network. A higher round-trip time than localhost (if 0.3–1 ms) would multiply by 34–44 statements per Person-day. Reducing statements (C1, C3) and planning (C2, C4) therefore matters more in production than in this benchmark.

**Estimated cost:**

- a dedicated 2–4 vCPU VM with SSD from a major cloud provider: roughly US$40–120 per month, or hourly on demand for benchmark sessions only;
- the Railway equivalent depends on the plan.

Unverified estimates; no infrastructure was created.

### Conclusion

**Code, then hardware:**

- The gates are not met because of a per-statement latency budget (planning, ORM and driver cost, round trips) amplified by CPU variance, not because of a slow query, I/O or locking.
- Hardware alone (a stable, faster CPU) would likely reach about 53–56/s for derivation (as in this container's fast periods), but the presence consumer stays marginal.
- The recommended route is a small code-efficiency batch (C1–C3), measured on the reference environment.

**Proposed separately reviewable batch ("4.5P: attendance consumer efficiency"; not authorized):**

- **Scope:** C1, C2 and C3 only. A migration only if C2 uses a counter or function (decision point).
- **Unchanged:** derivation results, the hash, lock order, the F3 watermark guarantee, the acknowledgement atomicity, the thresholds and the fixtures.
- **Verification:**
  - the existing derivation, presence and race suites;
  - new equivalence tests (the same results before and after, over the acceptance worlds);
  - mutation of the watermark guarantee;
  - an independent review;
  - the gates 10 times on the final commit and on `main`, in the reference environment if available.
- **Estimated size:** about 150–300 changed lines in `attendance-derivation/` and `attendance-presence/`, plus tests.

## 3.6 Batch 4.5P remediation: measurements (2026-11-30)

**Environment:** this container; Node 24.22.1; PostgreSQL 17.11; 4 vCPU (KVM Xeon); 16 GB. No other workloads. Per-run CPU calibration (the fixed micro-benchmark, lower is faster) and `vmstat` were recorded. **This is not the reference hardware recommended in §3.5**, which is not available to this session; slow runs are kept, and no threshold was changed.

**Isolated effect of each optimization** (variants interleaved round-robin, 4 rounds; mean [range]):

| Variant        | Presence consumer (≥ 50/s) | Lock hold p95 (≤ 15 ms) | Full derivation (≥ 50/s) | Backlog (≥ 50/s) |
| -------------- | -------------------------- | ----------------------- | ------------------------ | ---------------- |
| base `e3dce9b` | 46.0 [43–53]               | 15.7 [14.2–18.2]        | 47.0 [43–49]             | 47.2 [44–50]     |
| C1 only        | **54.2** [51–60]           | 15.0 [11.9–16.8]        | 46.2 [45–47]             | 47.0 [43–49]     |
| C3 only        | 44.2 [43–46]               | 15.0 [11.9–16.9]        | 46.2 [45–48]             | 47.8 [46–49]     |
| C2 only        | 45.5 [43–48]               | 15.9 [14.8–17.1]        | **52.0** [49–58]         | **52.8** [49–60] |
| combined       | **60.5** [50–71]           | 13.9 [13.1–15.9]        | **53.0** [48–61]         | **54.5** [50–62] |

**Final gate assessment** (10 consecutive runs each, same session; final commit then `main`):

| Run          | CPU bench ms (presence / derivation) | Presence consumer /s | Lock hold p95 ms | Derivation full / backlog /s |
| ------------ | ------------------------------------ | -------------------- | ---------------- | ---------------------------- |
| `6b187ea` 1  | 765 / 753                            | 55                   | 15.6             | 50 / 49                      |
| `6b187ea` 2  | 766 / 768                            | 55                   | 17.7             | 51 / 50                      |
| `6b187ea` 3  | 773 / 744                            | 60                   | 11.3             | 49 / 53                      |
| `6b187ea` 4  | 727 / 782                            | 57                   | 16.1             | 51 / 53                      |
| `6b187ea` 5  | 764 / 759                            | 57                   | 20.2             | 49 / 50                      |
| `6b187ea` 6  | 738 / 742                            | 58                   | 15.4             | 50 / 48                      |
| `6b187ea` 7  | 782 / 784                            | 55                   | 13               | 50 / 48                      |
| `6b187ea` 8  | 748 / 788                            | 55                   | 12.6             | 50 / 50                      |
| `6b187ea` 9  | 753 / 742                            | 58                   | 12.4             | 54 / 51                      |
| `6b187ea` 10 | 752 / 728                            | 57                   | 17.1             | 48 / 50                      |
| `main` 1     | 763 / 756                            | 42                   | 16.2             | 47 / 45                      |
| `main` 2     | 754 / 701                            | 44                   | 15.2             | 51 / 52                      |
| `main` 3     | 746 / 774                            | 44                   | 12.4             | 46 / 49                      |
| `main` 4     | 725 / 722                            | 44                   | 12.2             | 49 / 49                      |
| `main` 5     | 763 / 763                            | 45                   | 15.5             | 49 / 52                      |
| `main` 6     | 747 / 763                            | 44                   | 10.7             | 48 / 47                      |
| `main` 7     | 776 / 760                            | 43                   | 15.7             | 47 / 45                      |
| `main` 8     | 748 / 740                            | 44                   | 14.8             | 45 / 46                      |
| `main` 9     | 777 / 756                            | 42                   | 15.5             | 45 / 47                      |
| `main` 10    | 767 / 754                            | 42                   | 16.7             | 47 / 48                      |

| Gate                           | Final `6b187ea`   | `main` `2d23134` |
| ------------------------------ | ----------------- | ---------------- |
| Presence consumer ≥ 50/s       | **10/10** (55–60) | 0/10 (42–45)     |
| Presence lock hold p95 ≤ 15 ms | 4/10 (11.3–20.2)  | 4/10 (10.7–16.7) |
| Full derivation ≥ 50/s         | 7/10 (48–54)      | 1/10 (45–51)     |
| Backlog recovery ≥ 50/s        | 7/10 (48–53)      | 2/10 (45–52)     |

**Outcome:**

- **Presence consumer:** the gate is now met in every run.
- **Derivation:** improved substantially but not in every run (CPU calibration 728–788 ms during these runs).
- **Lock hold:** the gate is unchanged. It measures the PRESENCE_CONFIRM capture transaction, which 4.5P does not touch, and is the same as `main`.
- **Status:** the mandatory gates are not all met in this environment.

**Correctness (4.5P):**

- **Equivalence tests:**
  - C1: window responsibilities equal a fresh read (release, coverage, cancellation, neighbouring dates);
  - C3: the same policy facts, including a context boundary at 22:30 local;
  - C2: equal to the verbatim 4.5A query for each branch alone (transactional DDL, rolled back), with sensitivity per branch and at the window edges.
- **Race tests in both orders:**
  - C1: reconciliation against a published cancellation;
  - C2: a change committed within or before the window read (`DERIVATION_INPUT_CHANGED` / derived).
- **Targeted mutations: 12 of 12 killed.**
  - P3b (wrong time zone to the policy facts) and P2f (window narrowed to ± 2) survived the first run.
  - The tests were strengthened (a 22:30 context boundary; window-edge sensitivity), and both were re-run and killed.

**Full verification on `6b187ea`:**

- format, lint, typecheck, unit (api 617, web 137, contracts 164) and build: pass;
- fresh-database migrate, drift and status: pass;
- browser E2E, twice: 159/159 each;
- perf smoke 14/14; S31 10/10 (G7 publish p95 1,383 ms);
- day-read p95 16–18 ms; kiosk, capture and jobs: pass; gitleaks and audit: clean; no dependency change.
- Derivation 61/60 per second in this run.
- Presence: consumer 59/s, but lock hold p95 15.7 ms, so **failed**.
- **Integration: 1,556 passed, 1 failed.** The new C2 equivalence test created a window-edge duty at date − 3, which was already in the past this late in the suite (the duty creation returned 409). Test fix `ac79b01`; integration re-run on a fresh database at `ac79b01`: **1,557 passed, 0 failed**.

## 3.7 Pre-merge performance evidence against current `main` (2026-12-05)

**Purpose:** the Owner asked whether PR #49 introduces a measurable regression relative to `main` and what remains unvalidated. Every threshold below is the approved value (TEST-AND-ACCEPTANCE-PLAN §3, P4-D26); none was changed.

**Commits:** PR #49 `7a12f24` (Batch 4.5B-2, 4.5P and the pre-merge Low-1 fix, with `main` `0509a33` merged in) against `main` `0509a33`.

`0509a33` differs from `2d23134` and `2a42e76` only in web, CI and documentation files: `git diff 2a42e76 0509a33 -- apps/api packages` is empty. The API under test on `main` is therefore unchanged since §3.6.

**Environment:** the same development container as §3.6 (4 vCPU KVM, 16 GB, PostgreSQL 17 in Docker, Node 24), after a container restart. Throughput on both commits was about half that of §3.6, which is why the comparison is paired: same container, same session, consecutive runs. Enforce mode only.

| Gate (approved threshold)              | PR `7a12f24`, 3 rounds | `main` `0509a33`, 2 rounds | Result on both |
| -------------------------------------- | ---------------------- | -------------------------- | -------------- |
| Presence consumer, ≥ 50 Person-days/s  | 25.6, 28.0, 28.6       | 18.9, 20.1                 | FAILED         |
| Presence lock hold p95, ≤ 15 ms        | 24.2, 27.2, 33.5 ms    | 31.2, 32.6 ms              | FAILED         |
| Full derivation, ≥ 50 Person-days/s    | 23.6, 24.3, 24.9       | 21.6, 22.1                 | FAILED         |
| Backlog recovery, ≥ 50 Person-days/s   | 24.2, 24.3, 24.9       | 21.3, 22.6                 | FAILED         |
| Person day detail, p95 ≤ 300 ms (OD-8) | 24–42 ms (3/3)         | not applicable             | PASSED (PR)    |

In the same session, the capture (3/3), kiosk (2/2) and jobs (2/2) performance specs passed on the PR.

**Regression assessment.** Two independent paired sessions agree: §3.6 (10 rounds each, 2026-11-30) and this one.

- **Presence consumer and derivation:** PR #49 is faster than `main`:
  - consumer, comparing run means: +31 % in §3.6, +40 % here;
  - full derivation and backlog, comparing run means: +5–6 % in §3.6, +11 % here.
- **Lock hold:** statistically the same, as expected.
  - It measures the PRESENCE_CONFIRM capture transaction.
  - The 4.5P changes add only optional parameters to `loadPolicyFacts` and `reconcilePresence`. Only the derivation passes them, so every capture-path caller runs the same SQL as on `main`.
  - In §3.6, both commits passed 4/10.

**No measurable performance regression was found.**

**Limitations of this evidence:**

1. A shared, variable development container is not the reference environment that PERF-TIMING-POLICY §4 requires. That means dedicated CPU and storage, recorded hardware, documented versions and no competing load. Absolute numbers here are not acceptance evidence, and they moved by about 2× after a container restart.
2. The same container cannot show whether the gates pass on production-class hardware. Paired runs show relative behaviour only.
3. Few rounds: 3 for the PR and 2 for `main` in this session, against 10 each in §3.6.
4. No production-like network round trip between the API and PostgreSQL. R2 plans RTT matching.
5. The S31-scale attendance run (TEST-AND-ACCEPTANCE-PLAN §3, "Phase 4 acceptance gate") has not been run. It belongs to 4.9.

**Outstanding validation, unchanged and not waived:**

- **The gates on a reference environment, in enforce mode.** The four gates must pass there before:
  - Phase 4.5 performance acceptance (PERF-TIMING-POLICY §4.1 item 3; OPEN-DECISIONS §0m);
  - any pilot on real premises;
  - production release (PERF-TIMING-POLICY §4.1 item 5).
- **R2** (KIOSK-PERF-R2-PLAN, Draft PR #50) is the planned route. It is pending Owner authorization under the $0 testing budget.
- **The S31-scale attendance run** (Phase 4.9).

## 4. Mutation testing (approved 24 cases, extended)

The script applies each mutant to the source, then runs the day-view unit spec and the day-read integration spec, then restores the source. Final code `3b8c38c` and later tests.

**44 of 44 killed.** On the first full run, 42 were killed. M11c and M28c survived because they were redundant with other checks. Tests were added for them in `8683d6d`, and both were re-run and killed, together with the controls M28a and M28b.

| Approved case                                | Mutant(s)                                              | Killed by            |
| -------------------------------------------- | ------------------------------------------------------ | -------------------- |
| 1 historical PROGRAM check removed           | M01                                                    | integration          |
| 2 transfer-day check removed                 | M02 (two-program reader test)                          | integration          |
| 3 minors check removed                       | M03 (T1-refusal test; T2 also refuses)                 | integration          |
| 4 FULL for a PROGRAM reader                  | M04                                                    | integration          |
| 5 Person totals in CLIPPED                   | M05                                                    | unit + integration   |
| 6 UNSCHEDULED pieces exposed                 | M06                                                    | unit + integration   |
| 7 session clipping removed                   | M07                                                    | unit + integration   |
| 8 exception clipping removed                 | M08a–f                                                 | unit (+ integration) |
| 9 overlap other side exposed                 | M09 (authorization ids); count never in the contract   | unit + integration   |
| 10 aggregate for a protected Person          | M10                                                    | unit + integration   |
| 11 aggregate on an incomplete day            | M11a–c                                                 | unit (+ integration) |
| 12 unreliable piece in the aggregate         | M12                                                    | unit                 |
| 13 summed instead of unioned                 | M13a, M13b                                             | unit                 |
| 14 scheduled intervals used                  | M14                                                    | unit + integration   |
| 15 Person hash in CLIPPED                    | M15                                                    | unit + integration   |
| 16 pending ignored / current while pending   | M16a, M16b                                             | unit + integration   |
| 17 FLAGGED counted as CONFIRMED              | M17a, M17b                                             | unit                 |
| 18 snapshot split                            | M18a (READ COMMITTED), M18b (facts outside T1)         | integration          |
| 19 audit failure ignored                     | M19                                                    | integration          |
| 20 T2 recheck removed                        | M20                                                    | integration          |
| 21 assignment start-date check removed       | M21                                                    | integration          |
| 22 supervision begun after the date accepted | M22                                                    | integration          |
| 23 frozen program check removed              | M23                                                    | unit                 |
| 24 existence disclosed (403 or another body) | M24a–c                                                 | integration          |
| CANCELLED assignment valid (confirmation 4)  | M25                                                    | integration          |
| Review fixes                                 | M26 (H1), M27 (M1), M28a–c (M2), M29 (L1), M08e–f (L2) | unit / integration   |

## 5. Deterministic races and acceptance (integration spec, 23 tests)

These tests cover:

- **T1 snapshot barrier:** a request committed during the read is not mixed into it.
- **Locking:** the read takes no Person lock (the row is held FOR UPDATE).
- **Revocation during T2:** revoking every grant (ORGANIZATION route) while T2 waits for the lock gives a 404 with no audit. So does revoking one program grant (SCOPED route), which leaves a D+1 overnight piece uncovered.
- **Audit failure:** a failing audit write (trigger) gives a 503 with no data.
- **Revoked grant on the next read:** 403.
- **Authorization:** OD-1 (ended assignment, later start), CANCELLED, OD-5 (transfer day, including a reader of both programs), OD-2 (supervision on the date).
- **Disclosure and audit:**
  - identical 404 bodies, decided in T1 before any fact is read and never reaching T2;
  - 403 before the existence check;
  - SELF and `/me`;
  - `read_minors` and minimal audit metadata.
- **Derivation states:** NONE, PHYSICAL_ONLY, pending, stale FULL; OD-7 on an UNDERIVABLE day.
- **Dates:** overnight; the aggregate is withheld while an earlier crossing owner day is UNDERIVABLE.

## 6. Not run, or not claimed

- **Production migrations, deployment, GitHub Actions:** not run (not authorized).
- **Backup rehearsal and migration upgrade:** not re-run (no migration in this batch).
- **Presence performance:** not passed in this environment (§3).
