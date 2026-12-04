# Kiosk Capture Performance Remediation — Local Verification

**Branch:** `feature/phase-4-kiosk-capture-performance`, started from approved `main` `2d23134`.

**Commits:**

| Commit               | What it is    |
| -------------------- | ------------- |
| `7e3b15c`            | O1            |
| `34c73d9`            | O2            |
| `c8f7284`, `ea43cb0` | tests         |
| `1218d5e`, `de7cca5` | review fixes  |
| `1caec33` and later  | documentation |

**Environment:**

- this session's shared cloud container: 4 vCPU Intel Xeon, 15 GB RAM;
- PostgreSQL 17.11 in Docker on the same host; Node 24.22.1.

**This is neither R1 nor R2.** Every measurement below is diagnostic only. It does not show R1 or R2 acceptance.

**Thresholds and workloads:** unchanged. Every run is kept, including the slow ones. A CPU calibration (`cpubench_ms`, lower is faster) was recorded per run for diagnosis only.

## 1. Presence gates

The presence spec was run 10 times for each variant, interleaved (main, O1, O2 only, O1+O2 in each round):

- **main** `2d23134`;
- **O1** `7e3b15c`;
- **O2 only:** `34c73d9` with the O1 argument removed, for measurement only and never committed;
- **O1+O2:** `ea43cb0`. Later commits change only comments and tests.

**Lock-hold p95 per run (gate ≤ 15 ms):**

| Variant | Runs 1–10 (ms)                                              | Pass      | Median |
| ------- | ----------------------------------------------------------- | --------- | ------ |
| main    | 13.2, 13.0, 18.5, 18.4, 24.1, 12.3, 12.3, 15.0†, 11.3, 12.3 | 6/10      | 13.1   |
| O1      | 14.3, 12.3, 15.0†, 13.5, 14.2, 8.8, 10.4, 12.2, 10.3, 9.2   | 9/10      | 12.2   |
| O2 only | 12.2, 12.6, 14.3, 11.9, 10.1, 9.7, 8.2, 10.1, 14.1, 10.4    | **10/10** | 11.2   |
| O1+O2   | 15.8, 12.5, 10.2, 13.9, 16.9, 9.9, 7.8, 8.3, 7.5, 10.6      | 8/10      | 10.4   |

† 15.0 is a rounded value; the measured p95 was just above 15 ms, so the run failed.

**Presence consumer per run (gate ≥ 50 Person-days/s):**

| Variant | Runs 1–10                              | Pass |
| ------- | -------------------------------------- | ---- |
| main    | 37, 53, 38, 40, 39, 54, 52, 48, 51, 54 | 5/10 |
| O1      | 39, 38, 36, 35, 39, 55, 52, 52, 49, 46 | 3/10 |
| O2 only | 39, 38, 38, 37, 45, 55, 45, 52, 37, 46 | 2/10 |
| O1+O2   | 36, 46, 41, 37, 36, 52, 50, 53, 51, 48 | 4/10 |

The consumer path is not changed by O1. O2 changes only the shared `forPerson` structure, whose output is proven equal to main's (§3). Within each round, variants rise and fall together (rounds 6–8 are fast for all of them, rounds 1–5 slow). The paired difference between O1+O2 and main averages −1.6 Person-days/s, within the round-to-round spread. **The consumer gate fails on main in this container too.**

**Other presence checks:**

- Capture and identification targets passed in every run of every variant.
- **The 400-Person publication race in the existing spec** (`attendance-presence-performance.perf-spec.ts`, "behind a 400-Person publication") failed once on O1 (run 9) and once on O1+O2 (run 2) with `409 WARNINGS_UNACKNOWLEDGED`:
  - The spec started the publication and the capture at the same moment, and assumed the publication took the Person lock first.
  - When the capture committed first, the publication was refused by design: this is the Batch 4.5B-1 evidence warning, which race R3 asserts.
  - **Recorded as test nondeterminism, not an application regression.**
  - Corrected by Owner decision 1 (§1a). These two failed runs are kept above as measured.

## 1a. Deterministic publication-race test (Owner decision 1; `969fdcb`, test-only)

**Publication-first.** A test barrier holds the Person row while the 400-Person publication is sent. The test observes it waiting in `pg_stat_activity`, sends the capture, observes it queued, then releases the barrier. PostgreSQL grants the row lock in arrival order, so the publication commits first and the capture follows.

