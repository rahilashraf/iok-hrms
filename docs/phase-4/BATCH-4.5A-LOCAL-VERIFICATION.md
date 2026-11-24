# Phase 4, Batch 4.5A — Local Verification

**Final executable commit:** `a17c01def8525c2f3fc42e58e9ccd74f426a1751` (later commits change documentation only).
**Baseline:** `main` `b31e6987aea71b02de2d138bcfe8dc1b986febf4` (tree `1e3394cb19d5fee5968e1f1e8e1f3f7a1fd0a044`).
**Environment:** a local container with PostgreSQL 17 (Docker), Node 24 and pnpm; synthetic data only.

- **Databases:** the runs recreated `iok_hrms_test` and the E2E database. Integration, migration, race and performance specs create and drop their own scratch databases.
- **CI:** GitHub Actions were not triggered (Owner restriction; commits carry `[skip ci]`).

## 1. Final full verification

Run A covered every stage on `caf2f14`. Its integration stage failed one test: Phase 2 A18, the allowlist of approved attendance tables, did not yet name the two new tables. The fix (`a17c01d`) changes that one test file only. Run B repeated, on `a17c01d`, every stage the change could affect.

**Stages run on `a17c01d` (run B):**

| #   | Check                           | Result | Detail                                                                                        |
| --- | ------------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| 01  | `pnpm format:check`             | Pass   |                                                                                               |
| 02  | `pnpm lint`                     | Pass   |                                                                                               |
| 03  | `pnpm typecheck`                | Pass   |                                                                                               |
| 04  | `pnpm test` (unit)              | Pass   | api 585, web 137, contracts 164                                                               |
| 06  | Fresh test database             | Pass   |                                                                                               |
| 07  | `prisma migrate deploy` (fresh) | Pass   | includes `20261202120000_attendance_derivation_enums`, `20261202130000_attendance_derivation` |
| 07c | Migration repeatability         | Pass   | second deploy: "No pending migrations"                                                        |
| 08  | `pnpm db:drift`                 | Pass   | no difference                                                                                 |
| 09  | `prisma migrate status`         | Pass   | up to date                                                                                    |
| 10  | `pnpm test:integration`         | Pass   | **1,494 passed, 0 failed, 0 skipped** (120 files)                                             |
| 15  | Backup and restore rehearsal    | Pass   | restored database up to date (PostgreSQL 17 client)                                           |

**Stages run only on `caf2f14` (run A; unaffected by the test-only change):**

| #   | Check                                      | Result | Detail                                                                |
| --- | ------------------------------------------ | ------ | --------------------------------------------------------------------- |
| 05  | `prisma validate`                          | Pass   |                                                                       |
| 07b | Upgrade from a populated 4.4 database      | Pass   | `attendance-derivation-migration.int-spec.ts` (also part of check 10) |
| 10b | `pnpm test:perf:smoke`                     | Pass   | 14 / 14                                                               |
| 11  | `pnpm build`                               | Pass   |                                                                       |
| 12  | Browser (Playwright) E2E, first pass       | Pass   | 159 / 159                                                             |
| 12b | Browser E2E, second pass                   | Pass   | 159 / 159                                                             |
| 13  | `pnpm audit --prod --audit-level high`     | Pass   | no known vulnerabilities                                              |
| 13b | `pnpm audit --audit-level high` (full)     | Pass   | no known vulnerabilities                                              |
| 14  | Secret scan (gitleaks, full history)       | Pass   | 468 commits, no leaks                                                 |
| 16  | S31 full-volume gate (`test:perf:s31`)     | Pass   | 10 / 10                                                               |
| 17  | Kiosk performance (4.2)                    | Pass   | 2 / 2                                                                 |
| 18  | Capture performance (4.3A)                 | Pass   | 3 / 3                                                                 |
| 19  | Administration and jobs performance (4.3B) | Pass   | 2 / 2                                                                 |
| 20  | Presence performance (4.4)                 | Pass   | 5 / 5                                                                 |
| 21  | Derivation performance (4.5A, new)         | Pass   | 2 / 2; see §2                                                         |

