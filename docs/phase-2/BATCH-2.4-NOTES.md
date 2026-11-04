# Phase 2, Batch 2.4 — Implementation Notes

Scope: the engagements and assignments backend (authorized 2026-11-04): database, contracts,
authorization, Person and organization integration, tests and documentation. No frontend pages.
Approved decisions: P15 (revised), P17, P18, P20 (revised) and D5 (`docs/DECISIONS.md`).
Module reference: [`../PEOPLE.md`](../PEOPLE.md#engagements-and-assignments-batch-24).

## What was built

- **Migration** `20261107120000_engagements_assignments`:
  - enums `effective_status`, `engagement_kind`, `employment_category`,
    `end_reason_category`, `assignment_kind`; tables `engagements` and `assignments`
    (`ON DELETE RESTRICT` foreign keys, `version` columns);
  - CHECK constraints: a legal employer is required for paid kinds and forbidden for
    `VOLUNTEER` (as is an employment category), `end_date >= start_date` within sane bounds, an
    end reason only with an end date, `cancelled_at` exactly on `CANCELLED` rows, non-blank
    justifications;
  - a composite foreign key `(engagement_id, person_id)` → `engagements (id, person_id)`, so an
    assignment can never belong to another Person's engagement;
  - containment triggers on **both** tables: an assignment must lie within its engagement (the
    engagement row is read `FOR SHARE`), and an engagement change cannot leave an active
    assignment outside it or a cancelled engagement with active assignments;
  - lifecycle triggers: the Person, kind and employer of an engagement and the engagement and
    Person of an assignment never change; cancelled rows are frozen; an active engagement needs
    an active Person;
  - no `DELETE` or `TRUNCATE` on either table;
  - the program, position and work-location deactivation guards and the Person deactivation
    guard extended to open (current or upcoming) engagements and assignments
    (`positions_deactivation_guard` is new);
  - `workforce_revisions` accepts `engagement` and `assignment` rows (`program_id` required on
    assignment rows only);
  - `assignments.manage` set to `ACTIVE` (catalogue only; role memberships unchanged).
- **Contracts** (`@iok/contracts` `work.ts`): strict request, response and query schemas,
  `POSSIBLE_DUPLICATE` candidates for engagements and assignments, route constants.
- **API** (`apps/api/src/workforce`): `WorkService` and `WorkController` (12 routes),
  `work-projection.ts` (phase derivation and set-based loaders).
- **Person and organization integration:** directory work filters and assignment summaries,
  `engagements[]` on the Person profile, engagement and assignment history, deactivation
  guards and usage counts.
- **Labels** for the 11 new audit actions in the existing audit viewer (no new page).
- **Backup rehearsal** extended to both tables, their triggers and guards.

No placeholder tables for later features (supervision, schedules, attendance, compensation).

## Field-name reconciliation

| Item                         | Canonical (implemented)                     | Rejected alternative                                        | Why                                                                                                    |
| ---------------------------- | ------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Concurrent-engagement reason | `concurrentJustification`                   | `concurrentEngagementJustification` (ARCHITECTURE wording)  | Matches API-CONTRACTS §5 and the DATA-MODEL column `concurrent_justification`. Strict schemas give 400 |
| Duplicate-assignment reason  | `duplicateJustification`                    | —                                                           | API-CONTRACTS §5                                                                                       |
| Person profile work data     | `engagements[]` with nested `assignments[]` | A separate top-level `assignments[]` beside `engagements[]` | One source; no duplicated rows. Every assignment belongs to exactly one engagement                     |

Only one name is accepted for each field; the alternative is rejected as an unknown key.

## Rules and interpretations (within the approved decisions)

- **Engagement kinds.** `EMPLOYMENT` and `TEMPORARY_PAID` are paid and need a legal employer.
  When none is given, the sole active employer is used; an explicit employer must exist and be
  active (unknown or inactive → `422 VALIDATION_FAILED`; no active employer at all → `409`). `VOLUNTEER` takes no employer and no category.
- **Concurrent engagements (P15).** Overlap is never prohibited. Same kind and overlapping
  dates → `409 POSSIBLE_DUPLICATE` (`subject: "engagement"`, the Person's own visible
  engagements only) until resubmitted with `concurrentJustification`. The justification is
  stored only when a candidate exists (otherwise ignored), written to the audit event
  `workforce.engagement.concurrent_confirmed` as its `reason` with the candidate ids (and, on a
  create, to the first revision), and never returned in engagement responses.
- **Duplicate assignments.** Same engagement, position, program and kind with overlapping
  dates → `409 POSSIBLE_DUPLICATE` (`subject: "assignment"`) until resubmitted with
  `duplicateJustification`. Other overlaps (another program, position or kind) are allowed
  silently.
- **Re-confirmation on corrections (review correction, 2026-11-04).** A stored justification is
  **never** a standing approval. The row keeps only the latest justification text, not which
  overlap it confirmed, so the earlier confirmed situation cannot be reconstructed reliably
  (audit details are not used as business data). The safe rule therefore applies:
  - a correction that changes a matching field re-evaluates the candidates from scratch:
    `startDate`/`endDate` for engagements (kind and employer never change);
    `kind`, `positionId`, `programId`, `startDate`, `endDate` for assignments;
  - if any same-kind overlap or exact duplicate remains after the correction, a **fresh**
    justification is required in that request, even when the record already had one, when
    the candidates are the same, and when the correction only shortens the record;
  - corrections of other fields (employment category, work location) are not re-evaluated;
    a correction that leaves no overlap needs no justification (any sent is ignored);
  - `POST …/end` and `…/cancel` can only shorten or remove a record, so they never create an
    overlap and are not re-evaluated;
  - a fresh confirmation writes the new text to the row, `concurrentConfirmed`/
    `duplicateConfirmed: true` on the correction's audit event, and a `…_confirmed` event with
    the candidate ids and `confirmedBy: "correction"`. Earlier justifications stay in their
    own audit events (append-only).
    Candidates are the corrected Person's own records (the caller can already see that Person;
    nothing about other or protected Persons is returned). Corrections are serialized by the
    Person row lock, so two corrections that would only overlap together are evaluated one after
    the other: the second sees the first and must be confirmed. Tests:
    `test/work-justification.int-spec.ts`.
