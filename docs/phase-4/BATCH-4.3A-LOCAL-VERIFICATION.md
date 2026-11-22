# Phase 4, Batch 4.3A — Local Verification

**Final executable commit:** `1f9a4cbccdb9b4247ad34c15574b9dde3a0a5801` (later commits change documentation only).
**Baseline:** `main` `91a436b208d4e3b8fcfd126f24f8f55b8fea8a52`.
**Environment:** local container; PostgreSQL 17 (Docker), Node 24, pnpm; synthetic data only. Every run recreates `iok_hrms_test` and the E2E database; integration, migration, race and performance specs that need isolation create and drop their own scratch databases. GitHub Actions were not triggered (Owner restriction; commits carry `[skip ci]`).

## 1. Final full verification (`1f9a4cb`, clean tree)

| #   | Check                                  | Result | Detail                                       |
| --- | -------------------------------------- | ------ | -------------------------------------------- |
| 01  | `pnpm format:check`                    | Pass   |                                              |
| 02  | `pnpm lint`                            | Pass   |                                              |
| 03  | `pnpm typecheck`                       | Pass   |                                              |
| 04  | `pnpm test` (unit)                     | Pass   | api 562, web 137, contracts 164              |
| 05  | `prisma validate`                      | Pass   |                                              |
| 06  | Fresh test database                    | Pass   |                                              |
| 07  | `prisma migrate deploy`                | Pass   | includes `20261128120000_attendance_capture` |
| 08  | `pnpm db:drift`                        | Pass   | no difference                                |
| 09  | `prisma migrate status`                | Pass   | up to date                                   |
| 10  | `pnpm test:integration`                | Pass   | 1,393 / 1,393 (112 files)                    |
| 10b | `pnpm test:perf:smoke`                 | Pass   | 14 / 14                                      |
| 11  | `pnpm build`                           | Pass   |                                              |
| 12  | Browser (Playwright) E2E, first pass   | Pass   | 159 / 159                                    |
| 12b | Browser E2E, second pass               | Pass   | 159 / 159                                    |
| 13  | `pnpm audit --prod --audit-level high` | Pass   | no known vulnerabilities                     |
| 13b | `pnpm audit --audit-level high` (full) | Pass   | no known vulnerabilities                     |
| 14  | Secret scan (gitleaks, full history)   | Pass   | 426 commits, no leaks                        |
| 15  | Backup and restore rehearsal           | Pass   | restored database up to date                 |
| 16  | S31 full-volume gate (`test:perf:s31`) | Pass   | 10 / 10                                      |
| 17  | Kiosk performance (4.2)                | Pass   | identify sequential and burst within target  |
| 18  | Capture performance (4.3A)             | Pass   | 3 / 3; see §2                                |

## 2. Capture performance (final run)

| Measurement                           | p50     | p95      | max      | Target                 |
| ------------------------------------- | ------- | -------- | -------- | ---------------------- |
| `POST /kiosk/actions` CLOCK_IN        | 15.4 ms | 23.8 ms  | 25.4 ms  | ≤ 150 / 400 ms         |
| BREAK_START                           | 14.4 ms | 21.1 ms  | 21.7 ms  | ≤ 150 / 400 ms         |
| BREAK_END                             | 14.4 ms | 18.5 ms  | 21.6 ms  | ≤ 150 / 400 ms         |
| CLOCK_OUT                             | 14.5 ms | 19.1 ms  | 21.5 ms  | ≤ 150 / 400 ms         |
| Replay (stored response)              | 5.3 ms  | 6.6 ms   | 7.0 ms   | —                      |
| Burst: each of 10 concurrent CLOCK_IN | 94.8 ms | 129 ms   | 134 ms   | —                      |
| Burst: whole round of 10 (wall clock) | —       | 134.5 ms | 134.5 ms | all ≤ 1.5 s, none fail |
| Person-lock hold (lock → commit)      | 8.2 ms  | 13.0 ms  | 21.0 ms  | ≤ 15 ms p95            |

Thresholds are unchanged. The Person-lock hold is measured from outside (an upper bound); production hardware is not represented (R-4.3A-4).

## 3. Earlier runs, failures and corrective actions (recorded as they happened)

