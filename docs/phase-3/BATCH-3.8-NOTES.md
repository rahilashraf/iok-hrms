# Phase 3, Batch 3.8: final integration, performance, security and acceptance — notes

Branch `feature/phase-3-batch-3.8-acceptance`, from `main` at
`f4d2db4250085bb1d15a55d156f10345b44639c3` (Batch 3.7, rahilashraf/iok-hrms#35).

**Authorization:** "Execute Batch 3.8" (Owner, 2026-11-16), with four instructions:

1. **S31 performance:** use a separate disposable database. Do not extrapolate.
2. **Gaps:** record G8–G12 as Owner-approved deferred enhancements, and G13 as approved for scope review only.
3. **G13:** evaluate, and stop that workstream at a proposal if screens are needed.
4. **Small fixes:** small, unambiguous corrections required by approved designs may be implemented with regression tests. Policy changes and expanded scope are escalated.

The permissions reference is `PERMISSIONS-AND-SCOPES.md`; `PERMISSIONS.md` does not exist.

The final report is [`PHASE-3-ACCEPTANCE.md`](PHASE-3-ACCEPTANCE.md). This file records the
working decisions behind it.

## 1. Product changes made in Batch 3.8 (small, approved-design corrections)

| Item       | Approved design                                                                                                                                                                                                                                                     | Change                                                                                                                                                                                                                                                           | Tests                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PP-L4**  | Owner rule 2026-11-12 (OPEN-DECISIONS §13): a qualification whose issue date is later than the duty's start date must not satisfy a requirement; expiry stays checked against the end date; historical and backfilled duties included; mandatory before production. | `scheduling/eligibility.ts`: a qualification issued after the duty's start local date is ignored for that duty (holders and substitutes). `eligibility-enforcement.service.ts` `MET_SQL`: the same clause, so the report, preflight and activation counts agree. | Two new tests in `eligibility-enforcement.int-spec.ts`: one-off creation refused when issued the day after the start, and allowed when issued the same day or undated; an existing (backfilled) duty is blocked at publication and counted by the report. |
| **F3 (2)** | Owner acceptance of 3.1B (OPEN-DECISIONS §10): organization-managed slots must not expose `unstaffed` to program-scoped managers.                                                                                                                                   | `timetable.service.ts`: `unstaffed: null` for an organization-managed slot below organization scope, whatever its holders. Contract: `unstaffed` is nullable. The web reads it only to show "Managed by the organization" (security review L1).                  | `schedules-timetable-access.int-spec.ts`: the protected-holder case now expects `null`. A new test covers a visibly staffed organization slot (`null`), a program slot (boolean) and organization readers (unchanged).                                    |
| **F8 (3)** | ARCHITECTURE-CLARIFICATIONS R10.3 C-f ("operationally weekly"); OPEN-DECISIONS §10–11 assign periodic verification to 3.8.                                                                                                                                          | A new read-only operator command, `iok-cli schedule-invariants-check` (JSON report of codes, counts and ids; exit 1 on any violation), plus a weekly runbook entry in `SECURITY-OPERATIONS.md`.                                                                  | A CLI unit test, and `schedule-invariants-cli.int-spec.ts` on a scratch database: exits 0 when the database is clean; a containment violation forced by SQL exits 1 with `I6` and the id; nothing is written.                                             |

**Assumptions to confirm (PP-L4):**

- An unknown issue date (`issued_on` null) is not "later", so it still satisfies the requirement, as the rule is worded.
- The rule applies to every tier: an ADVISORY requirement met only by a later-issued qualification warns as unmet.
- The Phase 2 "today" eligibility display is unchanged.

## 2. Test-infrastructure changes (not product changes)

- `apps/api/test/s31-acceptance.perf-spec.ts` and `vitest.perf.config.ts`, run with `pnpm test:perf:s31`. This is the S31 full-volume run on its own scratch database. It is not part of `test:integration`.
- `apps/api/test/phase3-acceptance-gaps.int-spec.ts`: targeted tests for the acceptance-matrix gaps (see the matrix).
- `apps/web/e2e/phase3-lifecycle.e2e.ts`: the cross-module lifecycle browser test (brief §3).
- `scripts/backup-restore-rehearsal.sh`: the fingerprint now also covers coverage requests and assignments (with revisions), notifications and the published state of every duty.

## 3. G13 — safeguarding administration screens (scope review; Owner decision required)

**Backend (complete and tested):**

| Function                    | Route                                                              | Authority                                                                                                                                                                                                                  | Tests                                 |
| --------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Classification report       | `GET /organization/eligibility-requirements/classification-report` | `organization.read`; counts withheld without organization-wide `documents.read` (P34A-17)                                                                                                                                  | `eligibility-enforcement.int-spec.ts` |
| Classify                    | `POST /organization/eligibility-requirements/:id/classify`         | First classification to BLOCKING needs `organization.manage`. Any move to ADVISORY (from UNCLASSIFIED, R-1, or from BLOCKING) needs the Owner-only `organization.manage_safeguarding`. Audited old → new, with the reason. | same                                  |
| Activation state and counts | `GET /organization/scheduling-eligibility`                         | Blocked-duty counts are Owner-only                                                                                                                                                                                         | same                                  |
| Activation                  | `POST …/activate`                                                  | Owner only. Refused while any requirement is UNCLASSIFIED or when `expectedBlockedDuties` differs. One-way, audited.                                                                                                       | same, SA87                            |

**Web today:**

- The Phase 2 requirement form sets enforcement on creation (P34A-13).
- There are no report, classify or activation screens, and nothing in the web calls activation.

**Assessment:**

- SA86–SA90 are API-level assertions and are met by API tests. The matrix lists the gaps that remain.
- No SA requires a screen.
- However, the approved ROADMAP Revision 3 assigned "Classification report and activation pages (Owner)" to Batch 3.7, and the Owner's 3.7 brief did not include them. So the screens are an approved roadmap deliverable that has not been delivered; they are not an acceptance-test failure.
- Activation must not happen before PP-L4 (now corrected here) and the production gate, and it is an operator procedure (R11.3) that the API already supports.

**Recommendation:**

- **Option A (recommended):** accept Phase 3 without the screens. Record G13 as deferred to a small pre-activation batch, which runs before any production activation.
- **Option B:** authorize a narrow Batch 3.8b UI now (the proposal below).

**Option B — proposal (not implemented; awaiting the Owner's decision):**

- **One page,** `/organization/safeguarding`, under Organization:
  - visible with `organization.read`;
  - the activation panel is visible to the Owner only;
  - the API remains the authority.
- **Section 1, classification report:**
  - shows each requirement's type, scope (program, position, engagement kind), dates, enforcement and counts (applicable, unmet today, unmet future duties, blocked if blocking);
  - counts read "withheld" when the API returns `null`;
  - UNCLASSIFIED rows are listed first with a warning badge;
  - nothing is labelled advisory unless it is ADVISORY.
- **Section 2, classify:**
  - a per-row dialog (BLOCKING or ADVISORY) with a required reason;
  - the options are offered by permission: ADVISORY only with `organization.manage_safeguarding`;
  - the API's refusal is shown as returned;
  - the dialog never changes activation.
- **Section 3, activation (Owner only):**
  - shows the current state and the blocked-duty counts from the API;
  - activation is disabled while any requirement is UNCLASSIFIED;
  - it requires typed confirmation of the expected blocked-duty count, which is sent as `expectedBlockedDuties`;
  - a final confirmation dialog states that activation is one-way;
  - it is never triggered by page load, never in tests except on a scratch database, and never automatic.
- **Tests:**
  - browser tests: a reader sees no activation panel, an Admin cannot choose ADVISORY, opening the page as the Owner changes nothing (state unchanged), and stale counts are refused;
  - axe and 320 px reflow.
- **Impact:** frontend only, no API change. About one page and three dialogs, with their tests.

## 4. Pre-production safeguards — classification

| Item                                                         | State in 3.8                                                                                                                                                                                                                                            | Classification                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| PP-L4                                                        | Corrected and tested (§1).                                                                                                                                                                                                                              | **Fixed and verified.** It still gates activation in production, together with G13.                                  |
| F3                                                           | (1) operational rule; (2) corrected (§1); (3) holds; (4) re-review recorded in the security review. Residual: a program reader still sees the holder disappear (Phase 2 behaviour).                                                                     | **(2) fixed and verified; (4) mandatory before production.**                                                         |
| F8                                                           | (3) periodic check implemented (§1). (1)(2)(4) role split and privilege verification are documented in SECURITY-OPERATIONS.md (B13-5) but not applied. The runtime code sets the `iok.allow_*` bypass flags itself, so the role split cannot stop them. | **(3) fixed and verified; (1)(2)(4) mandatory before production.**                                                   |
| P33-14                                                       | Visibility rules only (BUSY sides carry times only). There is no read audit, per-Person rate limit or monitoring.                                                                                                                                       | **Requires an Owner decision before production.** The cheapest step is an audit event when a BUSY side is disclosed. |
| SM5                                                          | Editing a slot duty directly is refused, as approved, and tested.                                                                                                                                                                                       | **Open, non-blocking.** Revisit before Phase 4.                                                                      |
| P32-10/F1                                                    | The narrowed workforce-impact publication exception is implemented and tested.                                                                                                                                                                          | **Fixed and verified.** Recommend the Owner confirm it as final.                                                     |
| 3.4B L2 (self-prepared cancellation cascade)                 | Open (Low).                                                                                                                                                                                                                                             | Open, non-blocking.                                                                                                  |
| 3.5 L1 (read consistency), L3 (notification direct-SQL gaps) | Open (Low).                                                                                                                                                                                                                                             | Open, non-blocking. F8's role split is the real mitigation for L3.                                                   |
| 3.6/3.7 Low and Info residuals                               | Documented in their reviews.                                                                                                                                                                                                                            | Open, non-blocking.                                                                                                  |

## 5. Security review fixes (BATCH-3.8-SECURITY-REVIEW.md)

| Finding                                                                                                                    | Fix                                                                                                                             | Verified by                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1:** the invariant check timed out at S31 volume (Prisma's 5 s default), and a timeout returned the violation exit code | `$transaction(…, { timeout: 600_000, maxWait: 30_000 })`; failures exit `6` (`EXIT.checkNotRun`) and print only the error class | `schedule-invariants-cli.int-spec.ts` (exit 0, exit 1 with I6, exit 6 on an unreachable database); S31 r5: 9.9 s on the full database, exit 0 |
| **L1:** "Unassigned" was shown for an organization-managed slot whose staffing is withheld                                 | "Managed by the organization" when `unstaffed === null` and no holder is visible (`timetable-page.tsx`)                         | Code; covered by typecheck and lint                                                                                                           |
| **L2:** PP-L4 with an unknown issue date                                                                                   | Owner decision D-4                                                                                                              | —                                                                                                                                             |

## 6. Test reliability (brief §8): causes found and changes made

| Issue                                                          | Cause                                                                                                                                                                                                    | Change (test infrastructure only; no assertion weakened)                                                                                         |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unexplained Batch 3.6 axe failure (Publication Centre 19–21)   | Buttons animate their colours (`transition-colors`); a scan taken right after a button became enabled measured an intermediate colour (2.93:1). Reproduced deterministically by the lifecycle test.      | `settled(page)` in `e2e/support/ui.ts`: each axe scan waits for running animations and transitions to finish. Applied to all 9 suites that scan. |
| Intermittent program-month preview p95 failures                | IO stalls in the test container coinciding with the measurement window (PSI peaks 18.6–21.5 %), amplified by the max-sample "p95" method. The query itself is unchanged. See `docs/perf/phase-3-3.8.md`. | None. Threshold unchanged; Owner decision D-6.                                                                                                   |
| Performance fixture position mismatches (`POSITION_DIFFERENT`) | Supply substitutes seeded with a different position than the holders; the API correctly requires an acknowledgement.                                                                                     | The S31 harness acknowledges exactly the warnings the preview lists, with a reason (as a publisher does). The integration smoke is unchanged.    |
| Synthetic Person-name collisions (`test/support/work.ts`)      | Short random suffixes can create a probable-duplicate name (409) across long-lived databases.                                                                                                            | Not reproduced in any 3.8 run (fresh databases). Left unchanged; it remains a known, low-frequency issue.                                        |
| Gap-test overlap with a perf run                               | The gap-test agent's first run overlapped S31 run r4.                                                                                                                                                    | r4 is reported only as a disturbed comparison run; r5 is the clean run.                                                                          |
