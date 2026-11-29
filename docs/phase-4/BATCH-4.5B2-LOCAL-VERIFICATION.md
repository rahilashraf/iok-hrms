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
