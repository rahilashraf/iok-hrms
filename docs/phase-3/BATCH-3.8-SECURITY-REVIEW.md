# Phase 3, Batch 3.8 — Independent Security Review (complete Phase 3 feature set)

**Reviewer:** an independent, read-only review agent. It made no edits, commits, integration
or browser tests. It ran the unit tests in `src/cli` and `src/scheduling` (11 files, 70 tests,
all passed).

**Date:** 2026-11-16.

**Scope:** the complete Phase 3 Scheduling and Supply Coverage feature set at `71fa905`. That
includes the Batch 3.8 product changes:

- PP-L4 (`eligibility.ts`, `MET_SQL`);
- F3 (2) (`timetable.service.ts`, the nullable `unstaffed` contract);
- the read-only `iok-cli schedule-invariants-check`.

The checklist covered:

- scope predicates and cross-program leakage;
- minors' whereabouts;
- safeguarding authority;
- the G7 token;
- self-publication and the awaiting queue;
- pay confidentiality and candidate enumeration;
- overlap approval;
- workforce-impact tokens and the P32-10/F1 boundary;
- notification IDOR and relinking;
- database invariants, concurrency and audit immutability;
- Phase 4 expected-work isolation;
- the new command.

**Result:** **no Critical or High findings**, 1 Medium, 2 Low and 3 Informational.

| Finding                                                                                            | Severity | Status                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1 — the invariant check timed out at S31 volume, and a timeout returned the "violation" exit code | Medium   | **Fixed in `6ace9e1`.** The transaction now has `timeout: 600_000` and `maxWait: 30_000`. A failure to run exits `6` (`EXIT.checkNotRun`), never `1`, and prints only the error class. Verified: `schedule-invariants-cli.int-spec.ts` (exit 0, exit 1 with I6, exit 6 on an unreachable database), and the S31 run r5, where the command took **9.9 s** on the full database and exited `0`. |
| L1 — the timetable page said "Unassigned" for an organization-managed slot whose state is withheld | Low      | **Fixed in `6ace9e1`.** The page shows "Managed by the organization" when `unstaffed` is `null` and no holder is visible.                                                                                                                                                                                                                                                                     |
| L2 — PP-L4 is not applied when the issue date is unknown                                           | Low      | **Owner decision (D-4).** This is the documented assumption: an unknown issue date is not "later". Options: require `issued_on` for types used by BLOCKING requirements, or report an "issue date unknown" finding.                                                                                                                                                                           |
| I1 — the CLI is read-only, its output is minimal, and it prints raw error messages                 | Info     | Raw messages are no longer printed (fixed with M1).                                                                                                                                                                                                                                                                                                                                           |
| I2 — other F3 residual channels (revision, version and holder list changes)                        | Info     | Accepted residual class ("holder disappears"); recorded for the F3 (4) pre-production re-review.                                                                                                                                                                                                                                                                                              |
| I3 — the PP-L4 substitute check uses the covered duty's start date                                 | Info     | Fails closed and matches the rule's wording. Recorded.                                                                                                                                                                                                                                                                                                                                        |

The reviewer's report follows unchanged (file references are to `71fa905`).

## Findings

### M1 (Medium): the invariant check times out at S31 volume, and a timeout gives the same exit code as a violation

- Evidence:
  - `apps/api/src/cli/iok-cli.ts:323-327` runs the view in `prisma.$transaction(async (tx) => …)`
    with no options.
  - In Prisma 7.10.1 an interactive transaction times out after 5 s by default
    (`timeout??5e3` in the runtime). `PrismaService` (`src/prisma/prisma.service.ts`) sets no
    `transactionOptions`.
  - The view's full scan at S31 volume is documented at **5.8–7.0 s**
    (`BATCH-3.1B-LOCAL-VERIFICATION.md:167`, `BATCH-3.2-LOCAL-VERIFICATION.md:145`, and the
    migration comment `20261123130000_supply_coverage/migration.sql` at I9P). That was before
    the coverage unions were added.
  - `schedule-invariants-cli.int-spec.ts` runs only on a near-empty scratch database. The S31
    perf spec queries the view directly and never runs the CLI.
- Failure scenario:
  - At production scale, every weekly run aborts with "Transaction already closed / timeout".
  - The catch block at `iok-cli.ts:348-352` returns `EXIT.failure` (1), the same code as "violations found" (`:345`).
  - Operators therefore get a weekly false alarm, learn to ignore exit 1, and a real violation goes unnoticed.
  - F8 (3) is the compensating detection control while the F8 role split (items 1, 2, 4) is still not applied, so losing it matters.
- Fix:
  - Pass `{ timeout: 120_000, maxWait: 10_000 }` to `$transaction`. Optionally add `SET LOCAL statement_timeout`.
  - Return a distinct exit code for execution errors, for example a new `EXIT.checkFailed`, separate from "violations found" (1).
  - Run the CLI once in the S31 perf spec.

### L1 (Low): the web shows "Unassigned" for an organization-managed slot whose holder is withheld (works against F3 (2))

- Evidence:
  - `apps/web/src/components/scheduling/timetable-page.tsx:454-455` (`holderText` returns `'Unassigned'` for an empty `holders`).
  - It is rendered at `:538-540` whatever `slot.management` and `slot.unstaffed` are.
  - The API now deliberately withholds the staffing state (`timetable.service.ts:336-340`, `unstaffed: null`).
- Scenario:
  - A program-scoped reader or manager looks at an ORGANIZATION Salah slot whose only holder is age-protected.
  - The page states the slot is "Unassigned", although it is staffed.
  - The API withholds the state, but the UI asserts a (false) state instead.
  - This can trigger duplicate staffing requests or a mistaken "no Imam" report. It also keeps the "holder disappeared" signal that F3 is trying to dampen (an accepted residual, but the wording makes it explicit).
  - No true data is disclosed.
