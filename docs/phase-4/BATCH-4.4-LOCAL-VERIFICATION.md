# Phase 4, Batch 4.4 — Local Verification

**Final executable commit:** `5ec047ee31d27aa7dfea11e21a576a4af943bd18` (later commits change documentation only).
**Baseline:** `main` `6c6e23b638ba5356432fe3affa127f3bfe695603` (tree `f5af328897ea690178709955fee16aadbd447de7`).
**Environment:** a local container with PostgreSQL 17 (Docker), Node 24 and pnpm; synthetic data only.

- **Databases:** the run recreated `iok_hrms_test` and the E2E database. Integration, migration, race and performance specs create and drop their own scratch databases.
- **CI:** GitHub Actions were not triggered (Owner restriction; commits carry `[skip ci]`).

## 1. Final full verification (run A, `5ec047e`, clean tree)

| #   | Check                                      | Result | Detail                                                                                                                                 |
| --- | ------------------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | `pnpm format:check`                        | Pass   |                                                                                                                                        |
| 02  | `pnpm lint`                                | Pass   |                                                                                                                                        |
| 03  | `pnpm typecheck`                           | Pass   |                                                                                                                                        |
| 04  | `pnpm test` (unit)                         | Pass   | api 562, web 137, contracts 164                                                                                                        |
| 05  | `prisma validate`                          | Pass   |                                                                                                                                        |
| 06  | Fresh test database                        | Pass   |                                                                                                                                        |
| 07  | `prisma migrate deploy` (fresh)            | Pass   | includes `20261201120000_presence_confirmations`                                                                                       |
| 07b | Upgrade from a populated 4.3B database     | Pass   | `attendance-presence-migration.int-spec.ts`: rows and unrelated guards unchanged; activation boundary; repeat deploy                   |
| 07c | Migration repeatability                    | Pass   | second deploy: "No pending migrations"                                                                                                 |
| 08  | `pnpm db:drift`                            | Pass   | no difference                                                                                                                          |
| 09  | `prisma migrate status`                    | Pass   | up to date                                                                                                                             |
| 10  | `pnpm test:integration`                    | Pass   | **1,467 passed, 0 failed, 0 skipped** (118 files). The time-of-day RM3-C test ran and passed (run outside the Toronto-midnight window) |
| 10b | `pnpm test:perf:smoke`                     | Pass   | 14 / 14                                                                                                                                |
| 11  | `pnpm build`                               | Pass   |                                                                                                                                        |
| 12  | Browser (Playwright) E2E, first pass       | Pass   | 159 / 159                                                                                                                              |
| 12b | Browser E2E, second pass                   | Pass   | 159 / 159                                                                                                                              |
| 13  | `pnpm audit --prod --audit-level high`     | Pass   | no known vulnerabilities                                                                                                               |
| 13b | `pnpm audit --audit-level high` (full)     | Pass   | no known vulnerabilities                                                                                                               |
| 14  | Secret scan (gitleaks, full history)       | Pass   | 456 commits, no leaks                                                                                                                  |
| 15  | Backup and restore rehearsal               | Pass   | restored database up to date                                                                                                           |
| 16  | S31 full-volume gate (`test:perf:s31`)     | Pass   | 10 / 10                                                                                                                                |
| 17  | Kiosk performance (4.2)                    | Pass   | 2 / 2                                                                                                                                  |
| 18  | Capture performance (4.3A)                 | Pass   | 3 / 3                                                                                                                                  |
| 19  | Administration and jobs performance (4.3B) | Pass   | 2 / 2                                                                                                                                  |
| 20  | Presence performance (4.4, new)            | Pass   | 5 / 5; see §2                                                                                                                          |

Check 10 includes the 4.4 specs:

- `attendance-presence` (19 acceptance tests);
- `attendance-presence-concurrency` (16 tests: races R1–R17, with R7 and R8 in one test);
- `attendance-presence-migration` (1 test);
- the updated `kiosk-authentication` (`presenceChoices` key), `attendance-administration` (new job name), `phase2-acceptance` A18 (`attendance_job_watermarks`) and `attendance-physical-jobs-migration` specs. The last now upgrades only through its own migration and then applies the later ones, because 4.4 deliberately adds a column to `attendance_exceptions` and replaces two guards that its byte-level comparison read.

No earlier assertion was weakened.

## 2. Performance (final run; thresholds unchanged)