**Repeated or failed runs, all recorded:**

- **Run A, check 10:** Phase 2 A18 failed as described above. Fixed in `a17c01d`.
- **Run A, check 15:** invoked without its source-database argument. Re-run in run B with the argument and the PostgreSQL 17 client, as in 4.4.
- **Interim run on `a17c01d`, before the fresh database:** check 10 failed three Phase 2 people tests (`409` duplicates). Those specs use the shared test database, which that run had not recreated. Run B (fresh database) passed all 1,494 tests.
- **A run on the earlier commit `490903c`:** stopped at check 01 because new files were not formatted. Formatting and three lint findings were fixed in `caf2f14`.

**Check 10 includes the 4.5A specs:**

- `attendance-derivation` (26 tests: acceptance and the race barriers);
- `attendance-derivation-migration` (1 test).

**Specs updated for the approved semantic change:** the 4.3B/4.4 specs that asserted "`processed_at` is never set" (BATCH-4.5A-NOTES §10). These are `attendance-administration` (3 tests), `attendance-administration-concurrency` (6/8 and 7), `attendance-presence` (AT22), `attendance-presence-concurrency` (R14), the 4.4 migration test (it now deploys through its own migration first) and Phase 2 A18 (allowlist). No earlier assertion of an unchanged rule was weakened.

## 2. Performance (run A; thresholds unchanged)

| Measurement                                                       | Result                                   | Target             |
| ----------------------------------------------------------------- | ---------------------------------------- | ------------------ |
| Full derivation, School/Hifdh shape with a break, 200 Person-days | 3,633 ms (55/s)                          | ≥ 50/s             |
| Per-Person-day derivation (Person lock held)                      | p50 16.9 ms, p95 23.1 ms                 | measured           |
| Backlog recovery after an expired lease, 200 Person-days          | 3,803 ms (53/s)                          | ≥ 50/s             |
| Kiosk `CLOCK_IN` while the consumer derives                       | p50 19.9 ms, p95 28.3 ms                 | ≤ 150 / 400 ms     |
| 4.3B jobs: physical-only shape, 400 Person-days                   | 77/s                                     | ≥ 50/s             |
| 4.4 consumer with presence reconciliation, 230 Person-days        | 4,420 ms (52/s; was 144/s physical-only) | ≥ 50/s             |
| 4.3A capture CLOCK_IN p95; Person-lock hold p95                   | 28.8 ms; 14.5 ms                         | ≤ 400 ms; ≤ 15 ms  |
| 4.4 PRESENCE_CONFIRM p95; lock hold p95; detection of 400         | 24.8 ms; 14.3 ms; 2,727 ms               | ≤ 400; ≤ 15; ≤ 5 s |
| Publication of 400 re-timed duties / a confirmation racing it     | 277 ms / 318 ms                          | publish ≤ 5 s      |
| 4.2 identify (sequential p95; burst p95)                          | 39 ms; 218 ms                            | ≤ 600 ms           |
| S31 full-volume gate                                              | 10 / 10                                  | Phase 3 thresholds |

**Performance changes made during development:**

- **First measurement:** 36–40 Person-days/s.
- **Read changes:** one `forPerson` read per window (with the internal `overlaps: false, coverSought: false` options), sessions and breaks in one statement, the day states, assignment-days and presence flags in one statement, and presence reconciliation only for dates that have confirmations.
- **Write changes:** set-based writes for allocations, assignment-days and segment supersession; the physical projection computed from the rows already read and written in the same upsert; the consistency check folded into the acknowledgement.
- **Result:** 55–60/s. The review's input watermark (F3) later added two statements per window.

The margin over 50/s is small on this container (R-4.5A-7). Production hardware is not represented.

## 3. Deterministic races (`attendance-derivation.int-spec.ts`, races block, and the updated 4.3B/4.4 specs)

A raw connection holds the Person row `FOR UPDATE`. The competing requests are observed waiting in `pg_stat_activity` before it commits, so the order is fixed. Where the outcome depends on order, both orders are run.

