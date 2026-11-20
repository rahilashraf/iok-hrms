# Phase 4, Batch 4.1A — Local Verification

**Final executable code verified: `92966cc877bcfbd28f1dfe6998ef37538023a988`** (run 3, clean tree), plus the test-only browser fix `91b0c57` for the browser passes (§2). Later commits are documentation only.

**Environment:** PostgreSQL 17 (Docker), Node 24, `CI=1`, synthetic data only, disposable databases (`iok_hrms_test`, `iok_hrms_e2e_test`, per-suite scratch databases). The container had been restarted; the Docker daemon and `iok-pg17` were started again. GitHub Actions were not triggered. Every failure, refusal, interruption and retry is recorded below.

## 1. Run 3 (final) on `92966cc`

| #     | Check                                    | Result                                                                                                                                                                            |
| ----- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                   | Pass                                                                                                                                                                              |
| 02    | Lint                                     | Pass                                                                                                                                                                              |
| 03    | Typecheck                                | Pass                                                                                                                                                                              |
| 04    | Unit                                     | Pass: contracts 161, web 137, API 539 (**837/837**)                                                                                                                               |
| 05–09 | Prisma, fresh DB, migrate, drift, status | Pass (one new migration; no drift)                                                                                                                                                |
| 10    | Integration                              | **1,288/1,288 passed, 0 failed, 0 skipped** (105 files, 777 s)                                                                                                                    |
| 10b   | Performance smoke                        | **14/14** (233 s); thresholds unchanged                                                                                                                                           |
| 11    | Build                                    | **Refused** (Next.js build gate, `SecurityFatalError`, D-10). Retried in §2                                                                                                       |
| 12    | Browser, first pass                      | **158/159** (superseded by §2: 159/159 twice): the Phase 3 test "19–21: the Publication Centre separates blocking problems from warnings" failed (date-dependent test defect, §2) |
| 12b   | Browser, second pass                     | Stopped at the build refusal; re-run in §2                                                                                                                                        |
| 13    | Dependency audit                         | **Fails at `--audit-level high`** (§4). Not classified as passing                                                                                                                 |
| 14    | Secret scan                              | Pass: 373 commits, no leaks                                                                                                                                                       |
| 15    | Backup and restore                       | Pass                                                                                                                                                                              |
| S31   | Phase 3 full-volume performance gate     | **10/10** (388 s); thresholds unchanged                                                                                                                                           |

## 2. Browser passes (after the test-only fix `91b0c57`)

**Cause of the run 3 failure.** The Phase 3 template test (10–11, 13–14) leaves a Monday/Wednesday School template a few weeks ahead. Test 19–21 picks its date from a counter offset from the real date. On 2026-11-20 that date was Monday 2027-01-11, so the template's duty appeared in the preview ("Added (2)" instead of "Added (1)"). The defect is in the test and depends on the run date (Batch 4.1 passed 159/159 on 2026-11-19), and is unrelated to this batch, which changes no scheduling or web code.

**Fix (test only):** test 19–21 picks a date that is neither a Monday nor a Wednesday; no assertion changes.

Run on `91b0c57` (code identical to `92966cc` apart from that test):

| Step                                     | Result                                                       |
| ---------------------------------------- | ------------------------------------------------------------ |
| Build                                    | Refused once (`SecurityFatalError`, D-10); **retry 1: pass** |
| Browser, first pass (fresh e2e database) | Build refused once; **retry: 159/159** (6.8 min)             |
| Browser, second pass (same database)     | Build refused once; **retry: 159/159** (6.5 min)             |

Next.js build-gate refusals in this batch: four (run 3 check 11; browser build, first pass and second pass, each once), all passing on retry. No upgrade and no bypass (D-10).

## 3. Earlier runs (history)

