# Phase 3, Batch 3.4A — Eligibility Enforcement for Scheduling (Backend)

**Scope:** the **eligibility tiers** for scheduling, which are:

- the R11 classification of requirements and the one-way activation of enforcement;
- the R3 three-tier evaluation, using Phase 2's derived eligibility on each duty's own dates;
- **S35 checks of original holders at every publication**;
- immutable eligibility **snapshots** (S28);
- eligibility checks on one-off duties (Scenario F) and on workforce-impact successors.

**Authorization and baseline:** authorized on 2026-11-11 as the first half of Batch 3.4, by owner decision Q1 (split 3.4A/3.4B), on `main` at `534c2c81` (the Batch 3.3 squash merge, PR #30).

**Not in this batch:**

- Coverage requirements and assignments, the R12 lifecycles, the board, candidates, coverage publication and the R4 coverage impact are **Batch 3.4B**.
- No notifications (3.5) and no frontend (3.6/3.7), apart from one Phase 2 compatibility field (P34A-13).

**Related documents:**

- verification: [`BATCH-3.4A-LOCAL-VERIFICATION.md`](BATCH-3.4A-LOCAL-VERIFICATION.md);
- security review: [`BATCH-3.4A-SECURITY-REVIEW.md`](BATCH-3.4A-SECURITY-REVIEW.md);
- performance: [`../perf/phase-3-3.4a.md`](../perf/phase-3-3.4a.md).

## Owner decisions taken before implementation (2026-11-11)

| ID  | Question                            | Decision                                                                                                                                                                                          |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | How to deliver Batch 3.4            | **Split into 3.4A and 3.4B**, as two sequential Draft PRs with separate review, verification and approval gates. 3.4A is this batch. 3.4B is coverage.                                            |
| Q2  | PROPOSED → DRAFT coverage (3.4B)    | New `POST /schedules/coverage-assignments/:id/stage {version, acknowledgeWarnings?}`. It needs a `RELEASED` requirement in the working copy, and it re-runs the eligibility and exclusion checks. |
| Q3  | Overlaps created by coverage (3.4B) | `ONE_TIME` overlap authorizations may also name coverage assignments, with the approved interval recorded as for duties (O1). This needs an additive migration on the 3.3 tables.                 |
| Q4  | Releasing confirmed coverage (3.4B) | **Staged until published**, as every other schedule change (S7).                                                                                                                                  |

## Design choices made while implementing (✅ all Owner-approved 2026-11-12)

The owner approved P34A-1 … P34A-17 on 2026-11-12 (see [`OPEN-DECISIONS.md` §13](OPEN-DECISIONS.md)). The P34A-13 frontend exceptions are not to be expanded. P34A-15 resolves the S43 gap. P34A-17's privacy restrictions are kept.

| ID      | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P34A-1  | **Classification is the only way to change `enforcement`.** There is no `PATCH` of requirements in Phase 2, and the 3.4A migration adds none. `POST …/:id/classify` with the same value returns `409`. Its body is `{version, enforcement, reason}`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| P34A-2  | **Disclosure.** API responses (findings, problems, `NOT_ELIGIBLE`) carry only the requirement, its qualification type name, its classification and an outcome of `UNMET` or `EXPIRING_SOON`. The exact state (missing, unverified or expired) and the qualification and verification ids are `documents.read` information in Phase 2, so they are kept **only in the immutable snapshot**.                                                                                                                                                                                                                                                                     |
| P34A-3  | **Snapshots for every publication kind.** Every live published duty gets a snapshot, in manual, impact-resolution and discard publications alike, and **also before activation** (marked `NOT_ACTIVE`). Each snapshot holds the requirements evaluated, their enforcement, the state, the qualification and verification ids, the date evaluated and the eligibility acknowledgements. Snapshots are append-only with the publication items. **Exception (security review L1):** a `DISCARD` republishes the restored, already-live values without the gate. It widens nothing, and its snapshot records the evaluation truthfully.                            |
| P34A-4  | **The duty's dates** (R3.3). A requirement applies by the duty's frozen program and position, the engagement kind, and the attribution date. A qualification must still be valid on the duty's **end local date**, so an overnight duty is checked against the day after it starts. `EXPIRING_SOON` means within 30 days of that end date.                                                                                                                                                                                                                                                                                                                     |
| P34A-5  | **Before activation** nothing blocks or warns. The preview shows every finding and `eligibilityEnforcement: NOT_ACTIVE`, and each publication records `NOT_ACTIVE` (R11.4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| P34A-6  | **One-off duties (Scenario F, ARCHITECTURE §6.4).** Once enforcement is active, `POST /schedules/occurrences` and `/bulk` refuse a holder who fails a blocking or unclassified requirement with `422 NOT_ELIGIBLE`. Advisory or expiring findings need `acknowledgeWarnings`, otherwise the request gets `409 WARNINGS_UNACKNOWLEDGED`. Template materialization is not checked when duties are created; publication checks every duty (S35).                                                                                                                                                                                                                  |
| P34A-7  | **Workforce impact (R4.7 step 5).** Once enforcement is active, a `REASSIGN` target that fails a blocking requirement is refused with `422 NOT_ELIGIBLE`, and nothing is written. Successors from attribution or moves that would fail a requirement, or would carry a warning nobody can acknowledge, **stay drafts** for a publisher. This narrows the 3.2 F1 publication exception further and never widens it.                                                                                                                                                                                                                                             |
| P34A-8  | **Locks.** Classification and activation take the **exclusive** access lock, so a publication (which holds it shared) sees one consistent rule set. Creating or ending a requirement keeps the Phase 2 shared lock. A requirement created at the same moment as a publication applies from the next publication. This is recorded as a residual.                                                                                                                                                                                                                                                                                                               |
| P34A-9  | **Preflight report** (`organization.read`). It gives counts only, per current or upcoming requirement: applicable current and upcoming assignments; holders unmet today; future working duties unmet on their dates; and future published duties that would be blocked if the requirement were `BLOCKING`. The drill-down (R11.3 step 2) is deferred.                                                                                                                                                                                                                                                                                                          |
| P34A-10 | **State endpoint** (`organization.read` **or** `schedules.read`, so schedulers can see the banner). **Amended by the security review:** the caller needs a **non-SELF** grant of either permission (L5). `activatedById` is returned only with organization-wide `organization.read`. `pendingCounts` is returned only to `organization.manage_safeguarding` holders, and only before activation (M4).                                                                                                                                                                                                                                                         |
| P34A-11 | **Activation counts**, which the operator must echo: future published duties and future working duties whose holder fails a `BLOCKING` or unclassified requirement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| P34A-12 | **New codes.** Errors: `422 NOT_ELIGIBLE`, `409 CLASSIFICATION_INCOMPLETE`, `409 ACTIVATION_COUNTS_CHANGED`. Publication problems: `SAFEGUARDING_REQUIREMENT_UNMET`, `REQUIREMENT_UNCLASSIFIED`, each with an optional `requirementId`. Warnings: `ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING`.                                                                                                                                                                                                                                                                                                                                                      |
| P34A-13 | **Phase 2 compatibility (deviation from "backend only").** Creating a requirement now needs `enforcement` (R11.5), so the existing Phase 2 requirement form gains one required **"Scheduling enforcement"** select (Blocking or Advisory). Without it the existing UI would break. **Also (`dd9c58e`):** permission keys in the role editor and role view, and audit action names, wrap at narrow widths (`break-all`). Without that, the new 32-character `organization.manage_safeguarding` key made `/roles/new` overflow at 320 px (WCAG 1.4.10). Nothing else changed in the frontend.                                                                    |
| P34A-14 | A requirement whose qualification type is **inactive** is still evaluated, as in the Phase 2 display.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| P34A-15 | **Ending a `BLOCKING` or unclassified requirement is Owner-only** (security review H1). Ending it and re-creating it as `ADVISORY` would otherwise side-step the Owner-only downgrade. It needs `organization.manage_safeguarding`, re-read under the lock; refusals are `403` and audited. Ending an `ADVISORY` requirement is unchanged. **Owner decision (2026-11-12): this resolves the S43 gap. Ending a mandatory requirement is a security-sensitive operation, equivalent to weakening its enforcement.** **R-1 (`eff499b`):** `UNCLASSIFIED` → `ADVISORY` is Owner-only as well, so an unclassified requirement cannot be made endable by a delegate. |
| P34A-16 | **Acknowledgement reason** (security review M1, R3.2). Acknowledging `ELIGIBILITY_ADVISORY_UNMET` or `QUALIFICATION_EXPIRING`, on publish or one-off creation, requires `eligibilityAcknowledgementReason` (otherwise `400`). The reason is redacted, stored in each snapshot as `acknowledgementReason`, and audited. One-off acknowledgements are audited as `schedule.eligibility.acknowledged`, per duty.                                                                                                                                                                                                                                                  |
| P34A-17 | **Deviation from R11.3: report counts withheld** (security review M3). The report's per-requirement counts can identify a person when a requirement covers one or two holders. Counts are returned only to callers with **organization-wide `documents.read`**. Other `organization.read` callers get the rows with `null` counts and `countsWithheld: true`.                                                                                                                                                                                                                                                                                                  |

## Database (`20261122120000_eligibility_enforcement`; additive, forward-only)

- **Enums:** `requirement_enforcement` (`UNCLASSIFIED`, `BLOCKING`, `ADVISORY`) and `eligibility_enforcement_state` (`NOT_ACTIVE`, `ACTIVE`).
- **`eligibility_requirements.enforcement`:**
  - `NOT NULL`;
  - existing rows are backfilled to `UNCLASSIFIED`, and the default is then dropped;
  - a trigger refuses `UNCLASSIFIED` on any new row or as a change target;
  - indexed.
- **`scheduling_settings`** (a singleton): the activation's time, actor, reason and echoed counts.
  - The CHECK requires all four together.
  - A trigger makes it one-way: no change and no clearing after activation, and version + 1 on every change.
  - It is never deleted or truncated.
- **`schedule_publications.eligibility_enforcement`** (default `NOT_ACTIVE`) and **`schedule_publication_items.eligibility_snapshot`** (jsonb). Both fall under the existing append-only guards.
- **Permission `organization.manage_safeguarding`:** ACTIVE, RESTRICTED, ORGANIZATION scope only, **non-delegable**, granted to **OWNER only** (S43).

## API

| Route                                                              | Access                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /organization/eligibility-requirements`                      | `organization.manage` (unchanged)                 | **`enforcement` is required** (`BLOCKING` or `ADVISORY`); `UNCLASSIFIED` or a missing value returns `400`.                                                                                                                                                                                                                                                                              |
| `POST /organization/eligibility-requirements/:id/classify`         | `organization.manage`                             | `BLOCKING` → `ADVISORY` and, since R-1 (`eff499b`), `UNCLASSIFIED` → `ADVISORY` also need `organization.manage_safeguarding` (otherwise `403`, audited as `eligibility:downgrade` or `eligibility:unclassified_advisory`). `UNCLASSIFIED` → `BLOCKING` needs only `organization.manage`. Audited as `organization.eligibility_requirement.classified` with `{from, to}` and the reason. |
| `GET /organization/eligibility-requirements/classification-report` | `organization.read`                               | Counts only (P34A-9), and only for organization-wide `documents.read` (P34A-17).                                                                                                                                                                                                                                                                                                        |
| `POST /organization/eligibility-requirements/:id/end`              | `organization.manage` (unchanged)                 | Ending a `BLOCKING` or unclassified requirement also needs `organization.manage_safeguarding` (P34A-15).                                                                                                                                                                                                                                                                                |
| `GET /organization/scheduling-eligibility`                         | `organization.read` or `schedules.read`, non-SELF | `state`, `unclassified`, `activatedAt`; `activatedById` only with organization-wide `organization.read`; `pendingCounts` only for `organization.manage_safeguarding` before activation (P34A-10).                                                                                                                                                                                       |
| `POST /organization/scheduling-eligibility/activate`               | `organization.manage_safeguarding` (Owner)        | Body `{reason, confirmation: "ENFORCE ELIGIBILITY", expectedBlockedDuties}`. Refused with `CLASSIFICATION_INCOMPLETE`, or with `ACTIVATION_COUNTS_CHANGED` (current counts attached), or `409` when already active. Audited `organization.scheduling_eligibility.activated`.                                                                                                            |
| Publication preview, publish, history                              | (unchanged)                                       | Additions: `eligibilityEnforcement`; preview `eligibility` findings; the new problems and warnings; publish `eligibilityAcknowledgementReason` (P34A-16).                                                                                                                                                                                                                               |
| `POST /schedules/occurrences` and `/bulk`                          | (unchanged)                                       | `acknowledgeWarnings?` (P34A-6) and `eligibilityAcknowledgementReason?` (P34A-16).                                                                                                                                                                                                                                                                                                      |

## Safeguards

- **No override (S35):** a blocking failure is a blocking problem with no acknowledgement path. An unclassified requirement is never treated as advisory (R11.2).
- **Authority (S43):** a downgrade, ending a blocking requirement (P34A-15) and activation each need the Owner-only, non-delegable permission, checked inside the transaction against grants re-read under the lock.
- **Revocation races (security review M2, acceptance round):** deterministic race tests revoke a grant after the route guard has passed but before the transactional recheck. The barrier is the access-control lock, and the wait is observed in `pg_locks`. The tests cover classification (`organization.manage`), the `BLOCKING` → `ADVISORY` downgrade and ending a `BLOCKING` requirement (Owner grant). Each is refused, nothing changes, and no success audit event is committed. Activation and requirement creation are raced as well, and the barrier verifies its own race window. Mutants E25–E30 prove that the tests exercise the recheck itself.
- **One-way activation:** enforced by the API and by the database.
- **History:** snapshots are append-only. Later changes to qualifications or verifications never rewrite them; this is tested by archiving the qualification afterwards.
- **Minimal disclosure:** see P34A-2. The report and the counts never name a person.

## Residual risks carried forward (none resolved by this batch; classified 2026-11-12)

- **F3** and **F8:** accepted residual risks; the pre-production items remain open.
- **P33-14:** accepted with conditions; the monitoring and anti-probing items for pre-production remain open.
- **SM5:** future design item.
- **P32-10 / F1:** the workforce-impact publication exception is narrowed by P34A-7, never widened.
- **New in this batch:**
  - the requirement create/end race (P34A-8);
  - the report drill-down is deferred (P34A-9);
  - a production go-live requires activation before staff schedules are published from real data (R11.4, deployment checklist);
  - **from the security review** ([`BATCH-3.4A-SECURITY-REVIEW.md`](BATCH-3.4A-SECURITY-REVIEW.md)):
    - L1: `DISCARD` republishes restored values without the gate (P34A-3);
    - L3: applicability uses the duty's start (attribution) date, so a requirement starting on an overnight duty's end date does not apply to it;
    - L4: a qualification's `issued_on` is not compared with the duty date (inherited from Phase 2);
    - M4: the report and pending counts are not cached;
  - ~~the S43 decision gap on ending requirements~~: **resolved** by the owner's approval of P34A-15 (2026-11-12).
- **Classification** (details in `OPEN-DECISIONS.md` §13):
  - **accepted design behaviour:** L1, L3, P34A-8;
  - **mitigated:** M4;
  - **unresolved pre-production requirements:**
    - **PP-L4** (mandatory, rule decided by the Owner): a qualification issued after the duty's **start** date must not satisfy a `BLOCKING` requirement; expiry stays checked against the **end** date; historical and backfilled duties are included. It must be fixed before enforcement is activated in production, and is not implemented in 3.4A;
    - the open items of F3, F8 and P33-14;
  - **resolved:** R-1, the UNCLASSIFIED → ADVISORY → end path. It was fixed in `eff499b` by Owner decision: UNCLASSIFIED → ADVISORY is Owner-only;
  - **future design item:** SM5;
  - **conditionally approved exception:** P32-10/F1.

## Changes to earlier code

- `publication-writer.ts`: records enforcement and snapshots for every publication.
- `publication.service.ts`: adds the eligibility gate to preview and publish; replays of stored bodies default the enforcement state to `NOT_ACTIVE`.
- `workforce-impact.service.ts`: `REASSIGN` eligibility; ineligible successors are held as drafts.
- `scheduling.service.ts`: one-off eligibility.
- `document-config.service.ts`: `enforcement` on create and in responses; ending a blocking requirement needs the Owner (P34A-15).
- `qualifications.service.ts`: `bestQualification` moved unchanged to `documents/qualification-standing.ts`, so scheduling can reuse it without a runtime import cycle.
- Contracts:
  - the enforcement enums moved to the cycle-free module `enforcement.ts`, because `work` → `schedules` → `documents` → `work` formed an import cycle;
  - the publication codes are extended.
- Tests:
  - requirement fixtures state `enforcement`;
  - migration fingerprints exclude the new permission;
  - the route and permission pins are updated.
