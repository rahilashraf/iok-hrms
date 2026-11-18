# Phase 3 — Scheduling and Supply Coverage: Final Acceptance Report

**Status: Phase 3 functionality ACCEPTED by the Owner on 2026-11-18 (§00).** Production deployment, safeguarding activation and Phase 4 implementation are **not** approved. The sections below are the evidence the Owner reviewed, kept as written.

## 00. Formal Owner acceptance of Phase 3 functionality (2026-11-18)

**The Owner formally accepted Phase 3 functionality on 2026-11-18**, after the verified squash merge of rahilashraf/iok-hrms#38. This was recorded by the Phase 4 planning brief.

| Item                                                         | Value                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accepted `main` (PR #38 merge SHA)                           | `f64d9bba881ec9183b82c45b0f82ef01a61c8078`                                                                                                                                                       |
| Git tree                                                     | `df7b817910f9ee63a91785667e591ca174c285d0`                                                                                                                                                       |
| Previous `main`                                              | `71f40eccbb9b7fd009fc3ee02f9afd0bc9a14f23` (rahilashraf/iok-hrms#37)                                                                                                                             |
| Executable code verified before the merge                    | `62887ae` (Batch 3.8D, run 2: unit 819/819, integration 1,224/1,224, browser 159/159 twice, perf smoke 14/14, S31 10/10)                                                                         |
| SA1–SA96 classifications accepted                            | **75 PASS, 19 PARTIAL, 2 NOT IMPLEMENTED, 0 FAIL**, as in [`PHASE-3-ACCEPTANCE-MATRIX.md`](PHASE-3-ACCEPTANCE-MATRIX.md). No PARTIAL or NOT IMPLEMENTED scenario is reclassified.                |
| P38C-T2                                                      | **Option B** confirmed                                                                                                                                                                           |
| Unused resolution fields                                     | The `400 VALIDATION_FAILED` refusal of unused fields is **approved**                                                                                                                             |
| Residuals accepted                                           | The documented Low findings, including P38D-R2 (part), R5 (part), R7, R8, P38D-F1, P38C-T3 and P38C-UX, and the test-evidence residuals of the PARTIAL rows (BATCH-3.8D-NOTES §4.1)              |
| Deferred scheduling features (approved deferrals, not built) | SA24 daily totals (D-1, now in Phase 4); SA61–SA62 duty groups and co-teaching (D-3); SA79 home-page warning (D-9); SA86 safeguarding report UI (D-G13 Option A); SA88 explanatory message (D-8) |

**Four separate states. Only the first is approved:**

1. **Phase 3 functional acceptance:** **approved** (2026-11-18).
2. **Production deployment readiness:** **not approved.** The outstanding controls are F8, F3, D-5, D-7, D-10 and P38C-L2, plus the operational deployment restrictions.
3. **Safeguarding activation readiness:** **not approved.** The outstanding items are D-G13, D-8 and the D-4 issue-date cleanup. Enforcement stays inactive.
4. **Phase 4 implementation authorization:** **not approved.** Only Phase 4 architecture and planning is authorized ([`../phase-4/README.md`](../phase-4/README.md)).

## 0. Batch 3.8D update (2026-11-17): read this first

Batch 3.8D reconciled the transfer resolution and, after the Owner approved **Option B for P38C-T2** (2026-11-17), implemented and verified it ([`BATCH-3.8D-NOTES.md`](BATCH-3.8D-NOTES.md) §7). No schema, migration, permission or threshold changed.

**A. Batch 3.8D code readiness**

- **P38C-T2 = Option B (implemented):**
  - one routing rule decides which field resolves each duty: transfer-only duties move with `transfer`, duties outside the new dates use their coverage field, and slot duties use `slotDuties`;
  - with `transfer`, a field that would resolve nothing is refused, and `slotDuties` is accepted only with `transfer` (the Owner's "no silent override" rule);
  - cancellations carry a per-duty category;
  - the template copy shifts whenever `transfer` is sent;
  - the web dialog completes combined changes, labelling each choice's duties;
  - tests: 11 new API tests, rewritten T2 tests, unit and browser tests; 8 of 8 mutants killed.
- **P38C-T5:** done, 26 matrix tests. **P38C-T4:** done.
- **P38D-R6 (focus race):** fixed. A deterministic browser test fails against the previous code.
- **Reviews:** security (two rounds) found F1, F2 and F3 resolved, and no open finding of Medium or higher. UX approves. The remaining Low items are recorded (P38D-R2, R5, R7, R8; P38C-T3, UX; P38D-F1).
- **Final verification on `62887ae`** ([`BATCH-3.8D-LOCAL-VERIFICATION.md`](BATCH-3.8D-LOCAL-VERIFICATION.md), run 2):
  - unit 819/819;
  - integration **1,224/1,224** (0 skipped);
  - perf smoke 14/14;
  - browser **159/159**, and **159/159** on the same database after build-gate retries;
  - audit: 2 moderate (Next.js, D-10);
  - secrets: no leaks;
  - backup 11/11;
  - **S31 10/10**.
  - The Next.js build gate refused 11 builds in the batch, each documented and each passing on retry.

**B. Phase 3 functional acceptance**

- **Matrix:** **75 PASS, 19 PARTIAL, 2 NOT IMPLEMENTED, 0 FAIL**, unchanged. SA46 and SA75 stay PASS, with stronger evidence: combined transfers, coverage, slots, notifications. No deferred or unbuilt scenario is counted as PASS (NOTES §4.1).
- **P38C-T2 is decided (Option B) and implemented.** It no longer blocks functional acceptance. **No open decision blocks it**; formal acceptance still needs the Owner's separate authorization.

**C. Production readiness**

These remain outstanding (NOTES §6):

- **Security and privacy:** F8, F3, D-5, P38C-L2;
- **Safeguarding, before activation:** D-G13, D-8, the D-4 remediation;
- **Performance:** D-7;
- **Dependency:** D-10 (Next.js: 2 moderate advisories, and the build gate refused 11 builds in this batch);
- **Operations:** the operator procedures and the Railway deployment.

**Proposed Owner acceptance statement (for the Owner's use; not approved):**

> "I accept Phase 3 (Scheduling and Supply Coverage) as functionally complete on `main` at [SHA], with:
>
> - P38C-T2 decided as Option B (2026-11-17) and implemented and verified as such;
> - 75 PASS scenarios;
> - the approved deferrals SA24 (D-1), SA61–SA62 (D-3), SA79 (D-9), SA86 (D-G13) and SA88 (D-8);
> - the test-depth residuals listed in BATCH-3.8D-NOTES §4.1 accepted as non-blocking.
>
> Production use remains subject to the pre-production controls F8, F3, D-5, D-7, D-8, D-10, D-G13 and P38C-L2. Safeguarding enforcement stays inactive until D-G13 is completed. This acceptance does not authorize deployment, production migrations or Phase 4."

## 0a. Batch 3.8C update (2026-11-17)

Batch 3.8C carried out the Owner's dispositions of D-G13 and D-1 to D-11 (OPEN-DECISIONS §19). Sections 1–20 below are the Batch 3.8 report, kept as history. Where they differ from this section, this section is current.

- **D-2 implemented.** Move future duties now has:
  - a non-mutating preview;
  - a token checked under the move's locks (`409 MOVE_PREVIEW_STALE`, nothing changed);
  - recurring templates re-homed as DRAFT successors, never materialized, with provenance;
  - unchanged P35-11 publish-on-move behaviour;
  - a two-step UI: review, then confirm.

  Tests: 24 integration tests including lock barriers, browser tests 7 and 7b, and 8 of 8 mutants killed. **SA47 is now PASS.**

- **D-4 implemented.** Owner activation is refused (`409 ISSUE_DATES_REQUIRED`, with the records) while relevant BLOCKING-requirement qualifications have no issue date. Nothing changes automatically, and enforcement stays **not activated**.
- **D-6 implemented.** The performance smoke is its own stage (10b, and a CI step), with thresholds unchanged. **S31 remains a mandatory gate:** on the executable SHA it gave **10/10, clean**.
- **Matrix:** **75 PASS, 19 PARTIAL, 2 NOT IMPLEMENTED, 0 FAIL.**
  - SA24 is a residual explicitly deferred to Phase 4 (D-1).
  - SA61–SA62 are deferred (D-3).
  - No other classification changed ([`PHASE-3-ACCEPTANCE-MATRIX.md`](PHASE-3-ACCEPTANCE-MATRIX.md), "Batch 3.8C reconciliation").
- **Final correction P38C-T1 (Owner authorization of 2026-11-17).** When a program transfer moves the duties (`MOVE_WITH_ASSIGNMENT` without `uncovered`), the DRAFT template copy now starts after the source's last materialized date. Activating it later can therefore never recreate moved duties or cancelled exceptions. Other resolutions keep the approved P32-13 dates, so nothing legitimate is dropped.
  - No migration, no contract change and no new policy.
  - Tests: 10 integration tests (including DST, concurrency and rollback) and 4 unit tests; 4 of 4 mutants killed.
  - The independent review **accepts** it, after two Medium findings (M1, N1) were found and fixed during the review (BATCH-3.8C-NOTES §3; BATCH-3.8C-REVIEWS §3).
- **Final verification on `b3156c7`** ([`BATCH-3.8C-LOCAL-VERIFICATION.md`](BATCH-3.8C-LOCAL-VERIFICATION.md), run 3):
  - unit 808/808;
  - integration 1,186 passed, 0 failed, 1 skipped by its pre-existing time-of-day guard. That test (RM3-C) was rerun after midnight Toronto time and passed (its file: 9 of 9);
  - perf stage 14/14;
  - browser 157/157, and 157/157 on the second pass after build-gate retries. Two retries each failed one test, both test-harness defects in untouched suites (P38C-T4);
  - **S31 10/10, clean;**
  - audit: 1 moderate (D-10); secrets: no leaks; backup 11/11.
  - The Next.js build gate refused 10 attempts across the batch. Each is documented.
- **Reviews** ([`BATCH-3.8C-REVIEWS.md`](BATCH-3.8C-REVIEWS.md)):
  - **Security:** no High or Medium findings. L1 fixed. L2 (no per-route rate limit on the preview) is a pre-production residual.
  - **UX:** approve with changes; every defect is fixed.

**The three outcomes, kept separate:**

| Outcome                           | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 3.8C code acceptance**    | **Accept** (merge after the Owner's review), including the P38C-T1 correction. The full verification, the S31 gate, the mutation checks and the independent reviews show no blocking issue. Open, non-blocking: P38C-T2 to T5.                                                                                                                                                                                                                                                   |
| **Phase 3 functional acceptance** | **Ready for the Owner's decision; not declared here.** All Owner decisions requested in Batch 3.8 now have dispositions. What remains:<br>• the 19 PARTIAL residuals, each named in the matrix (test depth, plus D-8 and D-9 items);<br>• the deferred items: SA24 (Phase 4), SA61–SA62 (D-3) and the safeguarding screens (D-G13 Option A).                                                                                                                                     |
| **Production readiness**          | **Not ready.** Required first:<br>• F8 role split and privilege verification;<br>• F3 (4) sign-off;<br>• D-5 (BUSY audit), D-7 (overlaps query), D-8 (message before activation), D-10 (Next.js ≥ 16.4.5, separately verified);<br>• P38C-L2 (a rate limit on move and impact previews);<br>• the safeguarding screens before any activation (D-G13);<br>• the operator procedures and deployment gate.<br>Safeguarding enforcement stays inactive until the Owner activates it. |

## 1. Executive summary

- **Built and verified.** Phase 3 delivers the following:
  - recurring templates and one-off duties, DST-safe wall time;
  - revisions and all-or-nothing publication with the G7 preview token;
  - overlap detection and authorizations;
  - the supply-coverage lifecycle (EXPLORING / RELEASED, PROPOSED / DRAFT / CONFIRMED);
  - eligibility and safeguarding classification (not activated);
  - workforce-impact resolution, notifications, My Schedule, the Phase 4 expected-work contract, the Salah responsibility slots and timetable;
  - the full management and employee UI.
- **Acceptance matrix (SA1–SA96).** 74 PASS, 20 PARTIAL, 2 NOT IMPLEMENTED (duty groups, SA61–SA62), **0 FAIL**. Every PARTIAL names its residual gap ([`PHASE-3-ACCEPTANCE-MATRIX.md`](PHASE-3-ACCEPTANCE-MATRIX.md)).
- **Batch 3.8 product corrections (approved designs, small, tested):**
  - **PP-L4:** the qualification issue-date rule;
  - **F3 (2):** the withheld `unstaffed` value;
  - **F8 (3):** the weekly invariant-check command;
  - **security review fixes:** M1 (the command's timeout and exit code) and L1 (timetable wording).
- **Performance at S31 full volume.** About 1 M duties, 10,000 coverage requests, 12,000 coverage assignments and 2,000 overlap authorizations, on a separate disposable database.
  - Every ARCHITECTURE §16 target is met.
  - One finding has no target: the organization-wide published overlaps page takes 2.0–2.2 s at worst-case density (F-P1).
- **Security.** The independent review found no Critical or High issues. The Medium (M1) and one Low (L1) are fixed; one Low needs an Owner decision.
- **Test reliability.** The unexplained Batch 3.6 accessibility failure was diagnosed and fixed in the harness: scans could run during a CSS colour transition. The intermittent preview-timing failures were investigated: they correlate with host IO stalls in the test container, not with query plans. The IO source (a spread checkpoint or kernel writeback) is not proven. No threshold was changed.
- **Recommendation.** **Batch 3.8 code: accept with the noted decisions.** **Phase 3 functional acceptance: accept with conditions** (decisions D-G13, D-1 to D-3). **Production readiness: not ready** until the pre-production items in §12 are closed.

## 2. Baseline and branch

| Item               | Value                                                                                                                                                                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline           | `main` at `f4d2db4250085bb1d15a55d156f10345b44639c3` (Batch 3.7, rahilashraf/iok-hrms#35, squash-merged)                                                                                                                                                                                  |
| Branch             | `feature/phase-3-batch-3.8-acceptance`                                                                                                                                                                                                                                                    |
| Authorization      | "Execute Batch 3.8" (Owner, 2026-11-16), with the four instructions in BATCH-3.8-NOTES                                                                                                                                                                                                    |
| Documents reviewed | IMPLEMENTATION-PLAN; ROADMAP; TEST-AND-ACCEPTANCE-PLAN; ARCHITECTURE, REFINEMENTS and CLARIFICATIONS; API-CONTRACTS; PERMISSIONS-AND-SCOPES (the brief's "PERMISSIONS.md" does not exist); DATA-MODEL; OPEN-DECISIONS; every Batch 3.1A–3.7 note, security review and verification report |

## 3. Acceptance matrix (SA1–SA96)

The full table is in [`PHASE-3-ACCEPTANCE-MATRIX.md`](PHASE-3-ACCEPTANCE-MATRIX.md). For each scenario it lists the final requirement, the component, the tests, the layer, the execution result, the Batch 3.8 evidence, the residual gap and the classification.

| Group                   | PASS   | PARTIAL                                            | NOT IMPLEMENTED |
| ----------------------- | ------ | -------------------------------------------------- | --------------- |
| SA1–SA8 recurrence      | 7      | 1 (SA2)                                            | —               |
| SA9–SA14 time zones     | 6      | —                                                  | —               |
| SA15–SA22 publishing    | 8      | —                                                  | —               |
| SA23–SA30 overlaps      | 7      | 1 (SA24)                                           | —               |
| SA31–SA34 multi-program | 2      | 2 (SA32, SA34)                                     | —               |
| SA35–SA42 coverage      | 6      | 2 (SA40, SA42)                                     | —               |
| SA43–SA48 changes       | 5      | 1 (SA47)                                           | —               |
| SA49–SA53 permissions   | 3      | 2 (SA51, SA52)                                     | —               |
| SA54–SA57 concurrency   | 4      | —                                                  | —               |
| SA58–SA60 Phase 4       | 3      | —                                                  | —               |
| SA61–SA80 Revision 2    | 15     | 3 (SA67, SA76, SA79)                               | 2 (SA61, SA62)  |
| SA81–SA96 Revision 3    | 8      | 8 (SA81, SA84, SA85, SA86, SA88, SA90, SA93, SA94) | —               |
| **Total**               | **74** | **20**                                             | **2**           |

No scenario FAILED: no test contradicts an approved requirement. The 22 scenarios that are not PASS fall into three groups.

**A. They prevent Phase 3 functional acceptance unless the Owner decides. An approved behaviour is not built.**

| Scenario                     | Gap                                                                                                             | Decision                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| SA61, SA62 (NOT IMPLEMENTED) | Duty groups and co-teaching (S33, approved) were never built                                                    | D-3: build, defer or withdraw S33 |
| SA24 (PARTIAL)               | Daily "unique / attributed, scheduled not worked" totals are not built (the segments and authorization ids are) | D-1: defer to Phase 4 or build    |
| SA47 (PARTIAL)               | Move future duties does not re-home templates                                                                   | D-2: re-home, end, or accept      |

**B. They need an Owner decision but do not block functional acceptance.** The specified detail is missing only in states that are not live, or only in the UI.

| Scenario | Gap                                                                                                                                                   | Decision                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| SA88     | The R11.2 explanatory message for an unclassified requirement is not built. It matters only after activation, which is not done.                      | D-8: add before activation |
| SA79     | The R6.4 configuration warning on the Scheduling home page is not built. The API behaviour is verified, and the Publication Centre shows the message. | D-9                        |
| SA86     | Not built: a display of UNCLASSIFIED requirements before activation (no G13 UI). The API behaviour is partly asserted.                                | D-G13                      |

**C. Documented deferrals: the behaviour is implemented, and the evidence is thinner than the scenario's full wording.** None shows a defect. Each is listed for follow-up tests and is non-blocking.

| Scenario   | Missing evidence                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| SA2        | An API test of an anchor change                                                                               |
| SA32       | The candidate busy-time check, run as a program-scoped scheduler                                              |
| SA34       | Random-world parity                                                                                           |
| SA40       | The 30/31-day expiring boundary at API level                                                                  |
| SA42       | The one-off overlap rule and the ONE_OFF audit details                                                        |
| SA51       | A substitute releasing their own confirmed cover (the other self-involvement refusals are audited and tested) |
| SA52       | A grant revoked during a publish                                                                              |
| SA67       | T8 stress with coverage operations                                                                            |
| SA76       | Concurrent resolutions sharing a substitute                                                                   |
| SA81       | I9 SINGLE race at 200 laps (100 today), and a JOINT duplicate race                                            |
| SA84       | Two cross-table races, tested sequentially                                                                    |
| SA85       | Stress without coverage operations; restore is verified                                                       |
| SA90       | A multi-person report world                                                                                   |
| SA93, SA94 | Every independence claim for congregations and joint holders                                                  |

Nothing in groups B or C is marked PASS without the evidence the matrix cites.

## 4. Cross-module browser evidence

`apps/web/e2e/phase3-lifecycle.e2e.ts` runs one IOK lifecycle against the real API and browser, with no mocks:

- **World:**
  - programs: Foundation office, Islamic School, Weekend School, Masjid, Full-Time Hifdh;
  - Yasmin (School and Hifdh teacher, with an Employee account);
  - Idris (Imam and office);
  - Sana (School supply teacher, linked to a self-involved scheduler);
  - Omar (Weekend volunteer);
  - School and Hifdh schedulers, and the Owner.
- **Steps 1–3:** identify assignments; create, preview and activate a recurring template in the UI (3 Mondays); review the calendar.
- **Steps 6 and 15a:** a Hifdh duty is published; the School publication is refused with `OVERLAP_UNAUTHORIZED`; the Owner approves a standing overlap in Overlaps; the School scheduler publishes three duties in the Publication Centre (G7).
- **Steps 5 and 7:** editing a published duty creates a pending revision. The employee still sees 08:30–15:30 until it is republished, then 08:30–15:00 and the Hifdh duty in My Schedule.
- **Steps 8–11:**
  - An EXPLORING request for 08:30–11:00 leaves the holder's intervals unchanged; only the Revision 3 `coverSought` flag is set.
  - The picker shows Sana as Eligible; she is proposed for 08:30–10:00.
  - The holder is released and the cover is staged as a draft; nothing changes until publication.
  - The release and the cover are published (G7).
- **Steps 12–13:** expected work. The holder is ORIGINAL 11:00–15:00, with UNCOVERED 10:00–11:00 (SA36 r3). The Hifdh segment carries the authorization id. Sana is COVERAGE 08:30–10:00. The board shows "Uncovered: 10:00–11:00" and "Confirmed".
- **Step 14:** Yasmin receives DUTY_PUBLISHED, DUTY_CHANGED and DUTY_COVERED. The Notification Centre and the open bell popover pass axe.
- **Steps 18–19:** the self-involved scheduler's own duty is refused by the API (`SELF_INVOLVED`). It appears in another scheduler's awaiting queue, and "Review and publish" publishes it.
- **Step 16:** an assignment end with a published duty is resolved in the End dialog (cancel, with the undeliverable acknowledgement).
- **Step 15b:** revoking the overlap approval lists one affected published overlap.
- **Steps 17 and 20:** the revision history; the published state agrees across the database (3 live published School duties, empty invariant view), the API (`/me/schedule`) and the browser (My Schedule).

The 36 Batch 3.7 scenarios, the 30 Batch 3.6 scenarios and every earlier suite remain in the browser run.

## 5. Backend contract verification

- **Contracts:**
  - strict zod schemas (contract unit tests);
  - no attendance, hours, rate or amount fields in any Phase 3 table or response (SA60 scan, new);
  - local fields are authoritative (SA13, new).
- **Every Phase 3 route:** declares its permission (route-protection pinning), denies by default, and returns 404 for hidden records (SA49, SA50).
- **New in 3.8:**
  - `unstaffed` became nullable (F3 (2)), an additive contract change;
  - no other contract changed.

## 6. Database-invariant verification

- **Constraints and triggers.** The exclusion constraints and triggers enforce I1–I9, coverage I3–I5, containment I6, immutable published revisions and append-only history. They are covered by direct-SQL tests (SA21, SA25, SA63–SA66, SA96, SA4 and SA12, the last two new).
- **R10 concurrency suite.** T1 runs 200 laps for each of I1, I2, I8, and now **I3, I4 and I5** (new: exactly one commit per lap; losers 23P01 or 40P01). Also covered: T3–T5 swaps and opposite-order updates, T6 cross-table races, T8 stress, T9 restore.
- **New: SA83.** 66 concurrent service-path calls produced no 5xx and **0 deadlocks** (`pg_stat_database.deadlocks` delta).
- **Invariant view.** It was empty after every suite, after every S31 stage, and after restore.
- **New: periodic check.** `iok-cli schedule-invariants-check` (F8 (3)) is read-only. It took 9.9 s on the full S31 database. Exit codes: 0 when clean, 1 for a violation, 6 when the check could not run.
- **Residuals.** The T8 stress has no coverage operations (SA85); some cross-table races are tested sequentially (SA84).

## 7. Performance against S31

See [`docs/perf/phase-3-3.8.md`](../perf/phase-3-3.8.md). The clean run r5, at S31 full volume:

| Measure                                                                | p50 / p95 (ms)              | §16 target  |
| ---------------------------------------------------------------------- | --------------------------- | ----------- |
| Program week calendar                                                  | 18 / 41                     | ≤ 250 / 600 |
| Person 4-week schedule                                                 | 7 / 10                      | ≤ 100 / 250 |
| `/me/schedule`, 4 weeks                                                | 14 / 22                     | ≤ 100 / 250 |
| Coverage board, 2 weeks (dense, 280 requests)                          | 26 / 38                     | ≤ 300 / 700 |
| Expected segments, one Person, one day                                 | 5 / 7                       | ≤ 30 / 80   |
| Publish a program's 4 weeks (≈ 1,120 changes, G7 re-check under locks) | 1,071 / 1,199 (20 programs) | ≤ 5 s       |
| Publish a dense program-month (2,400 items, 600 coverage requests)     | 2,281                       | ≤ 5 s       |
| Workforce-impact resolution at full volume                             | 183                         | ≤ 5 s       |
| Timetable 558-cell save / resubmit / reassign                          | 1,056 / 67 / 245            | —           |

**Finding F-P1:**

- The organization-wide published overlaps page takes 2.0–2.2 s at worst-case density.
- Cause: a CTE row misestimate leads to a nested-loop self-join of 31 M comparisons (plan in the perf report).
- Decision D-7.

**The preview-timing outlier:**

- It is investigated in the perf report.
- It correlates with host IO stalls (PSI IO peaks of 18.6–21.5 % in all three failed runs, including Batch 3.8 run 2; ≤ 1 % in passing runs). A spread checkpoint was in progress during run 2's stall, but wrote few buffers; the cause is not proven. It is amplified by the p95-of-20-equals-max method.
- It is not a product regression.
- Decision D-6. Thresholds unchanged.

## 8. Security review

See [`BATCH-3.8-SECURITY-REVIEW.md`](BATCH-3.8-SECURITY-REVIEW.md).

- **Result:** no Critical or High findings.
- **M1** (the invariant check's timeout and exit code): fixed and verified.
- **L1** (timetable wording): fixed.
- **L2** (PP-L4 with an unknown issue date): Owner decision D-4.
- **I1–I3:** recorded.

The reviewer re-read the unchanged Phase 3 areas (scope predicates, minors, G7, R6, pay confidentiality, overlaps, workforce impact, notifications, invariants, expected work) and found no regression.

## 9. Accessibility and UX

**axe (WCAG 2.2 AA rule set), now including:**

- the **open notification popover** and the **My Schedule week view** at 1280 and 320 px (the Batch 3.7 gap, closed);
- the lifecycle's Publication Centre, Overlaps, Coverage Board and Notification Centre.

**Every earlier suite** keeps its scans: calendar, drawers and dialogs, templates, timetables, Publication Centre, Coverage Board, candidate picker, Overlaps, impact panel, awaiting queue, My Schedule agenda, Person Schedule section.

**Reliability fix:**

- **Root cause of the unexplained 3.6 failure:** buttons animate their colours (`transition-colors`). A scan taken just as a button becomes enabled measured an in-between colour (2.93:1).
- **Fix:** every axe call now waits for running animations to finish (`settled()` in `e2e/support/ui.ts`). Nothing is skipped; the final state is scanned.
- **Reproduced:** in the lifecycle test before the fix; passing after.

**Keyboard and focus:** Escape returns focus to the bell, and dialogs return focus.

**Also covered:** 320 px reflow, and no unauthorized information in UI states (the BUSY side shows times only; covered in 3.7).

**UX change in 3.8:** organization-managed slots read "Managed by the organization", never a false "Unassigned".

## 10. Backup and restore

- **Check 15** (`scripts/backup-restore-rehearsal.sh`) dumps and restores into a disposable database. It compares fingerprints and verifies guards, triggers and an empty invariant view after restore.
- **New in 3.8:** the fingerprint also covers coverage requests and assignments (with revisions), notifications (with read state) and the published state of every duty. It already covered published duties, revisions, slots, overlap authorizations, publications and items, and audit events.
- No production database was accessed.

## 11. Phase 4 compatibility (ExpectedWorkSegment)

| Requirement                                                                          | Evidence                                                                                                           | Result                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Published duties only; unchanged by drafts                                           | SA58 (`N`), S31 run                                                                                                | Verified                                                           |
| A published RELEASED requirement removes holder responsibility; EXPLORING never does | SA36 r3, SA91 (new), lifecycle steps 8–12                                                                          | Verified. EXPLORING sets only the Revision 3 `coverSought` flag    |
| Confirmed substitutes receive COVERAGE segments                                      | SA35, lifecycle step 12                                                                                            | Verified                                                           |
| Uncovered intervals stay unattributed (`UNCOVERED`, no Person)                       | SA36 r3, lifecycle step 12                                                                                         | Verified                                                           |
| Authorized overlaps are represented (authorization ids on segments)                  | SA24 (partial), lifecycle step 12                                                                                  | Verified for ids. Daily totals are not implemented (D-1)           |
| Stable occurrence revisions; half-open instants                                      | SA58                                                                                                               | Verified                                                           |
| Local-date attribution, overnight and DST                                            | `notifications.int-spec.ts` "25: overnight and DST" (spring night 7 h, attributed to the start date)               | Verified                                                           |
| Responsibility-slot identities preserved                                             | SA59 and SA95 (new): each Salah duty is its own segment with its slot id; an unstaffed slot has no segment         | Verified                                                           |
| Multiple assignments do not imply multiple physical clock-ins                        | Segments are per assignment and expose overlaps with their authorization; Phase 3 records no presence (SA59, SA60) | Verified as a contract. Unique-time computation belongs to Phase 4 |

Nothing in Phase 3 implements clock-in, presence, attendance approval, payroll or kiosks.

## 12. Outstanding production restrictions

| Item                                            | State                                                                                                                                      | Classification                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| PP-L4                                           | Corrected and tested in 3.8; assumptions D-4                                                                                               | Fixed and verified (activation gated by D-4 and D-G13) |
| F3 (2)                                          | Corrected in 3.8                                                                                                                           | Fixed and verified                                     |
| F3 (4)                                          | Re-review recorded (security review I2: residual "holder disappears" channels)                                                             | **Mandatory before production** (Owner sign-off)       |
| F8 (3)                                          | Weekly check command and runbook                                                                                                           | Fixed and verified                                     |
| F8 (1), (2), (4)                                | Two-role split, migration ownership, privilege verification: documented, not applied. The runtime code itself sets the `iok.allow_*` flags | **Mandatory before production**                        |
| P33-14                                          | Visibility rules only                                                                                                                      | **Owner decision before production (D-5)**             |
| SM5                                             | Direct slot-duty edits refused, as approved                                                                                                | Open, non-blocking; revisit before Phase 4             |
| P32-10/F1                                       | Narrowed exception implemented and tested                                                                                                  | Fixed and verified; confirm as final (D-11)            |
| Safeguarding activation                         | Not activated anywhere                                                                                                                     | Owner procedure, after D-4, D-8 and D-G13              |
| Next.js advisory GHSA-mfr8-8qww-v76h (moderate) | Not exploitable in current code                                                                                                            | Upgrade before production (D-10)                       |
| F-P1 overlaps page                              | 2 s at worst-case density                                                                                                                  | Fix before production (D-7)                            |
| 3.4B L2, 3.5 L1/L3, 3.6–3.7 Lows                | Documented                                                                                                                                 | Open, non-blocking                                     |

## 13. G13 — safeguarding administration

- **Backend:** complete and tested: classification report, classification with Owner-only downgrades, Owner-only counts, and one-way Owner-only activation.
- **Screens:** not built.
- **Assessment:** no SA requires a screen, but the approved roadmap listed them for 3.7.
- **Recommendation:** Option A, defer the screens to a pre-activation batch.
- **Option B:** a narrow proposal is in BATCH-3.8-NOTES §3.

This workstream stops at the proposal (**D-G13**).

## 14. Deferred improvements

- **G1, G2, G4, G5, G6** (unchanged).
- **G8–G12:** Owner-approved deferred enhancements.
- **G13:** pending D-G13.
- **Also open:** the SA residuals in the matrix; F-P1; the T8 stress coverage operations.

## 15. Decisions requiring Owner approval

**D-G13, D-1 to D-11.** Each has options, impact and a recommendation in OPEN-DECISIONS §18.

Separate approvals are also needed for:

- merging Batch 3.8;
- final Phase 3 acceptance;
- Phase 4.

## 16. Final verification history

See [`BATCH-3.8-LOCAL-VERIFICATION.md`](BATCH-3.8-LOCAL-VERIFICATION.md) for every run, with failures and retries preserved.

| Run   | Code                         | Result                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `7edfbb9`                    | Check 1 failed (an unformatted docs file). Checks 2–9 passed. The run was interrupted by a container restart during check 10.                                                                                                                                                                                                                                                                                                |
| 2     | `8697a3d` (= `7edfbb9` code) | Check 10: 1,166/1,167 (the preview outlier, p95 3,647 ms, during an IO spike). Check 12: 155/156 (a vacuous `admin.e2e.ts` assertion, fixed). Checks 11 and 12b: the Next.js build gate. Everything else passed.                                                                                                                                                                                                             |
| **3** | **`6930edb`**                | **Checks 1–10, 12 and 13–15 pass**: unit 803/803; integration 1,167/1,167; browser 156/156; audit with no high or critical findings (1 moderate, D-10); 321 commits with no leaks; backup 11/11. **Checks 11 and 12b** were refused by the Next.js build gate at the end of `next build` (after compiling), before any test ran. On the same commit, **build retry 1: pass**, and **second browser pass, retry 2: 156/156**. |

S31 full volume: r5 10/10 (clean). Targeted tests: gap tests 28/28; PP-L4, F3 and CLI suites 60/60; 3 of 3 mutants killed.

## 17. Executable code SHA

**`6930edb72cfe057c2d8ae69b2f4baa7a93989279`**. Every later commit changes documentation only (`git diff 6930edb HEAD -- apps packages scripts` is empty).

## 18–19. Final PR head and Draft PR

Recorded in the Draft PR description, which is the PR head at the time it was opened.

## 20. Recommendation

| Outcome                                 | Recommendation                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Batch 3.8 code acceptance**           | **Accept** (merge after review). The corrections are small, tested and mutation-checked. No Critical or High findings.                                                                                                                                                         |
| **Final Phase 3 functional acceptance** | **Accept with conditions.** The Owner decides D-G13, D-1 (SA24 totals), D-2 (SA47 templates) and D-3 (SA61–SA62 duty groups), and accepts the 20 PARTIAL residuals as documented.                                                                                              |
| **Production deployment readiness**     | **Not ready.** Required first: F8 role split and privilege verification, F3 (4) sign-off, D-4, D-5, D-7, D-8, D-10, the operator procedures (DEPLOYMENT and SECURITY-OPERATIONS) and the deployment gate. Safeguarding enforcement stays inactive until the Owner's procedure. |