**Kept unchanged:**

- the workload (400 re-timed duties);
- the thresholds;
- every assertion (publication 201 within 5 s, capture 201);
- the lock-hold test.

Timing still starts when the publication is sent, so the short barrier hold is included, never excluded. There are no sleeps, retries or suppressed errors.

**Capture-first (new test).** The same barrier is used in the opposite order. The capture is 201. The publication is `409 WARNINGS_UNACKNOWLEDGED` with `ATTENDANCE_EVIDENCE_AFFECTED` naming the duty, and the duty keeps its earlier published interval.

**Results:** both tests passed in all 21 runs of the corrected spec. That is 1 validation run plus the 20 runs of §1b.

## 1b. O2 only versus O1+O2, controlled (final head `969fdcb`)

Both variants run the same commit and the same spec. The only difference is that O2 only removes the O1 argument for measurement; that edit is never committed. The rounds are interleaved, 10 each.

| Round                       | 1    | 2    | 3    | 4    | 5    | 6    | 7    | 8   | 9    | 10   | Lock-hold pass | Median |
| --------------------------- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | --- | ---- | ---- | -------------- | ------ |
| O2 only, lock-hold p95 (ms) | 21.0 | 15.3 | 9.7  | 16.1 | 11.0 | 13.8 | 12.5 | 8.1 | 10.5 | 10.8 | 7/10           | 11.8   |
| O1+O2, lock-hold p95 (ms)   | 11.6 | 9.8  | 15.3 | 9.7  | 13.7 | 9.8  | 13.5 | 8.1 | 10.0 | 10.5 | **9/10**       | 10.3   |
| O2 only, consumer           | 31   | 35   | 44   | 34   | 46   | 41   | 43   | 52  | 53   | 51   | 3/10           |        |
| O1+O2, consumer             | 45   | 50   | 35   | 51   | 38   | 45   | 38   | 53  | 48   | 45   | 3/10           |        |

**Paired difference (O1+O2 minus O2 only):**

- lock-hold p95: mean −1.7 ms, median −0.4 ms; O1+O2 is lower in 6 of 10 rounds;
- p50: mean −1.3 ms.

**Reading:** the direction favours O1, as one fewer statement under the lock predicts. The size is within this container's round-to-round spread (−9.4 to +5.6 ms).

**Across both series** (§1 and §1b, 20 runs each), lock-hold passes:

| Variant | §1    | §1b  | Total |
| ------- | ----- | ---- | ----- |
| O2 only | 10/10 | 7/10 | 17/20 |
| O1+O2   | 8/10  | 9/10 | 17/20 |

The uncontrolled §1 result (O2 only 10/10) is not repeated under control.

**Recommendation:** keep O1. It is proven equivalent and reviewed, it removes a statement from the lock window, and the controlled comparison shows no harm, with a small but not significant benefit. Neither variant reaches 10/10 in this container.

## 2. Derivation gates

The derivation spec was run 10 times for each commit, interleaved: main `2d23134` and the final `de7cca5`.

| Commit | Full derivation, runs 1–10 (≥ 50)      | Backlog recovery, runs 1–10 (≥ 50)     | Both gates passed |
| ------ | -------------------------------------- | -------------------------------------- | ----------------- |
| main   | 35, 36, 55, 35, 39, 38, 56, 55, 57, 58 | 36, 35, 54, 37, 53, 38, 54, 55, 55, 54 | 5/10              |
| O1+O2  | 44, 43, 52, 38, 40, 38, 56, 56, 55, 53 | 47, 44, 54, 38, 41, 41, 58, 58, 57, 58 | 5/10              |

There is no regression; both commits are limited by the same container load.

## 3. Equivalence, races and mutations

**Differential sweep.** The reference is `main`'s `presenceResponsibility`. Its schedule read is a frozen, verbatim copy of `main`'s `forPerson` and `publishedProjection` (`test/support/frozen-main-schedule.ts`).

For every (Person, occurrence) pair, the sweep checks:

- the new path, with the reused organization row and without it, equals the reference;
- `forOccurrence` equals the frozen `forPerson` for the occurrence;
- the refactored shared `forPerson` equals the frozen copy.