| Measurement                                                                 | Result                            | Target                        |
| --------------------------------------------------------------------------- | --------------------------------- | ----------------------------- |
| Identify with one presence choice (n = 100)                                 | p50 28.1 ms, p95 36.4 ms          | ≤ 250 / 600 ms                |
| Identify, Person with six eligible occurrences (n = 30)                     | p50 30.3 ms, p95 39.3 ms          | ≤ 250 / 600 ms                |
| `PRESENCE_CONFIRM` capture (n = 200)                                        | p50 18.5 ms, p95 29.7 ms          | ≤ 150 / 400 ms                |
| Committed replay (n = 50)                                                   | p50 8.5 ms, p95 11.4 ms           | ≤ 400 ms                      |
| Person-lock hold, `PRESENCE_CONFIRM`                                        | p50 9.5 ms, p95 10.7 ms           | ≤ 15 ms p95                   |
| Physical consumer with presence reconciliation                              | 230 Person-days, 1,592 ms (144/s) | ≥ 50/s                        |
| Missing-confirmation detection, 400 responsibilities (175 prompts)          | 3,048 ms                          | ≤ 5 s                         |
| `PRESENCE_CONFIRM` while all jobs run                                       | p50 22.6 ms, p95 32.5 ms          | ≤ 150 / 400 ms                |
| Publication re-timing 400 Persons' duties / a confirmation queued behind it | 245 ms / 276 ms end to end        | publish ≤ 5 s (AT80 measured) |
| 4.3A capture (CLOCK_IN p95; lock hold p95)                                  | 23.1 ms; 8.3 ms                   | ≤ 400 ms; ≤ 15 ms             |
| 4.3B jobs (manual p95; recompute; detection of 400)                         | 19.4 ms; 365/s; 2,052 ms          | ≤ 400 ms; ≥ 50/s; ≤ 5 s       |
| 4.2 identify (sequential p95; burst p95)                                    | 24 ms; 155 ms                     | ≤ 600 ms                      |

**Performance changes made during development:**