- Fix: when `slot.unstaffed === null` (or `management === 'ORGANIZATION'` below organization scope) and no holders are shown, render "Managed by the organization" instead of "Unassigned".

### L2 (Low): PP-L4 is bypassed when there is no issue date (`issued_on` null); the issue date is optional and can be cleared by a correction

- Evidence:
  - `eligibility.ts:240` and `eligibility-enforcement.service.ts:42` treat `issued_on IS NULL` as satisfying the rule.
  - `issuedOn` is optional on create and correct (`packages/contracts/src/documents.ts:423,434`).
  - A correction bumps the version and needs re-verification (`qualifications.service.ts:203-238`), so a bypass needs a verifier. It is not open to the subject Person alone.
- Scenario:
  - A police check obtained in December is entered or corrected without an issue date, then verified.
  - It now satisfies a BLOCKING requirement for backfilled September duties, which is exactly what the Owner rule of 2026-11-12 forbids.
  - The engine and the report agree on this (they are consistent), so nothing flags it.
- This matches the assumption recorded in BATCH-3.8-NOTES §1 ("to confirm"). It is raised so the Owner confirms it explicitly before activation.
- Fix (if the Owner decides so):
  - require `issued_on` for qualification types referenced by a BLOCKING requirement, or report an `ISSUE_DATE_UNKNOWN` finding;
  - audit clearing of `issued_on` as a distinct action.

### I1 (Info): CLI output and read-only guarantee verified

- `SET TRANSACTION READ ONLY` is the first statement in the interactive transaction (`iok-cli.ts:324`).
- The command takes no arguments (`:306-309`).
- Only `invariant` and `entity_id` are selected; the view's `detail` column is not printed. Ids are capped at 50 per code, and counts are complete.
- No module has `onModuleInit` or `onApplicationBootstrap` hooks (grep), so booting `AppModule` writes nothing.
- `error.message` is printed raw to stderr (`:350`). Prisma or pg errors can contain the host or database name. This is acceptable for an operator terminal, but avoid piping it to shared alert channels.

### I2 (Info): F3 residual channels besides `unstaffed`

- Below organization scope, an ORGANIZATION slot still shows `revision`, `version`, `pending` and a `holders` list that becomes empty when a protected holder is assigned or reassigned (`timetable.service.ts:325-353`).
- These are the same class as the accepted "holder disappears" residual. F3 (4) re-review: requirement (2) is implemented correctly for both the working and the published views (`management` comes from the published revision for non-managers, `:242`).
- Organization-scope readers keep the boolean and `hiddenHolders`, as designed.

### I3 (Info): PP-L4 conservatism for partial or overnight coverage

- `evaluateSubstitutes` uses the covered duty's start date (`eligibility.ts:163-170`), not the coverage interval's start date.
- A qualification issued after the duty's start, but before a later partial coverage window or the second day of an overnight duty, is refused.
- This fails closed and is consistent with the rule's wording ("the duty's start date"). Note it for Owner awareness.

## Verified, no new finding (checklist 1–11)

1. **PP-L4 correctness and consistency:**
   - The engine (`eligibility.ts:230-242`) and `MET_SQL` (`eligibility-enforcement.service.ts:37-45`) apply identical clauses: issued ≤ start local date; expiry ≥ end local date; latest verification of the current version is VERIFIED; status ACTIVE.
   - Every `MET_SQL` caller supplies `d.local_date`:
     - the report's `unmet_today` (`:253`) uses today;
     - `futureDutiesSql` WORKING uses `o.local_date`;
     - `futureDutiesSql` PUBLISHED uses the revision's `rv.local_date`.
   - Every scheduling path goes through `evaluateDuties` or `evaluateSubstitutes`: one-off creation (`scheduling.service.ts:1715`), publication preview and publish (`publication.service.ts:656,1007`), the publication writer (`publication-writer.ts:281`), workforce-impact successors and reassignment (`workforce-impact.service.ts:1515,1538`), and coverage candidates and confirmation (`coverage-substitute.ts:225,438`). Holders and substitutes are both covered.
   - Activation stays Owner-only (`organization.manage_safeguarding`), under the exclusive lock, with an echo of the counts.
2. **F3 (2):** only `unstaffed` changed. The contract is nullable (`schedules.ts:680`), and the web does not parse the field (grep).
3. **Notifications:**
   - Every query is bound to `recipient_person_id` of the link resolved in the transaction (`notifications.service.ts:70,96,109`). The `/read` IDOR returns 404.
   - Details are built from published duty revisions, and coverage times are immutable by trigger (`supply_coverage/migration.sql:356-371`).
   - Names are gated by `read_minors`.
4. **Expected work:** `forPerson` is published-only. The HTTP view filters each segment and each overlap side by the read predicate, and `coverSought` is shown only with working access (`expected-work.service.ts:63-118`). No attendance or pay data is involved.
5. **Workforce-impact publication exception (P32-10/F1):** successors are published only with `schedules.publish` coverage, ORGANIZATION slots need organization scope, overlap and eligibility holds apply (`workforce-impact.service.ts:1490-1520`), and an ineligible REASSIGN is refused.
6. **Invariant view:** the CLI only reads it. The DB guards (exclusion constraints and immutability triggers on coverage) are unchanged in 3.8.

Areas 1, 4, 5, 6 and 9 of the brief (scope predicates, G7, R6, the awaiting queue, pay-arrangement confidentiality, overlap self-approval, lock ordering) were not changed in Batch 3.8. A sampled re-read found no regression, and the earlier batch reviews' conclusions stand.