| Race                                                                 | Outcome                                                                                                                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture versus consumer, both orders (4.3B 6/8, updated)             | Capture first: one request, derived FULL. Consumer first: its request acknowledged PROVISIONAL; the clock-out opened a new pending request, derived FULL next. |
| Two workers on one Person-day (4.3B 7, updated)                      | Serialized; acknowledged once.                                                                                                                                 |
| Two workers on neighbouring windows of an overnight session          | Serialized; the first window acknowledges both requests; each allocation written once; invariants empty.                                                       |
| Break evidence versus derivation, both orders                        | Never hidden: consumer first leaves a new pending request; evidence first is derived.                                                                          |
| Overlap revocation versus derivation, both orders                    | Serialized on the Person; no deadlock. The derivation reflects exactly what committed before it (the recompute trigger is 4.5B).                               |
| Publication versus derivation of the same Person, both orders        | Serialized; both succeed; the day stays FULL.                                                                                                                  |
| Presence confirmation during processing (4.4 R14, updated)           | The processed request is final; the confirmation opened a new pending request, derived next.                                                                   |
| Worker claimed and stopped                                           | The lease blocks others until it expires; then derived; the stopped worker later finds nothing to acknowledge.                                                 |
| A transient failure before the acknowledgement (AT76)                | Rollback; physical-only fallback (PHYSICAL_ONLY, values null, allocations withdrawn); retry derives FULL.                                                      |
| An unserialized input committed while the window is read (review F3) | `DERIVATION_INPUT_CHANGED`: nothing written; the queue derives it consistently afterwards.                                                                     |

The 4.4 races R1–R17 pass unchanged except R14. The 4.4 deadlock fixes (F1, R1–R3) are untouched.

## 4. Mutation testing

Each mutant was applied to the source, then run against the derivation unit tests and, if they all passed, the derivation acceptance suite (the migration spec as well for M16). The mutant was then reverted.

- **First pass (before the review fixes):** 22 of 24 killed. M13 (hash omits the segment fingerprint) and M19 (assignment-day hash not clipped) survived. Both were genuine test gaps, closed by two new unit tests; both mutants were then killed.
- **Final pass on the final code:** 24 of 24 killed (§4.1).

| Id  | Mutant                                                     |
| --- | ---------------------------------------------------------- |
| M01 | Measure sums lengths instead of the union                  |
| M02 | Net unique ignores unpaid breaks                           |
| M03 | Mixed break deducted from unique time                      |
| M04 | Allocation deducts a paid break                            |
| M05 | Retroactive approval authorizes earlier instants (Q2)      |
| M06 | Revocation boundary off by one                             |
| M07 | PRESENCE/NONE segments receive time                        |
| M08 | Ambiguity threshold                                        |
| M09 | Unresolved policy derived anyway (Q7)                      |
| M10 | Open session ignored for PROVISIONAL (Q11)                 |
| M11 | Unique scheduled includes PRESENCE (P4-D33)                |
| M12 | FLAGGED counted as CONFIRMED (Q10)                         |
| M13 | Hash omits the segment fingerprint                         |
| M14 | Hash includes the occurrence revision (R-4.4-1)            |
| M15 | Overnight allocation takes the session date                |
| M16 | Claim keeps the old physical-only filter                   |
| M17 | Supersedes causes that still exist (Q4)                    |
| M18 | PRESENCE_NOT_CONFIRMED superseded on a re-time (Q4)        |
| M19 | Assignment-day hash not clipped (P4-D17)                   |
| M20 | Acknowledgement without the full derivation                |
| M21 | Unscheduled time attributed through a declaration (P4-D15) |
| M22 | Unique time sums attributions                              |
| M23 | No cut at authorization approval or revocation instants    |
| M24 | Required break counts a mixed break                        |

### 4.1 Final pass

**24 of 24 killed** on the final executable code (`a17c01d`): 13 by the unit tests (M01, M03–M06, M09, M10, M13, M14, M19, M22–M24) and 11 by the acceptance suite (M02, M07, M08, M11, M12, M15–M18, M20, M21). The source was restored after each mutant (tree clean afterwards).