- **Lock hold:** the first presence run measured a Person-lock hold of 15.7 ms at p95. A scheduled confirmation no longer reads current kiosk eligibility under the lock (its authority is the occurrence's historical policy), and it reuses the unchanged timed state, which brought the hold to about 11 ms.
- **Detection:** the first run took 5.9 s for 400 responsibilities. Candidates are now prefiltered against live confirmations, which brought it to about 3 s.

Production hardware is not represented (R-4.3A-4).

## 3. Deterministic races (`attendance-presence-concurrency.int-spec.ts`)

A raw connection holds the Person row `FOR UPDATE`. The competing requests are observed waiting in `pg_stat_activity` before it commits, so the order is fixed. Both orders are run where the outcome depends on order.

| Race                                                                              | Outcome                                                                                                   |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| R1 two kiosks, one occurrence                                                     | one event and confirmation; the other `409 ALREADY_CONFIRMED`                                             |
| R2 duplicate signed submission                                                    | one record; replay with `Idempotency-Replayed`; no extra action used                                      |
| R3 (AT52) confirmation vs re-timing publication, both orders                      | first: old revision recorded, exception after consumer; second: new revision, no exception                |
| R4 (AT26) confirmation vs published cancellation, both orders                     | first: kept + exception; second: `409 OCCURRENCE_NOT_ELIGIBLE`, no event                                  |
| R5 holder vs coverage publication, both orders                                    | first: ORIGINAL + exception; second: refused; the substitute then confirms COVERAGE                       |
| R6 JOINT co-holders together                                                      | both recorded, separate occurrences                                                                       |
| R7, R8 vs CLOCK_OUT and vs BREAK_END                                              | all succeed; session and break change only by timed actions                                               |
| R9 vs PIN reset, both orders                                                      | reset first: `401 INTERACTION_EXPIRED`, no event; capture first: recorded                                 |
| R10 vs device revocation                                                          | capture holding the device stands; after revocation nothing reaches capture                               |
| R11 vs assignment transfer, both orders                                           | eligibility decided under the Person lock (transfer to a TIMED program first: `403 ACTION_NOT_PERMITTED`) |
| R12 vs not-confirmed detection, both orders                                       | detection first: prompt + late FLAGGED referencing it; confirmation first: no prompt                      |
| R13 two detection instances                                                       | one prompt; watermark advanced once                                                                       |
| R14 vs physical processing of the same day                                        | the confirmation's generation stays pending, then is processed; `processed_at` null                       |
| R15 two late confirmations after a prompt                                         | one FLAGGED, one `409`; prompt stays OPEN                                                                 |
| R16 concurrent unscheduled                                                        | two separate FLAGGED records and exceptions, both DEVICE-audited; interaction limit of three              |
| R17 (review F1) substitute confirming while a publication relabels covered duties | both succeed (without the fix the publication is aborted by the lock cycle)                               |

**R11 limitation.** The race uses a transfer without published duties. The Phase 3 transition cut reads the database clock, and this suite's 2027 test clock is ahead of it, so a transfer with "started" duties cannot be exercised here. This is a test-environment artifact, not a 4.4 behaviour.

## 4. Mutation testing (final code)

28 mutants, each applied, run against the named specs and restored. **28 killed, 0 equivalent, 0 surviving.**

- **Behavioural:** an assertion failed.
- **Guard:** a database guard, constraint or index refused the mutated write, and the API returned 500.

| Id  | Mutation                                                    | Kill                                                                           |
| --- | ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| P01 | duplicate permitted (application check removed)             | behavioural (index backstop)                                                   |
| P02 | another Person's occurrence (holder's responsibility used)  | guard (event guard)                                                            |
| P03 | draft (working) state accepted                              | behavioural                                                                    |
| P04 | published cancellation ignored                              | behavioural                                                                    |
| P05 | EXPLORING / unpublished release moves the responsibility    | behavioural                                                                    |
| P06 | substitute recorded as ORIGINAL                             | guard (confirmation guard)                                                     |
| P07 | JOINT co-holder's confirmation satisfies the other          | behavioural                                                                    |
| P08 | out-of-window evidence refused                              | behavioural                                                                    |
| P09 | unscheduled auto-matched to nearest                         | behavioural                                                                    |
| P10 | `PRESENCE_OUTSIDE_WINDOW` missing                           | behavioural                                                                    |
| P11 | `UNSCHEDULED_PRESENCE` missing                              | behavioural                                                                    |
| P12 | timed session changed by presence                           | behavioural                                                                    |
| P13 | break closed by presence                                    | guard (break guard)                                                            |
| P14 | presence adds physical minutes                              | behavioural                                                                    |
| P15 | earlier revision stored                                     | behavioural                                                                    |
| P16 | Person lock omitted                                         | behavioural (race spec; 500s from the index)                                   |
| P17 | occurrence not in request fingerprint                       | behavioural                                                                    |
| P18 | replay creates another event                                | behavioural                                                                    |
| P19 | detection duplicates exceptions                             | behavioural (race spec; the acceptance spec's fixed clock reuses the same key) |
| P20 | detection flags a cancelled duty                            | behavioural                                                                    |
| P21 | no recompute request                                        | behavioural                                                                    |
| P22 | other Persons' responsibilities listed (privacy)            | behavioural                                                                    |
| P23 | event guard accepts another Person's occurrence (migration) | behavioural (DB test)                                                          |
| P24 | AI5 unique index removed (migration)                        | behavioural (DB test)                                                          |
| P25 | changed expectation not detected after capture              | behavioural                                                                    |
| P26 | publication writes no recompute request                     | behavioural                                                                    |
| P27 | confirmation Persons locked after the duties (review F1)    | behavioural (R17)                                                              |
| P28 | work location not in the expectation (review F2)            | behavioural                                                                    |

**Re-runs:**

- **P01–P26:** first run on the code at `557f9dd` (before the review fixes).
- **After the review fixes:** P04, P15, P20, P25, P26 re-run on `5ec047e` with the same result.
- **New for the review fixes:** P27 and P28.

## 5. Earlier runs, failures and corrective actions (as they happened)

| When                                                        | Outcome                                                                                                                                                                                            | Action                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| First presence acceptance run                               | 12 of 17 failed: test-design issues (revision numbers after the draft-to-published bump, interaction expiry across clock jumps, one interaction per kiosk, cancellation category, window instants) | Tests corrected; no product change                                            |
| Regression run of existing specs                            | `kiosk-authentication` and `attendance-administration` failed on exact key and job lists                                                                                                           | Lists extended for the additive contract (`presenceChoices`, new job)         |
| `phase2-acceptance` A18                                     | Flagged `attendance_job_watermarks`                                                                                                                                                                | Added to the authorized list with a comment                                   |
| `attendance-physical-jobs-migration`                        | Its byte comparison saw the 4.4 column and replaced guard                                                                                                                                          | Upgrade under test stops at its own migration, then later migrations apply    |
| First race run                                              | 6 of 15 failed: test design, plus one 500 from the Phase 3 transition cut under a future test clock (R11)                                                                                          | R11 redesigned (§3); others corrected                                         |
| First presence performance run                              | Lock hold p95 15.7 ms, detection 5.9 s                                                                                                                                                             | Code optimized (§2); thresholds unchanged                                     |
| Discard path review (implementer)                           | A no-op republication would have raised `SCHEDULE_CHANGED_AFTER_CAPTURE` (revision-based fingerprint)                                                                                              | Fingerprint made substance-based; test shown to fail with the old fingerprint |
| Independent review F1                                       | Lock cycle risk                                                                                                                                                                                    | Fixed; R17 fails without the fix (`409` from the aborted publication)         |
| Pre-review full integration run (mixed code; informational) | 1,466 / 1,466                                                                                                                                                                                      | —                                                                             |
| Run A (`5ec047e`)                                           | **25 / 25 checks pass**                                                                                                                                                                            | —                                                                             |

**Development databases.** Fingerprint version 1 changed during development (before `bd2ed2f`). No released data exists. Scratch or development databases holding confirmations from earlier commits would reconcile as changed (review RR-R4).
