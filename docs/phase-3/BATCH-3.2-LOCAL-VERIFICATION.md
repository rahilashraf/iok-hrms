# Phase 3, Batch 3.2 — Local Verification Report

**This is not GitHub CI.** The suite ran in the Claude Code development environment; commits
carry `[skip ci]` and no GitHub Action was triggered.

| Item            | Value                                                                                                                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch           | Phase 3, Batch 3.2: publication, revisions and workforce impact (backend only), after the owner acceptance review of PR #29                                                                                           |
| Commit verified | `142ee6123b4d91a98301961cd120d93a1ce23e5e`. Its code equals `93920ff`, the final code commit (the acceptance fixes for P32-1 and P32-10); `142ee61` adds documentation only, and later commits are documentation only |
| Working tree    | Clean at the start of the run                                                                                                                                                                                         |
| Baseline        | `main` at `072e6dd8912d61b8736022bb76432a2c9536d216` (Batch 3.1B, PR #28)                                                                                                                                             |
| Date            | 2026-11-11 (UTC)                                                                                                                                                                                                      |
| Environment     | Linux container; Node.js 24; pnpm 10; **PostgreSQL 17.11** (disposable local container), non-superuser owner role                                                                                                     |
| Data            | Synthetic only; disposable `*_test` databases                                                                                                                                                                         |
| Production      | **Not touched.** No Railway, deployment or production data change                                                                                                                                                     |

## The 15 checks (`142ee61`, acceptance round)

| #   | Check                         | Exit | Duration | Result                                                  |
| --- | ----------------------------- | ---- | -------- | ------------------------------------------------------- |
| 1   | Formatting                    | 0    | 11 s     | Clean                                                   |
| 2   | Linting                       | 0    | 39 s     | No errors, no warnings                                  |
| 3   | Typechecking                  | 0    | 13 s     | All packages                                            |
| 4   | Unit tests                    | 0    | 11 s     | contracts **144/144**, web **102/102**, API **494/494** |
| 5   | Prisma validate               | 0    | 1 s      | Valid                                                   |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                   |
| 7   | Migrations                    | 0    | 2 s      | **35** migrations as the non-superuser owner            |
| 8   | Drift                         | 0    | 1 s      | No difference                                           |
| 9   | Migration status              | 0    | 2 s      | Up to date                                              |
| 10  | API integration               | 0    | 1,182 s  | **985/985** tests, **88/88** files, none skipped        |
| 11  | Production builds             | 0    | 14 s     | All three                                               |
| 12  | Browser + accessibility       | 0    | 368 s    | **130/130**                                             |
| 13  | Dependency audit              | 0    | 0 s      | No known vulnerabilities                                |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 2 s      | 195 commits; no leaks                                   |
| 15  | Backup and restore            | 0    | 7 s      | All 11 PASS                                             |

**Run on `93920ff` (same code), for the record.** 14 of 15 checks passed. Integration was
982/985, with three failures:

- the 3.1A test T1/I1 timed out (the pre-existing timing margin noted below);
- T1/I2 failed as a consequence;
- the publication preview p95 was 3.47 s against the test's 2.5 s bound.

That run started shortly after the container had been restarted, so caches were cold. The
same two files, rerun alone on a fresh database, passed: T1/I1 in 10.3 s and the preview p95
in 502 ms. The full rerun above is clean, with a preview p95 of 603 ms. No code was changed
between the runs.

## Acceptance-round changes and evidence

- **P32-1:** the publish response carries `coverage: AUTHORIZED_ITEMS_ONLY` and
  `remainingPending`, which counts visible items only. Tested with a minor's withheld duty, a
  narrowed publication and an excluded self-involved duty. Mutation C16 (counting hidden
  items) is caught.
- **P32-10:** a focused independent review found F1 (Medium), F2–F4 (Low) and F5, H1–H3
  (Info); all are fixed. New tests in `schedules-impact.int-spec.ts`:
  - F1: REASSIGN and MOVE by a manager without `schedules.publish` publish only the
    cancellation;
  - F2: a pending cancellation is published with the published values;
  - F4: Phase 2 ignores the header without a resolution;
  - H1: a colliding successor is `409`;
  - H3: transfer plus end in one correction;
  - F5: the resolution record content.

  Mutations F1, F2, F4 and H1 are caught. H3's test also found and fixed a `500` on combined
  corrections (the resolution record's `change` CHECK).

## Earlier run: the 15 checks on `ceff22d` (before the acceptance review)

| #   | Check                         | Exit | Duration | Result                                                                                                                                             |
| --- | ----------------------------- | ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Formatting                    | 0    | 11 s     | Clean                                                                                                                                              |
| 2   | Linting                       | 0    | 41 s     | No errors, no warnings                                                                                                                             |
| 3   | Typechecking                  | 0    | 14 s     | All packages                                                                                                                                       |
| 4   | Unit tests                    | 0    | 11 s     | contracts **143/143**, web **102/102**, API **494/494**                                                                                            |
| 5   | Prisma validate               | 0    | 2 s      | Valid                                                                                                                                              |
| 6   | Fresh database                | 0    | 0 s      | Dropped and recreated                                                                                                                              |
| 7   | Migrations                    | 0    | 2 s      | **35** migrations (2 new in 3.2) as the non-superuser owner                                                                                        |
| 8   | Drift                         | 0    | 1 s      | No difference                                                                                                                                      |
| 9   | Migration status              | 0    | 1 s      | Up to date                                                                                                                                         |
| 10  | API integration               | 0    | 1,162 s  | **979/979** tests, **88/88** files, none skipped: all Phase 1, Phase 2, 3.1A and 3.1B suites green, plus the 3.2 suites, R10.6 races and S31 smoke |
| 11  | Production builds             | 0    | 27 s     | All three                                                                                                                                          |
| 12  | Browser + accessibility       | 0    | 342 s    | **130/130** (frontend unchanged; regression only)                                                                                                  |
| 13  | Dependency audit              | 0    | 1 s      | No known vulnerabilities                                                                                                                           |
| 14  | Secret scan (gitleaks 8.30.1) | 0    | 8 s      | 191 commits; no leaks                                                                                                                              |
| 15  | Backup and restore            | 0    | 7 s      | All 11 PASS, including publication fingerprints, publication TRUNCATE guards and append-only triggers, and the empty invariant view (T9)           |

Earlier runs on this branch, for the record:

- **`c364529` and `a526918`:** stopped at check 1 (Prettier, `contracts/src/schedules.ts`)
  and check 2 (lint, `expect.any` inside an object in a 3.1A test) respectively. Both were
  fixed without product changes.
- **Full integration run on `8fe5c43`-era code (before the security-review fixes):** 964/967.
  The three failures were:
  - the route-protection pin did not yet list the 3.2 routes;
  - the 3.1A G1 test pinned the exact `SCHEDULE_IMPACT` object, which now carries
    `impactToken`;
  - the new performance seed collided with an earlier duty in the same file.

  All three are updated test expectations or test data. No assertion was weakened: the new
  routes are listed explicitly and the token is asserted.

## Batch 3.2 evidence beyond the 15 checks

| Area                                                  | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publication (SA15–SA22, SA64, SA78)                   | `schedules-publication.int-spec.ts`, 17 tests. Covers: drafts invisible until published; the all-or-nothing I2 refusal; `Idempotency-Key` required, replay and conflicting key; the empty publication; changed and cancelled; the never-published cancelled draft; discard-change; self-involvement with `excludeSelfInvolved`; the `SELF_PREPARED` warning and the queue; program scope, minors withheld, `NOT_PENDING`; history visibility (L3); slot units and organization-managed slots, including holder changes of a published slot; database backstops (publication backing, succession, append-only) |
| Workforce impact (SA43–SA48, SA71–SA75 as applicable) | `schedules-impact.int-spec.ts`, 16 tests. Covers: END with token, CANCEL resolution, replay; stale token; REASSIGN successors; invalid targets; started duties (ST); R6; counts-only refusal for non-schedule managers; S37 cancel; transfer MOVE with templates; slot duties need `slotDuties` (SL); engagement end; move-future-duties; program deactivation (C3); review fixes M1, M2 and L1                                                                                                                                                                                                               |
| Concurrency (SA55, SA57, SA76)                        | `schedules-publication-concurrency.int-spec.ts`, 12 laps each. Races: publish vs edit; three concurrent publications of one range (each item published exactly once); publish vs assignment end with a resolution; impact token vs a concurrent schedule change (a stale token never resolves); transfer vs scheduling (nothing stranded); protected-person correction vs publication. Each lap checks the publication backing and the invariant view                                                                                                                                                         |
| Migrations                                            | `publication-migration.int-spec.ts` (fresh install; re-deploy; upgrade of a populated 3.1B database with no schedule row changed and the backing rule active afterwards). Upgrade fingerprints of earlier suites exclude only `schedules.publish`, and separately assert that only OWNER and ADMIN gained it                                                                                                                                                                                                                                                                                                  |
| Direct-SQL invariants                                 | Publication backing (`schedule_publication`), succession (`schedule_succession`), append-only publications and items, the I6 relaxation (started only), PUBI rows in the invariant view; backup/restore re-verifies guards and the empty view                                                                                                                                                                                                                                                                                                                                                                 |
| Unit                                                  | `publication-plan.spec.ts` (units, withholding, self units, change kinds, started, warnings, views); `workforce-impact.spec.ts` (started = working or published start); contract tests for every new schema                                                                                                                                                                                                                                                                                                                                                                                                   |

## Mutation testing (each guard removed; its tests must fail)

| ID  | Mutation                                                              | Result                                                                                                                                  |
| --- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| C2  | Self-involved problem not raised                                      | caught (1 failing)                                                                                                                      |
| C3  | Published-overlap precheck removed                                    | caught (1)                                                                                                                              |
| C4  | Unacknowledged warnings accepted                                      | caught (1)                                                                                                                              |
| C5  | Units with unpublishable members not withheld                         | caught (2)                                                                                                                              |
| C6  | Stale impact token accepted                                           | caught (2)                                                                                                                              |
| C7  | Self-involvement check of resolutions removed                         | caught (2)                                                                                                                              |
| C8  | Started-duty refusal removed                                          | caught (3)                                                                                                                              |
| C9  | Resolution authority always granted                                   | caught (2)                                                                                                                              |
| C10 | `slotDuties` requirement removed                                      | caught (2)                                                                                                                              |
| C11 | REASSIGN target program check removed                                 | caught (2)                                                                                                                              |
| C12 | History visibility counted as always visible                          | caught (1)                                                                                                                              |
| C13 | Discard of slot duties allowed                                        | caught (1)                                                                                                                              |
| C14 | Organization-managed slot duties publishable below organization scope | caught (1) after the added holder-change test; it first survived, which is why that test exists                                         |
| C15 | Program deactivation duty check removed                               | caught (2)                                                                                                                              |
| C1  | Age-protection clause of the publishable predicate                    | **equivalent mutant**: the same rule is also part of the visibility predicate in the same expression. Removing both (C1b) is caught (1) |
| D1  | Database: publication backing removed from the duty commit check      | caught (1)                                                                                                                              |
| D2  | Database: succession rule removed                                     | caught (1)                                                                                                                              |
| D3  | Database: I6 program check removed entirely                           | caught (1)                                                                                                                              |
| D4  | Database: append-only triggers on publications and items dropped      | caught (1)                                                                                                                              |

## Performance (S31 volumes)

See [`../perf/phase-3-3.2.md`](../perf/phase-3-3.2.md). From this run:

- **publishing a program month of 3,000 changes in one transaction:** **1.27 s** (target ≤ 5 s);
- **preview:** p50/p95 466/503 ms;
- **assignment end resolving 181 duties:** 68 ms;
- the 3.1A targets are unchanged, and the invariant view takes 6.0 s.

## Security review

An independent read-only review found **2 Medium, 4 Low and 4 Info** findings. **All Medium
and Low findings are fixed** and tested: M1, M2, L1–L4 and I2. I1, I3 and I4 are accepted or
by design. Details: [`BATCH-3.2-SECURITY-REVIEW.md`](BATCH-3.2-SECURITY-REVIEW.md).

## Known environment note

The 3.1A concurrency test T1/I1 runs 200 laps against a 15 s timeout. Its duration varies with
machine load: on unmodified `main` it took 8.4–17.5 s across runs, and on this branch
10.5–14.5 s. It passed in this run. It is recorded as a pre-existing timing margin, not a 3.2
regression.
