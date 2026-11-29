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