| Suite                     | Pairs | Eligible (ORIGINAL / COVERAGE) | Slots | Multi-segment | Overnight |
| ------------------------- | ----- | ------------------------------ | ----- | ------------- | --------- |
| presence                  | 62    | 30 (26 / 4)                    | 6     | 0             | 0         |
| presence races            | 47    | 23 (19 / 4)                    | 2     | 0             | 0         |
| kiosk-capture-performance | 26    | 11 (8 / 3)                     | 0     | 1             | 1         |

**Targeted states.** These are listed in KIOSK-PERF-NOTES §3.

**Races, deterministic, both commit orders:**

- a substitute confirming versus publication of their coverage;
- a holder confirming versus publication of a mid-duty release.

Both are stable over three consecutive runs. The existing races R1–R17 pass.

**Mutation testing** (`kiosk-capture-performance.int-spec.ts`):

| #   | Mutant                                   | Result                                                     |
| --- | ---------------------------------------- | ---------------------------------------------------------- |
| K1  | draft revision instead of published      | killed (after adding an unpublished label edit)            |
| K2  | working release state                    | killed                                                     |
| K3  | working coverage status                  | killed (after adding published coverage released in draft) |
| K4  | holder row for any Person                | killed                                                     |
| K5  | another substitute's coverage attributed | killed                                                     |
| K6  | attribution date from the UTC start      | killed                                                     |
| K7  | substitute position not joined           | killed                                                     |
| K8  | non-live occurrences read                | killed (after asserting `forOccurrence` returns null)      |
| K9  | O1 organization id lost                  | killed                                                     |
| K10 | O1 wrong time zone                       | **survived** — see below                                   |
| K11 | O1 row not passed                        | survived by design — see below                             |
| K12 | shared projection: releases not per duty | killed (after the refactor guard against the frozen copy)  |
| K13 | `coverSought` set in `forOccurrence`     | killed                                                     |

- **K10:** the time zone acts only through context-interval date spans. A fixture would need an assignment context change near local midnight, which the API cannot create in this suite. Recorded as residual KP-L2.
- **K11:** the function falls back to reading the same row, so the result is identical. Only the performance changes.

## 4. Full verification on `1512fd7` (final source and tests; fresh databases)

| Step                                                                                     | Result                                                                                  |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Format check (`prettier --check .`)                                                      | Pass. The documentation-only Prettier issue from the earlier run on `de7cca5` is fixed. |
| Lint (`eslint . --max-warnings=0`)                                                       | Pass                                                                                    |
| Typecheck                                                                                | Pass                                                                                    |
| Unit                                                                                     | Pass: API 593 / 593 (59 files), web 137 / 137                                           |
| `prisma validate`, fresh test and E2E databases, migrate deploy, redeploy, drift, status | Pass                                                                                    |
| Integration (fresh database)                                                             | Pass: 1,533 / 1,533 (123 files)                                                         |
| Build                                                                                    | Pass                                                                                    |
| Browser E2E, twice                                                                       | Pass: 159 / 159, 159 / 159                                                              |
| Scheduling performance smoke                                                             | Pass                                                                                    |
| Derivation performance (single run)                                                      | Pass: full 51, backlog 54                                                               |
| Kiosk, capture, jobs performance                                                         | Pass                                                                                    |
| Presence performance (single run)                                                        | Pass, 6 / 6: lock-hold p95 9.7 ms, consumer 50, both publication-race tests             |
| S31 full volume                                                                          | Pass, 10 / 10                                                                           |
| gitleaks (full history)                                                                  | Pass: 535 commits, no leaks                                                             |
| `pnpm audit --prod`                                                                      | **Fail: 1 critical** (see below)                                                        |
| Lockfile and `package.json`                                                              | Unchanged from main                                                                     |

The single passing performance runs in this verification do not change the 10-run results in §1–§2.

**The audit finding is pre-existing and not caused by this branch:**

- **Advisory:** GHSA-ghv9-86vm-4v8m, `cross-spawn` from 7.0.0 to before 7.1.0, command injection on Windows when spawning batch files.
- **Path:** `@prisma/client` → `prisma` → `@prisma/dev` → `foreground-child` → `cross-spawn`.
- The lockfile is identical to approved main, so main has the same finding. The advisory was published after main's last verification.
- The production API runs on Linux.
- A dependency upgrade is not authorized in this batch. Recorded as residual KP-R3 for an Owner decision.