- **Idempotency.** Both creates require `Idempotency-Key`; a replay returns the original
  response and creates nothing (the Batch 2.3 idempotency table is reused).
- **Ending.** `POST …/end` takes `{version, endDate, endReasonCategory, reason}`. It can shorten
  a record, never extend it (use a correction). Ending an engagement ends its running
  assignments on the same date in the same transaction (`endedAssignmentIds`); if an assignment
  starts after the end date the request is refused with `409` rather than cancelling it
  silently. `endedSupervisionIds` is always `[]` until supervision exists (Batch 2.7).
- **Cancellation.** For records entered in error. An engagement cannot be cancelled once any of
  its non-cancelled assignments has started (`409`); otherwise its upcoming assignments are
  cancelled with it. A cancelled record is frozen and has `phase: null`.
- **Transfers.** Changing an assignment's program is audited as
  `workforce.assignment.transferred` and requires coverage of both programs (today: an
  organization-wide `assignments.manage` grant). Reinstating an ended assignment (removing or
  extending its end date) requires the organization-wide grant.
- **References.** Position, program and work location must be active when an assignment is
  created or changed to them; they are locked `FOR SHARE`, so a concurrent deactivation waits
  and then fails. Program–work-location links are informational (P38) and are not required.
- **Dates (D5).** Calendar dates in America/Toronto with an inclusive end; "today" comes from
  the API clock. Phases are derived at read time.

## API clock versus database clock (reviewed 2026-11-04)