| Run | Commit    | Outcome                                                                                                                                                                                                                                                                                                                          | Action                                                                                                                                                                                                                                                                         |
| --- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A   | `6a56cf9` | Format failed (6 documentation files). **Interrupted** by me after check 09 because review fixes were pending                                                                                                                                                                                                                    | Documents formatted; fixes applied                                                                                                                                                                                                                                             |
| B   | `93db64a` | 17/18 pass. Integration 3 failed: A18 inventory (new tables), scheduling-migration exclusion inventory (2 new constraints), supervision P41 (`409`)                                                                                                                                                                              | A18 and exclusion inventories updated after inspecting the exact objects; P41 investigated: `POSSIBLE_DUPLICATE` from a synthetic-name collision in the shared database (fixture), not a supervision regression and not the lock changes; name suffix made collision-resistant |
| C   | `ad6ee09` | 16/18 pass. Integration 1 failed: `organization.int-spec.ts` audit details — a UUID tail redacted by the pre-existing card-number pattern (random UUID content; `redaction.ts` unchanged since baseline). Capture perf failed: Person-lock hold p95 17.2 ms > 15 ms (the review M1 ordering query had added work under the lock) | Redaction issue reported, not fixed (unrelated, R-4.3A-11). Lock hold shortened (time zone and session rules read before the lock; ordering check folded into the event insert); 4 perf runs p95 9.8–13.9 ms; midnight barrier test added                                      |
| D   | `1f9a4cb` | **18/18 pass** (this record, §1)                                                                                                                                                                                                                                                                                                 | —                                                                                                                                                                                                                                                                              |

Individual re-runs after each correction (before run D): `phase2-acceptance` 12/12, `scheduling-migration` 3/3, `supervision` 22/22 (twice), `attendance-capture` 32/32, `attendance-capture-concurrency` 13/13, `kiosk-authentication` 44/44, `kiosk-concurrency` 11/11, `attendance-capture-migration` 1/1.

**Other operational notes:** the Docker daemon stopped twice during the batch (stale containerd pid file); it was restarted and the affected runs were repeated from scratch.

## 3. Mutation testing

Runner: `/tmp/claude-0/31a/mut43/run.py` (local tooling, not committed). Each mutant is one exact source replacement, applied, tested against the named specs (`cap` = `attendance-capture.int-spec.ts`, `race` = `attendance-capture-concurrency.int-spec.ts`), then reverted. **Behavioural** kills mean a test assertion about the API outcome or stored state failed. **Constraint** kills mean the database guard (CHECK, trigger, unique or exclusion constraint) refused the write and surfaced as an unexpected `500`/`409`; the service-level control is then defence in depth behind the database.