| Run | Code      | Outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `9d56805` | Checks 01–09 pass. Integration **1,283/1,285**: two existing tests asserted the pre-4.1A state (the scheduling exclusion-constraint inventory; `TRUNCATE workforce_revisions` now refused by the foreign-key rule first). Both updated deliberately (SECURITY-REVIEW §3). **Stopped** after check 10 because the reviews required code changes.                                                                                                                                        |
| 2   | `921fe5d` | Checks 01–09 pass. **Stopped** during integration because the re-review required code changes (RR1).                                                                                                                                                                                                                                                                                                                                                                                   |
| —   | dev       | Targeted runs during development: one run of `attendance-policies.int-spec.ts` failed the Batch 4.1 barrier test (`[409, 201]`). Cause: supertest requests are lazy, so both started after the lock was released (a race). Fixed in the test (first request started eagerly and observed waiting on the lock); 5/5 consecutive runs pass. Two development runs also exposed and fixed a 500 from the first S1 check (a closed `TRANSITION` interval carries the transaction's `xmin`). |

## 4. Dependency audit

**Fails at `--audit-level high`: 1 high, 7 moderate. Not passing.** The lockfile and every `package.json` are unchanged from `main`; nothing was upgraded (not authorized).

- **High:** GHSA-7589-6fvf-x4pw, `effect` ≤ 3.22.0 (ReDoS in `Schema.TemplateLiteral`), path `apps/api > @prisma/client > prisma > @prisma/config > effect`. Unresolved; assigned to **Batch 4.1B**.
- **Moderate (all `next` ≤ 16.4.4):**
  - GHSA-mfr8-8qww-v76h
  - GHSA-vc7v-qv4w-wrv8
  - GHSA-7qx7-33qx-rqx2
  - GHSA-f3mh-rxg3-f5g2
  - GHSA-pc58-hwjq-p385
  - GHSA-rhh4-g77r-r9qj
  - GHSA-vvgp-ww4w-46vf

  Five of these were published after the Batch 4.1 audit (which listed two). Assigned to the Batch 4.1B Next.js remediation (D-10).

## 5. Targeted evidence

| Item                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assignment-context-history.int-spec.ts`   | 23/23. Covers: history writing; the shared instant (history = revision = TR cut); same-instant 409; end/cancel; direct-SQL integrity (insert, update, reopen, move, delete, truncate); the H3 guard; supplied instants (S1, savepoint RR1); upper-case ids; per-date resolution (before/on/after, midnight on the DST day); `contextAt`; batched parity; the S4 matrix (old/new program readers, both-program reader, organization, SELF, ASSIGNMENT binding, unknown legacy); a lock-barrier race |
| `assignment-context-migration.int-spec.ts` | 1/1. Ten legacy shapes: complete chain → `RECONSTRUCTED` with source revisions; no revisions, a missing revision, a change outside the history, same-instant changes, not created first, a snapshot without ids, backwards instants, a revision after the migration, a number gap → `UNKNOWN_LEGACY` + `MIGRATION_BASELINE`. No existing row changed (fingerprint); constraint, trigger and index names; repeat deploy is a no-op                                                                  |
| Phase 2/3 suites around transfers          | Transfer matrix, Option B, template copy, schedules impact, Move Future Duties, scoped transfer day, scoped supervision (including the direct-SQL "any path" transfer): pass unchanged (within check 10)                                                                                                                                                                                                                                                                                           |
| Invariant view                             | No `ACX` (or other) violation after every operation in the suites that assert it                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Reconstruction time                        | Not benchmarked at production volume (no production data; not authorized). One pass per assignment with indexed revision lookups; the upgrade test's migration ran within its 180 s budget, dominated by `prisma migrate deploy` start-up                                                                                                                                                                                                                                                          |

## 6. Mutation testing

Every mutant compiled and ran. Each was applied to a committed tree and restored with `git checkout` (an attempt to restore uncommitted changes this way was blocked and the work committed first).

**Behavioural (application code):**

| #   | Mutation                                            | Result                             |
| --- | --------------------------------------------------- | ---------------------------------- |
| MA1 | Day context picks the first interval (no ambiguity) | **Killed** (2 unit, 4 integration) |
| MA2 | Authorization by the current program                | **Killed** (4)                     |
| MA3 | API does not supply the transition instant          | **Killed** (12)                    |
| MA4 | Interval end touches the next day (no −1 ms)        | **Killed** (midnight test)         |
| MA5 | An ASSIGNMENT binding bypasses scope authorization  | **Killed**                         |
| MA6 | No same-instant pre-check (500 instead of 409)      | **Killed**                         |
| MA7 | Revision `recordedAt` not the transition instant    | **Killed** (2)                     |
| MA8 | PROGRAM scope allows two programs on a day          | **Killed**                         |
| MA9 | Unknown intervals ignored                           | **Killed** (2 unit, 1 integration) |

**Database constraints and triggers:**

| #    | Mutation                                                     | Result                                                                                                                                                          |
| ---- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MD1  | No position revision guard                                   | **Killed**                                                                                                                                                      |
| MD2  | No history commit check                                      | **Killed** (3)                                                                                                                                                  |
| MD3  | No insert guard                                              | **Killed**                                                                                                                                                      |
| MD4  | No exclusion constraint                                      | **Survived** the behavioural suite (the commit-time chain check still refuses overlaps: layered defence); **killed** by the migration test asserting it by name |
| MD5  | Reconstruction ignores the version/revision count            | **Killed**                                                                                                                                                      |
| MD6  | Reconstruction ignores a latest-snapshot mismatch            | **Killed**                                                                                                                                                      |
| MD7  | Update guard allows reopening or moving a closed interval    | **Survived** at first → test added (closed interval can be neither reopened nor moved) → **killed**                                                             |
| MD8  | `TRANSITION` interval without a revision at its instant (S1) | **Killed**                                                                                                                                                      |
| MD9  | Update guard ignores the writer flag (S2)                    | **Killed**                                                                                                                                                      |
| MD10 | No `TRANSITION`/revision check at all (RR1 form)             | **Killed** (4)                                                                                                                                                  |

## 7. Independent reviews

See BATCH-4.1A-SECURITY-REVIEW.md: an architecture review, a security review and a re-review; all corrections are in `92966cc`. No Critical, High or unresolved Medium finding remains; three Owner questions are open (OPEN-DECISIONS §0b).
