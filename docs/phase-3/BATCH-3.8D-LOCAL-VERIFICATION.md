# Phase 3, Batch 3.8D: local verification

**Executable code verified: `d7bb6e3`.** The branch head at the time of the run, `69517d4`, differs only in documentation. Batch 3.8D changes no production code, so the code under test equals `main` (`71f40ec`) plus the new and corrected tests.

**Environment:**

- PostgreSQL 17 (Docker);
- Node 24;
- `CI=1`;
- synthetic data only;
- disposable databases (`iok_hrms_test`, `iok_hrms_e2e_test` and per-suite scratch databases).

GitHub Actions were not triggered.

Every failed attempt, refusal, retry and interruption is recorded below; nothing is omitted.

## Run 1: the 15-check suite (`checks-38d1`)

| #   | Check                        | Result                                                                                                                                                                                                                                                           |
| --- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Format                       | **Failed, then passed.** It failed on the first attempt because two new 3.8D documents in the working tree had not been formatted yet. They were formatted, committed (`69517d4`), and the check rerun on the committed tree: pass.                              |
| 02  | Lint                         | Pass                                                                                                                                                                                                                                                             |
| 03  | Typecheck                    | Pass                                                                                                                                                                                                                                                             |
| 04  | Unit                         | Pass: contracts 155, web 129, API 524 (**808/808**)                                                                                                                                                                                                              |
| 05  | Prisma validate              | Pass                                                                                                                                                                                                                                                             |
| 06  | Fresh database               | Pass                                                                                                                                                                                                                                                             |
| 07  | Migrate                      | Pass (no new migration)                                                                                                                                                                                                                                          |
| 08  | Drift                        | Pass                                                                                                                                                                                                                                                             |
| 09  | Migration status             | Pass                                                                                                                                                                                                                                                             |
| 10  | Integration                  | **1,212/1,212 passed, 0 failed, 0 skipped** (713 s). That is 1,186 + 1 from 3.8C plus the 25 new matrix tests. RM3-C ran this time; its time-of-day guard did not apply.                                                                                         |
| 10b | Performance smoke            | **14/14** (224 s). Thresholds unchanged. Publication preview of a program month: p50 626 ms, p95 754 ms (3.8C: 616/694).                                                                                                                                         |
| 11  | Build                        | **Refused** (Next.js build gate, `SecurityFatalError`; refusal 2). **Retry 1: pass.**                                                                                                                                                                            |
| 12  | Browser, first pass          | **157/157** (6.3 min), on a freshly created e2e database                                                                                                                                                                                                         |
| 12b | Browser, second pass         | Same database. See the retry table below. **Final: 157/157** (retry 6).                                                                                                                                                                                          |
| 13  | Dependency audit             | Pass at `--audit-level high`. **2 moderate**, both `next` (GHSA-mfr8-8qww-v76h and GHSA-vc7v-qv4w-wrv8, patched in ≥ 16.4.5). 3.8C reported 1 moderate; the second advisory is new since then. Both are covered by D-10 (the deferred, patched Next.js upgrade). |
| 14  | Secret scan                  | Pass: 342 commits, no leaks                                                                                                                                                                                                                                      |
| 15  | Backup and restore rehearsal | Pass: 11/11, and the invariant view is empty after restore                                                                                                                                                                                                       |

### Check 12b attempts (the doubled browser pass on the same database)

| Attempt | Outcome                                                                                                                                                                                                                                                                               |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| run 1   | Build refused (refusal 3); no tests ran                                                                                                                                                                                                                                               |
| retry 1 | Build refused (refusal 4)                                                                                                                                                                                                                                                             |
| retry 2 | **Interrupted:** the session's worker process restarted (exit 137) after 152 tests had passed and none had failed. Not counted as a result. Docker and the database container were restarted; the e2e database's contents were kept.                                                  |
| retry 3 | Build refused (refusal 5)                                                                                                                                                                                                                                                             |
| retry 4 | **156 passed, 1 failed:** `scheduling.e2e.ts` "19–21: the Publication Centre separates blocking problems from warnings", at the step after the stale-preview refusal: `expect(locator(':focus')).toContainText('Nothing was published')` found no focused element. See P38D-R6 below. |
| retry 5 | Build refused (refusal 6)                                                                                                                                                                                                                                                             |
| retry 6 | **157/157 passed**                                                                                                                                                                                                                                                                    |

**P38D-R6 (new, Low, application-level).** In retry 4, the failing step came after the stale-preview `409`. The refusal happened as expected, and its message was visible. Only the focus assertion failed.

- **Cause** (`publication-centre.tsx` ~566–568): the component calls `setChangedSince(true)` and then `requestAnimationFrame(() => staleRef.current?.focus())`. If React has not rendered the alert by that frame, `staleRef.current` is null and focus is lost.
- **Proposed fix:** move focus in an effect that runs once the alert has rendered. That is an application change, outside this batch's test-only authorization. The brief also forbids hiding races in tests. So it is recorded and not fixed.
- **History:** the failure was not seen in any earlier archived run.
- **Relation to the P38C-T4 fix:** none. That change only made the `From`/`To` labels exact; the fields were filled successfully earlier in the same test.

### Next.js build gate

There were 6 refusals in this batch, all `SecurityFatalError`, all documented in `gate38d.log`, and each passed on a later attempt:

1. a targeted build before the P38C-T4 stability runs;
2. run 1, check 11;
3. run 1, check 12b;
4. 12b retry 1;
5. 12b retry 3;
6. 12b retry 5.

No upgrade or bypass was made (D-10).

## Targeted evidence

| Item                                               | Result                                                                                                                                                                        |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transfer-resolution-matrix.int-spec.ts` (P38C-T5) | 25/25 in 3 consecutive runs (and 24/24 three times before A6 was added); also passed in check 10                                                                              |
| Mutation checks                                    | 7 of 7 killed (BATCH-3.8D-NOTES §2.3); each restore was verified with `cmp`                                                                                                   |
| Option B prototype (temporary)                     | 108 of 112 tests passed in the five affected suites; exactly the four T2-dependent tests failed, each on its "[T2: current]" assertion. Restored and verified. Not committed. |
| P38C-T4 stability                                  | `scheduling.e2e.ts` and `workforce-documents.e2e.ts` with `--repeat-each=5`: **165/165**, with no retries and no flaky tests                                                  |

## S31 full-volume gate (mandatory)

**Run `38d-r1`, on `69517d4` (the executable code of `d7bb6e3`): 10/10 passed, 380 s, exit 0.**

- seed base 94 s;
- full scan of the invariant view 5.7 s, and 6.3 s at the end;
- the full-database invariants check passed;
- thresholds unchanged.

The logs are `s31/38d-r1.{log,json,psi,docker}`.

## Environment limitations

- The worker restart interrupted one attempt (12b retry 2), and Docker had to be restarted afterwards. No result from that attempt is used.
- The perf smoke and S31 ran on a shared container. Thresholds are fixed and were met; no number was adjusted.