The reference deactivation guards (program, position, work location: "current or upcoming
assignments"; Person: "current or upcoming engagements") check `end_date >= today` twice:

- the API, with "today" from its injected clock, read **inside** the transaction;
- the database trigger, with `organization_today()` = `now()` in the organization's time zone,
  where `now()` is the **transaction start** time on the database server.

Only the end date matters (an upcoming record is open on either date). The two dates differ
only when the clocks straddle Toronto midnight: for a transaction that starts just before
midnight and reads the API clock just after (milliseconds), widened by any clock skew between
the API host and the database host. Implications, for a record ending on day D:

| API date | Database date | API check | Trigger     | Outcome                                                           |
| -------- | ------------- | --------- | ----------- | ----------------------------------------------------------------- |
| D        | D             | open: 409 | not run     | Refused (correct)                                                 |
| D + 1    | D + 1         | ended     | allows      | Deactivated (correct)                                             |
| D        | D + 1         | open: 409 | not run     | Refused for one more instant (conservative; a retry succeeds)     |
| D + 1    | D             | ended     | **refuses** | Rolled back; nothing committed. Before this fix: `500`. Now `409` |

So a record still open by **either** clock can never be deactivated: the outcome is always the
stricter of the two, and the database guard remains the final authority. The only defect was
the error surfaced in the last row. **Narrow fix (applied):** the status updates of programs,
positions, work locations and Persons recognize exactly these four guard refusals (SQLSTATE
`23514` and the trigger's own message; `src/common/errors/database-guard.ts`) and answer
`409 CONFLICT` ("… the day changed while it was processed. Try again."). Every other database
error is unchanged. The guards are not replaced or weakened. Tested with an API clock a day
ahead of the database (`test/work-justification.int-spec.ts`) and unit-tested for exact
matching. **Before production:** keep the API and database hosts NTP-synchronized (operators'
checklist); no other change is needed.

## Staged items (not fabricated)

| Contract item                                   | Batch 2.4                                                  | Arrives with |
| ----------------------------------------------- | ---------------------------------------------------------- | ------------ |
| `GET /assignments?supervisedByMe`               | Rejected with `400` (strict query), never silently ignored | 2.7          |
| Directory filter `supervisedByMe`, `hasAccount` | Rejected with `400`                                        | 2.7 / 2.5    |
| `primarySupervisor` on assignments              | Not returned                                               | 2.7          |
| `endedSupervisionIds`                           | Always `[]`                                                | 2.7          |
| `GET /me/assignments`                           | Not registered                                             | 2.5          |
| PROGRAM and ASSIGNED_PEOPLE scope resolution    | Only ORGANIZATION grants cover Persons and assignments     | 2.8          |

`assertProgramCovered` already evaluates grants against a `{type: 'program'}` target, so Batch
2.8 adds scope resolution without changing the mutation code paths.

## Authorization

- Reads: `workforce.read` (ORGANIZATION). Age-protected Persons (minors and `UNKNOWN`) and their
  engagements and assignments stay hidden without `workforce.read_minors`: `404` on direct
  reads, excluded (before counting) from lists, directory summaries and filters.
- Engagement writes: `workforce.manage` (organization-wide, P32). Assignment writes:
  `assignments.manage`, now active (ADMIN and OWNER hold it; PAYROLL_STAFF does not).
- Payroll Staff can read tier-1 work data and cannot change it (`403`).
- `404` versus `403` follows API-CONVENTIONS: a hidden record is indistinguishable from a
  missing one; `403` only for visible records or when the route permission is not held.

## Concurrency

Every mutation: access-control lock (shared) → session and grants re-read → idempotency key →
Person `FOR UPDATE` → engagement `FOR UPDATE` → its assignments `FOR UPDATE` (by id) → program,
position and work location `FOR SHARE`. Optimistic `version` checks give `409 CONFLICT` on
stale changes. Tested races (`test/work-concurrency.int-spec.ts`): simultaneous same-kind
engagements, simultaneous duplicate assignments, ending an engagement while adding an
assignment, correcting an engagement while editing its assignment, two changes at one version,
a program or position deactivation racing an assignment, and a role revoked during a mutation.

## Audit

`workforce.engagement.{created, corrected, ended, cancelled, concurrent_confirmed}` and
`workforce.assignment.{created, corrected, transferred, ended, cancelled,
duplicate_confirmed}`. Details hold ids, kinds, categories, changed field names and dates;
the free-text reason or justification is the event `reason`. No compensation or contact data.

## Acceptance (TEST-AND-ACCEPTANCE-PLAN)

- **A1–A6, A20** in `test/work.int-spec.ts`: one Person with concurrent paid and volunteer
  engagements; one employment engagement with assignments in several programs; supply-pool
  assignments; same-kind confirmation; containment; inclusive end dates and derived phases;
  minors hidden from Admin and Payroll.
- Negative and security tests: invalid kinds, employers, categories and dates; inactive
  references; stale versions; frozen cancelled records; an assignment on another Person's
  engagement (refused by the composite key); hidden
  Persons through every route; Payroll and Employee refusals; database guards exercised
  directly through SQL.
- Migration tests (`test/work-migration.int-spec.ts`): fresh install and upgrade from a
  populated Batch 2.3 database (only `assignments.manage` changes in the catalogue).
- Performance (`test/work-performance.int-spec.ts`): 5,000 Persons, 15,000 assignments
  across 10 programs (including minors and unknown-age Persons). List, directory and summary
  queries completed in 11–20 ms locally; `EXPLAIN` uses `assignments_program_idx`,
  `assignments_person_idx`, `assignments_engagement_idx` and `engagements_person_idx`. Pages
  are bounded (`pageSize` ≤ 100; at most 20 assignment summaries per directory row).

## Not in this batch

Frontend pages (2.6), account linking and `/me` routes (2.5), supervision (2.7), program and
assigned-people scopes (2.8), schedules, attendance, compensation and payroll.