| Id   | Mutant                                                                     | Result                                                               | Kill type                                                                                                   |
| ---- | -------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| M01  | Duplicate clock-in permitted                                               | Killed (cap, 3 tests)                                                | Constraint (unique open session → 500)                                                                      |
| M02  | Person lock omitted                                                        | Killed (race, 2 tests)                                               | Constraint (unique open session / exclusion)                                                                |
| M03  | Device lock omitted                                                        | Killed (cap)                                                         | Behavioural (suspended device not refused)                                                                  |
| M04  | Token device binding dropped at the Person read                            | Survived                                                             | **Equivalent:** token hashes are unique, and `validateInteraction` re-checks device binding on the same row |
| M05  | Body (idempotency key) not signed                                          | Killed (cap, 27 tests)                                               | Behavioural (signature mismatch)                                                                            |
| M06  | Token identity not part of the request fingerprint                         | Killed (cap)                                                         | Behavioural (replay under another token)                                                                    |
| M07  | Replay disabled                                                            | Killed (cap, 3 tests)                                                | Constraint (unique key → 409 instead of replay)                                                             |
| M08  | Session maximum ignored for clock-out                                      | Killed (cap)                                                         | Behavioural (state and `SESSION_MAX_EXCEEDED`)                                                              |
| M09  | Abandoned horizon = now (not min)                                          | Killed (cap)                                                         | Constraint (horizon never extends → 500)                                                                    |
| M10  | Wrong initial horizon                                                      | Killed (cap, 24 tests)                                               | Constraint (insert guard → 500)                                                                             |
| M11  | Old session left OPEN on start-new (overlap)                               | Killed (cap, 2 tests)                                                | Constraint (unique open / exclusion → 500)                                                                  |
| M12  | Break opened twice                                                         | Killed (cap)                                                         | Constraint (unique open break → 500)                                                                        |
| M13  | `BREAK_END_MISSING` omitted on clock-out                                   | Killed (cap)                                                         | Behavioural                                                                                                 |
| M14  | Stale session closed instead of UNRESOLVED                                 | Killed (cap, 2 tests)                                                | Constraint (CLOSED needs a CLOCK_OUT → 500)                                                                 |
| M15  | `MISSING_CLOCK_OUT` omitted                                                | Killed (cap, 2 tests)                                                | Behavioural (and invariant T5)                                                                              |
| M16  | Client time used as the occurred instant                                   | Killed (cap)                                                         | Constraint (KIOSK `occurred_at = received_at`)                                                              |
| M17  | Declaration not validated                                                  | Killed (cap)                                                         | Constraint (declared assignment trigger → 500)                                                              |
| M18  | `NETWORK_UNEXPECTED` omitted                                               | Killed (cap)                                                         | Behavioural                                                                                                 |
| M19  | Recompute request omitted                                                  | Killed (cap, 4 tests)                                                | Behavioural (and invariant T1)                                                                              |
| M20  | Token action not consumed                                                  | Killed (cap, 4 tests)                                                | Behavioural                                                                                                 |
| M21  | Overnight session not stale                                                | Killed (cap, 3 tests)                                                | Behavioural                                                                                                 |
| M22  | Expired key replayed                                                       | Survived first run → test added → **Killed** (N07)                   | Behavioural                                                                                                 |
| M23  | `Idempotency-Key` header accepted                                          | Killed (cap)                                                         | Behavioural                                                                                                 |
| M24  | Eligibility ignored on clock-in                                            | Killed (cap)                                                         | Behavioural                                                                                                 |
| M25  | Device action category ignored                                             | Killed (cap)                                                         | Behavioural                                                                                                 |
| M26  | `LONG_SESSION` omitted                                                     | Killed (cap, 2 tests)                                                | Behavioural                                                                                                 |
| M27  | Token Person re-check removed                                              | Survived                                                             | **Equivalent:** the Person is read from the same token row that `validateInteraction` returns               |
| N01  | Review M1: instant read before the wait                                    | Killed (race, 2 tests)                                               | Behavioural                                                                                                 |
| N02  | Review M1: ordering guard removed                                          | Survived first run → test added → **Killed**                         | Behavioural (409 vs constraint 500)                                                                         |
| N03  | Review M2: capture Person lock back to `FOR UPDATE`                        | Killed (race)                                                        | Behavioural (identification blocked)                                                                        |
| N04  | Review M3: abandoned open break not flagged                                | Killed (cap)                                                         | Behavioural                                                                                                 |
| N05  | Review L1: break may start at the horizon                                  | Killed (cap)                                                         | Behavioural                                                                                                 |
| N06  | Review L5: ended declaration blocks closing                                | Killed (cap)                                                         | Behavioural                                                                                                 |
| N02b | Review M1: ordering guard removed (after folding it into the event insert) | Killed (cap)                                                         | Behavioural                                                                                                 |
| N10  | Prefetched session rules reused across a date change                       | Survived first run → midnight barrier test added → **Killed** (race) | Behavioural                                                                                                 |
| N08  | Re-review: identity administration Person `FOR UPDATE`                     | Killed (race)                                                        | Behavioural (deadlock barrier)                                                                              |
| N09  | Re-review L3: cancelled declaration accepted on closing                    | **Survived**                                                         | Not equivalent: no test cancels an assignment during an open session (Low; recorded)                        |

Totals: 37 mutants: 34 killed (24 behavioural, 10 constraint-backed), 2 equivalent (M04, M27), 1 surviving non-equivalent (N09, Low, open finding R-4.3A-9). M22, N02 and N10 survived their first run and were killed after the missing tests were added.
