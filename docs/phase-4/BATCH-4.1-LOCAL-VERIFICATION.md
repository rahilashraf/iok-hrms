# Phase 4, Batch 4.1 — Local Verification

**Final executable code verified: `fe134edfb725db9ae6ea2bfa42d336a8fcb38d0f`** (run 3 below; clean tree). Later commits on the branch are documentation only.

**Environment:**

- PostgreSQL 17 (Docker);
- Node 24;
- `CI=1`;
- synthetic data only;
- disposable databases (`iok_hrms_test`, `iok_hrms_e2e_test`, and per-suite scratch databases).

The container had been restarted before this batch, so the Docker daemon and the `iok-pg17` container were started again; no data was carried over. GitHub Actions were not triggered.

Every failed attempt, refusal, retry and interruption is recorded below.

## 1. Run 3 (final): the 15-check suite, plus S31, on `fe134ed`

| #     | Check                                    | Result                                                                                                                                                                |
| ----- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                   | Pass                                                                                                                                                                  |
| 02    | Lint                                     | Pass                                                                                                                                                                  |
| 03    | Typecheck                                | Pass                                                                                                                                                                  |
| 04    | Unit                                     | Pass: contracts 161, web 137, API 537 (**835/835**)                                                                                                                   |
| 05–09 | Prisma, fresh DB, migrate, drift, status | Pass (two new migrations; no drift)                                                                                                                                   |
| 10    | Integration                              | **1,264/1,264 passed, 0 failed, 0 skipped** (103 files, 730 s)                                                                                                        |
| 10b   | Performance smoke                        | **14/14** (242 s). Phase 3 thresholds unchanged. Program-month publication of ≈ 3,000 changes passed its ≤ 5 s budget.                                                |
| 11    | Build                                    | **Refused** (Next.js build gate, `SecurityFatalError`; refusal 3). Retry 1 **refused** (refusal 5). **Retry 2: pass.**                                                |
| 12    | Browser, first pass                      | **159/159** (6.6 min) on a freshly created e2e database                                                                                                               |
| 12b   | Browser, second pass                     | Same database. Build refused (refusal 4); retry 1 refused (refusal 6); **retry 2: 159/159** (6.4 min)                                                                 |
| 13    | Dependency audit                         | **Fails at `--audit-level high`:** 1 high, 2 moderate (§4)                                                                                                            |
| 14    | Secret scan                              | Pass: 365 commits, no leaks                                                                                                                                           |
| 15    | Backup and restore                       | Pass: 11/11                                                                                                                                                           |
| S31   | Phase 3 full-volume performance gate     | **10/10** (404 s), thresholds unchanged. Run because the integration and migration tests touch every scheduling migration path; Batch 4.1 changes no scheduling code. |

The attendance-specific performance stage begins with Batch 4.5 (ROADMAP); no attendance-volume benchmark was manufactured.

## 2. Earlier runs (history)

| Run | Code      | Outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0   | `785b185` | Integration suite only, during development: **1,241 passed, 19 failed**. The 19 were (a) existing tests asserting the pre-Phase-4 state (migration fingerprints over permissions and role permissions, the exclusion-constraint and audit-constraint lists, the route inventory, the "no attendance tables" check) and (b) three new attendance tests edited while the run was in progress. All were corrected (migration fingerprints exclude the keys this batch changes, as every earlier batch did).                       |
| 1   | `f31da65` | **Interrupted** after checks 01 (format, pass) and 02 (lint, pass): stopped deliberately because the independent re-review required code changes.                                                                                                                                                                                                                                                                                                                                                                              |
| 2   | `675643e` | Unit **failed**: `permissions.spec.ts` listed the ACTIVE permissions without the seven activated by this batch (expectation updated). Build **refused** (refusal 1). Browser first pass **158/159**: the role-editor test used `attendance.read` as its example of a reserved permission, which is now active (changed to the still-reserved `leave.read`). Second pass build **refused** (refusal 2). Audit failed (§4). Everything else passed: integration 1,264/1,264, perf smoke 14/14, secrets, backup 11/11, S31 10/10. |

## 3. Targeted evidence

| Item                                                           | Result                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `attendance-policies.int-spec.ts`                              | 37/37 (included in check 10)                                                                           |
| `attendance-migration.int-spec.ts`                             | 3/3 (fresh install; repeated deploy; upgrade from the Phase 3 baseline with the custom-role preflight) |
| `policy-resolution.spec.ts` / `attendance.spec.ts` (contracts) | 10/10 and 6/6                                                                                          |
| Affected existing suites after expectation updates (17 files)  | 130/130 before the final run                                                                           |
| Invariant view `attendance_invariant_violations`               | Empty after all operations and after the concurrency tests                                             |

**Mutation checks** (temporary, each restored and verified):

| #   | Mutation                                                                  | Result                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Precedence: POSITION before ASSIGNMENT                                    | **Killed** (2 unit tests)                                                                                                                                                                               |
| M2  | The newest revision instead of the revision effective on the date         | **Killed** (1 unit test)                                                                                                                                                                                |
| M3  | Binding end date exclusive instead of inclusive                           | **Killed** (2 unit tests)                                                                                                                                                                               |
| M4  | Database: no binding exclusion constraint and no insert-guard chain check | **Survived** the behavioural suite (the commit-time chain check still refuses the overlapping binding: layered defence); **killed** by the migration test that asserts the exclusion constraint by name |
| M5  | Writes require `attendance.read` instead of `attendance.policies.manage`  | **Killed** (organization-reader refusal test)                                                                                                                                                           |
| M6  | Database: revision immutability trigger removed                           | **Killed** (direct-SQL immutability test)                                                                                                                                                               |
| M7  | Today accepted as an effective date                                       | **Killed** (5 integration tests, including the midnight and DST boundaries)                                                                                                                             |
| M8  | Historical context compared with `>` instead of `>=`                      | **Killed** (1 unit test)                                                                                                                                                                                |

No count of compile failures was used as evidence: every mutant compiled and ran.

## 4. Dependency audit

- **High (new):** GHSA-7589-6fvf-x4pw, `effect` ≤ 3.22.0 (ReDoS in `Schema.TemplateLiteral`), patched in ≥ 3.22.1. Path: `apps/api > @prisma/client > prisma > @prisma/config > effect` (Prisma's tooling). **Not introduced by this batch:** the lockfile and every `package.json` are unchanged from `main`. The advisory was published after the previous batch's audit. Not upgraded (dependency upgrades are not authorized); **Owner decision needed** (e.g. a reviewed Prisma or override update in a separate change).
- **Moderate (known):** the two `next` advisories covered by D-10.

## 5. Next.js build gate

Six refusals in this batch, all `SecurityFatalError`, all passing on a later attempt: run 2 (11-build, 12b) and run 3 (11-build, 12b, build retry 1, 12b retry 1). No upgrade or bypass (D-10).

## 6. Independent reviews

See BATCH-4.1-SECURITY-REVIEW.md: the review (S1–S7) and the re-review (RR1–RR5). All corrections are included in `fe134ed`; no Critical, High or unresolved Medium finding remains.
