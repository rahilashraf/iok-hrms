# Phase 3, Batch 3.1B — Salah Responsibility Slots and Timetable API (Backend)

Scope: the remaining Batch 3.1 foundation for Salah duties: program-level **responsibility
slots** (R13, decision S40 as revised in Revision 3), invariants **I8** and **I9**, and the
**timetable API** (`GET`/`PUT /schedules/series/timetable`). Authorized 2026-11-10 on `main`
at `2da9b581` (the Batch 3.1A squash merge, PR #27). **Backend only:** no frontend (3.6), no
publication (3.2), no coverage (3.3). Verification:
[`BATCH-3.1B-LOCAL-VERIFICATION.md`](BATCH-3.1B-LOCAL-VERIFICATION.md); security review:
[`BATCH-3.1B-SECURITY-REVIEW.md`](BATCH-3.1B-SECURITY-REVIEW.md); performance:
[`../perf/phase-3-3.1b.md`](../perf/phase-3-3.1b.md).

## Precise scope

| In scope (authorized)                                                                                                                          | Out of scope                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `responsibility_slots` keyed by (program, series, congregation, date); `SINGLE`/`JOINT`; lifecycle `DRAFT` → (published, 3.2) / `CANCELLED`    | `PATCH /schedules/slots/:id` and `GET /schedules/slots` (API-CONTRACTS §10.3; not requested; see D1) |
| I8, I9 in the database, under direct SQL and concurrency                                                                                       | Publication of slots and duties (3.2); coverage of a slot holder (3.3)                               |
| `GET /schedules/series/timetable`, `PUT /schedules/series/timetable` (Revision 3 `cells` body, ≤ 1,000 cells)                                  | Timetable grid UI, paste parsing, diff preview (3.6)                                                 |
| Reassignment by cancellation (`REASSIGNED`) and succession (`succeeds_occurrence_id`); removals; joint holders; congregations; unstaffed slots | `origin = SUCCESSION` and impact successions (3.2, R4)                                               |
| Revisions, audit, authorization, isolation, concurrency, migration                                                                             | Duty groups (S33) and the `ROTA` withdrawal (no duty groups exist yet)                               |

## Design

### Database (`20261117120000_responsibility_slots`, forward-only, additive)

- **`responsibility_slots`**: identity (program, `series_key`, `congregation_key` default
  `main`, `local_date`) is immutable; planned wall times resolved to `start_at`/`end_at` with DST
  flags (S5); `work_location_id`; `holder_mode`; `status`, `revision`, `published_revision`,
  `version`. CHECKs: key formats; S4 interval; a `salah:*` slot never crosses midnight; the
  publication pointer as for duties. Undeletable, TRUNCATE-guarded; new slots start as
  unpublished drafts; a cancelled never-published slot is frozen history.
- **`responsibility_slot_revisions`**: append-only typed snapshot per revision; the deferred
  `responsibility_slots_commit_check` verifies the working copy equals it.
- **`shift_occurrences`** gains `slot_id` and `succeeds_occurrence_id` (immutable; copied into
  the revision snapshots, which the commit check now compares). A slot duty is a one-off duty;
  a successor must belong to a slot.
- **I8:** `responsibility_slots_key` — `EXCLUDE USING btree (program_id =, series_key =,
congregation_key =, local_date =) WHERE status <> 'CANCELLED'`: exactly a partial unique index
  (Prisma reports partial indexes as drift; same approach as 3.1A D1).
- **I9 (one live duty per assignment per slot):** `shift_occurrences_slot_assignment_key`, an
  equality exclusion on `(slot_id, assignment_id)` for live duties.
- **I9 (rest):** `responsibility_slot_integrity(slot)` runs at commit from two deferred
  constraint triggers (on duties with a slot, and on slots). R10 rules: READ COMMITTED only
  (refuses otherwise), VOLATILE, the slot row is locked `FOR NO KEY UPDATE` **before** a separate
  statement searches, so a concurrently committed holder is always seen. It refuses: a second
  live duty in a `SINGLE` slot (`slot_holder_limit`); a live duty whose program, date or interval
  does not fit its live slot, or in a cancelled slot; a successor whose predecessor is not a
  cancelled duty of the same slot (`slot_integrity`). No advisory lock is used in any trigger.
- **Invariant view** extended with `I8`, `I9`, `I9S`, `I9C`, `SUCC` and `SREV` (same columns).
- `schedule_change_reason` gains `REASSIGNED`.

### API (`apps/api/src/scheduling/timetable.service.ts`)

| Route                             | Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /schedules/series/timetable` | `?programId&from&to[&seriesKeys]`, ≤ 93 days. `schedules.read` must cover the **program** (organization or that program; slots confer no access) else `403`. Program managers (working access) see the working copy; other readers see published revisions only (none before 3.2). Holders are shown only where the scheduling predicate covers the assignment (age protection included); hidden holders are **counted for organization scope only** (`hiddenHolders`), never named. `unstaffed` reflects the holders the caller may see below organization scope                                                                                                                                                                                                        |
| `PUT /schedules/series/timetable` | `{programId, from, to, cells[≤ 1,000], reason}`; each cell `{localDate, seriesKey, congregationKey?, localStartTime, localEndTime?, workLocationId?, holderMode?, holders[≤ 10], cancelled?}`. One transaction: upserts slots by key, computes add / reassign / remove / retime, writes only the differences as draft revisions, returns the diff and a summary. The same payload writes nothing. `schedules.manage` (+ `workforce.read`) must cover the program and every named holder (`404` hidden, `403` visible but not manageable, audited). A change to a slot with a holder outside the caller's scope is a generic `409 CONFLICT` (D6). Body limit 1.5 MB for this route only; transaction limit 60 s (Prisma's 5 s default is too short for a 1,000-cell save) |

- **Reassignment (R13.3):** removed and added holders are paired in order; each predecessor
  gets a `CANCELLED` revision with reason `REASSIGNED`; each successor is a new draft duty with
  `slot_id` and `succeeds_occurrence_id`. The slot is unchanged. Unpaired removals are
  cancellations (reason `CANCELLED`, D2 category `SCHEDULE_CHANGE`); unpaired additions are new
  holders.
- **Retiming:** a changed slot time, location or mode is a slot revision; each kept holder
  whose interval or location changes gets a duty revision (`EDITED`).
- **SINGLE / JOINT:** `SINGLE` accepts one holder (`409 SLOT_HOLDER_LIMIT`); `JOINT` accepts up
  to 10, each over the slot interval or a declared sub-interval within it (`422
SUB_INTERVAL_OUTSIDE_SLOT`; sub-intervals on `SINGLE` are `400`).
- **Unstaffed / cancelled:** `holders: []` keeps the slot with no duty (no expected work);
  `cancelled: true` cancels the slot and its duties; a later cell with the same key creates a
  new slot.
- **Checks reused from 3.1A:** wall-time/DST conversion; the holder's assignment must be ACTIVE,
  of the slot's program, and contain the date (`400`); work locations active and linked to the
  program on the date, locked `FOR SHARE` (I4); overlaps with the holder's other duties (I1,
  `409` with `scheduleOverlaps`); started slots are not changed by the timetable
  (`409 OCCURRENCE_STARTED`); self-prepared drafts are marked (R6, S39).
- **Slot duties elsewhere:** `PATCH /schedules/occurrences/:id` refuses a slot duty (`409`:
  change it through the timetable); cancelling it (`POST …/cancel`) removes that holder; the
  Phase 2 `SCHEDULE_IMPACT` guards count slot duties like any duty.
- **Lock order** (R10, 3.1A): shared access-control lock → the program row `FOR SHARE` → a
  per-program transaction lock taken only by timetable writers (before any row lock that could
  conflict, so no cycle) → the Persons of the affected assignments that are in the program and reachable by the caller
  `FOR UPDATE` (ascending; review L1) → assignments `FOR SHARE` → slots `FOR UPDATE` → their live duties
  `FOR UPDATE`; deferred database checks at commit. Database refusals map to `409`
  (`SLOT_HOLDER_LIMIT`, `CONFLICT`).
- **Holders outside the caller's scope (owner decision D6):** a slot's holders are compared with
  the cell using only the holders the caller can see, so resubmitting one's own view is
  `UNCHANGED`. Any change to a slot (holders, time, location, mode, cancellation) that has a live
  holder the caller cannot manage is refused with `409 CONFLICT` and the fixed detail
  `TIMETABLE_SCOPE_CONFLICT` (no cell index, slot, holder, count or category); the save is one
  transaction, so nothing is written; the refusal is audited (`access.denied`,
  `timetable:holder_outside_scope`, slot id and cell index, for auditors only). The started
  check runs first. Under B13-4 (`schedules.manage` requires `workforce.read` in the same role)
  the only reachable cause is a protected Person the caller may not see.
  The refusal is raised only **after every other check** and before any write (review R-M3),
  so a request that is invalid in another way gets the same answer with or without such a
  holder. Residual: a valid change still answers `409` (nothing written) or `200` (written), a
  one-bit "a protected Person holds one of these slots" signal; owner options in the security
  review. Open owner question (review L-1): the 3.1A per-duty cancel route can still cancel a
  visible holder's slot duty in such a slot.
- **Audit (D12):** one event per changed slot (`schedule.slot.created|changed|cancelled`) naming
  every added, removed, reassigned (from/to) and retimed duty with its assignment id, and a
  `schedule.timetable.saved` summary; slot and duty revision rows carry the same correlation id.

## Organization-managed slots (owner decision R-M3, option 2; second review of PR #28)

**Why.** After D6, a program manager's `409` on a slot still meant "a protected Person holds
it": under B13-4 a program manager can manage every non-protected holder of the program. The
owner chose to make management an explicit property of the slot instead of a consequence of its
holders.

**How the classification is established, changed and secured** (migration
`20261118120000_slot_management`, additive):

- `responsibility_slots.management` (`PROGRAM` | `ORGANIZATION`, default `PROGRAM`), copied into
  every slot revision snapshot and compared by the commit check (an unrecorded change is refused,
  `SREV`). Existing slots become `PROGRAM`; a preflight stops the migration if any live slot duty
  already belongs to an age-protected Person (nothing is reclassified automatically).
- Set only through a timetable cell's `management` field, by organization-scope working
  authority (`schedules.manage` at organization scope with organization-wide `workforce.read`):
  creating an `ORGANIZATION` slot, classifying, declassifying, or changing anything in one. A
  program manager (also one holding program-scoped `workforce.read_minors`) gets `403` with one
  fixed detail, decided from the classification only, so the answer never varies with the
  holders; resubmitting one's own view stays `UNCHANGED`. Audited
  (`timetable:organization_managed`). No new permission; `read_minors` is never implied.
- **Protected placement rule:** an age-protected Person (Phase 2 `person_age_protected` as of the
  organization's date: minor, unknown age, or an under-18 date of birth) may hold only an
  `ORGANIZATION` slot. The service refuses it with `400` at the holder's path (only callers who
  can see the Person can name them); the database refuses it at commit in
  `responsibility_slot_integrity` (also when a slot is declassified); the invariant view reports
  violations as `I9P`.
- Hence a program manager never meets a hidden holder in a slot they may change; the D6
  generic `409` remains for organization managers without `read_minors` (who already see the
  `hiddenHolders` count by R13) and as the fallback for the residual below.

**Remaining authorization behaviour for protected holders (examined, not assumed):**

| Caller                                            | `PROGRAM` slot                                   | `ORGANIZATION` slot                                                                       |
| ------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Program manager (no `read_minors`)                | Manages; no protected holder can be there        | Reads (protected holders not named or counted); any change `403`, identical for all slots |
| Program manager with program-scoped `read_minors` | Manages; cannot place a protected Person (`400`) | Reads (sees protected holders); any change `403`                                          |
| Organization manager without `read_minors`        | Manages                                          | Manages; a slot with a hidden holder: D6 `409` (count already shown by R13)               |
| Organization manager with `read_minors` / Owner   | Manages; cannot place a protected Person (`400`) | Manages, including protected holders                                                      |

**Age corrections (owner decision RM3-A / SM4, implemented; migration
`20261119120000_slot_protection_corrections`).**

_Every path that can make a Person protected_ (unrestricted → protected) was inventoried:

| Path                                                                                                       | Before                                   | Now                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /people/:id/age-classification` (`PeopleService.reclassify`)                                         | Unchecked against slots                  | Guarded: refused or resolved atomically (below)                                                                                                |
| `PUT /people/:id/protected-details` (`updateProtectedDetails`): date of birth under 18 for a `KNOWN_ADULT` | Unchecked                                | Guarded likewise                                                                                                                               |
| Person creation (`POST /people`), details insertion                                                        | A new Person holds no slot               | Covered by the database check anyway                                                                                                           |
| Time passing                                                                                               | Protection only ends (18th birthday)     | No action needed                                                                                                                               |
| Merge                                                                                                      | Not implemented (Phase 2 optional batch) | Would be covered by the database check (any `age_category` / `date_of_birth` change)                                                           |
| Any other service, script or direct SQL                                                                    | —                                        | Refused at commit by `person_slot_protection_check` (deferred triggers on `persons.age_category` and `person_protected_details.date_of_birth`) |

_Rule:_ a correction that makes the Person age-protected while they hold a live duty in a live,
not-yet-started `PROGRAM` slot is refused with `409 SLOT_CLASSIFICATION_REQUIRED` and changes
nothing, unless the request carries `slotResolution: "CLASSIFY_ORGANIZATION"`; then, in the same
transaction, those slots are locked (Person row first, then the slots, ascending: the
timetable's order) and classified `ORGANIZATION` (slot revisions carrying the correction's
reason and actor; `schedule.slot.changed` events with `cause: age_correction`; the Person's
correction audit event lists `classifiedSlots`). Classification is never derived silently: it
happens only on that explicit request by a caller authorized for the age correction
(`workforce.manage` + `workforce.read_minors`). Restricting a slot to organization management is
the safe direction; it grants nobody new access, and the correction is never blocked by
scheduling permissions.

_Database serialization:_ the Person check locks the Person row before searching; the slot
integrity check now locks its holders' Person rows (shared) before its protected-holder search,
so a correction and a concurrent duty write can never both commit (write skew).

_Authorized remediation procedure:_

1. A safeguarding administrator (age-correction authority) submits the correction. If it is
   refused with `SLOT_CLASSIFICATION_REQUIRED`, nothing has changed.
2. Either (a) **resubmit with `slotResolution: CLASSIFY_ORGANIZATION`**: the correction and the
   classification of every affected future slot happen together; or (b) **coordinate**: an
   organization-scope schedule manager classifies the affected series (`management:
ORGANIZATION`, preferably whole series, RM3-B) through the timetable, then the correction is
   resubmitted without the flag.
3. Afterwards an organization-scope schedule manager with `workforce.read_minors` reviews the
   now organization-managed slots (keep, reassign or remove the protected holder) through the
   timetable. Program managers see the slots as organization-managed and can no longer change
   them; they no longer see the protected holder.
4. Started slots are not touched (the rule ignores them; they are history).

**Single-duty cancellation (owner decisions L-1 and RM3-C):** `POST /schedules/occurrences/:id/cancel`
refuses a slot duty whose slot has not started (`409`, with or without `exception`); holder changes go
through the timetable (atomic, succession history, D6 and classification checks). Once the slot
has started (RM3-C: including a JOINT holder's later sub-interval duty that has not started
itself), a slot duty is cancelled only through the 3.1A exception (organization scope, not one's own; for an `ORGANIZATION` slot also
organization-wide `workforce.read`). `PATCH` still refuses every slot duty. Other paths were
checked: duty reads, revision history and cancellation of a protected holder's duty are `404`
below the minors scope; Phase 2 lifecycle changes are refused by the 3.1A schedule-impact guards;
templates and bulk one-offs cannot create slot duties; the audit log is organization-scope only.

## Deviations and owner decisions (PR #28 review, 2026-11-10)

| #   | Item                                                                                                                                                                                                                                                                                                                                           | Status                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| D1  | `GET /schedules/slots` and `PATCH /schedules/slots/:id` (API-CONTRACTS §10.3) are not implemented; the timetable routes cover the same needs. Contracts marked deferred; revisit at the Batch 3.6 authorization (else recorded at 3.8 acceptance)                                                                                              | **Owner: deferred** (2026-11-10)                                    |
| D2  | I8 and the per-assignment part of I9 are equality-only exclusion constraints, equivalent to the partial unique indexes in DATA-MODEL §6.4 (Prisma drift)                                                                                                                                                                                       | Implemented                                                         |
| D3  | Timetable writers of one program are serialized by a transaction-scoped lock (service level); the database guarantees do not depend on it                                                                                                                                                                                                      | Implemented                                                         |
| D4  | A successor is an ordinary one-off duty with `succeeds_occurrence_id` (no `SUCCESSION` origin, which belongs to 3.2's impact successions)                                                                                                                                                                                                      | Implemented                                                         |
| D5  | The timetable never changes a slot that has started (`409 OCCURRENCE_STARTED`) and has no backfill flag; started duties change only through the 3.1A exception paths                                                                                                                                                                           | **Owner: approved**                                                 |
| D6  | A change to a slot that has a live holder outside the caller's manageable scope is refused with a generic `409 CONFLICT` (fixed detail; no cell, slot, holder, count or reason); the whole save rolls back; nothing is changed partly; the caller's own view resubmitted is `UNCHANGED`. Residual one-bit signal: see the security review (M3) | **Owner: fix before acceptance — implemented**; residual reported   |
| D7  | Below organization scope `unstaffed` reflects the visible holders only (never a hint about hidden ones)                                                                                                                                                                                                                                        | Implemented per §R13                                                |
| D8  | `PUT` requires a request-level `reason` (as every 3.1A write); `localEndTime` is required for a new slot and defaults to the slot's for an existing one; a new slot is `SINGLE` unless stated                                                                                                                                                  | **Owner: approved**                                                 |
| D9  | Holders are paired for succession in request order against current holders in id order; a JOINT change that is really "swap A for B, keep C" is expressed exactly                                                                                                                                                                              | Implemented                                                         |
| D10 | `PUT` cells are an upsert: slots not named in `cells` are left unchanged (the "replace the range" reading of `PUT` is not applied)                                                                                                                                                                                                             | **Owner: approved**                                                 |
| D11 | The JSON body limit is 1.5 MB for the timetable route only: the schema's maximum (1,000 cells × 10 holders with sub-intervals) is about 1.1 MB, above the general 100 KB                                                                                                                                                                       | Implemented (`app.factory`)                                         |
| D12 | Audit is one event per changed slot plus a summary (not one per duty); each slot event names every added, removed, reassigned (from/to) and retimed duty with its assignment id; a test proves every duty revision of a save is named in exactly one slot event                                                                                | **Owner: approved** (traceability condition implemented and tested) |

## Changes to Batch 3.1A code (necessary, documented)

- `shift_occurrence_guard` and `shift_occurrence_commit_check` are replaced (`CREATE OR REPLACE`)
  to make `slot_id`/`succeeds_occurrence_id` immutable and part of the revision snapshot; no
  3.1A rule is relaxed.
- Duties expose `slotId` and `succeedsOccurrenceId`; `PATCH` refuses slot duties.
- `mapScheduleDatabaseErrors` maps `slot_holder_limit` and `slot_integrity`.
- Regression pins updated for the new routes, triggers and constraints (route protection, 3.1A
  migration and core suites); the backup rehearsal fingerprints and checks the slot tables.

## Owner acceptance: residual risks and pre-production requirements (2026-11-10)

- **F3 (slot-classification inference): accepted for Batch 3.1B, with mitigation
  requirements.**
  - Appropriate Salah series are classified organization-managed in advance.
  - Organization-managed slots must not expose `unstaffed` to program-scoped managers. This is
    **not implemented in 3.1B**: no product-code change was authorized for it, so it is a tracked
    pre-production change.
  - Classification history and reasons stay restricted. This holds today: there is no reader
    route, slot records carry a fixed note, and the audit log is organization-scope only.
  - The residual risk is reviewed again before production deployment.
- **F8 (trigger-based database backstop): accepted for code merge, with mandatory deployment
  controls that acceptance does not waive.**
  - Application connections use a non-owner role.
  - Migration ownership is separated from application access.
  - A periodic invariant verification is part of Batch 3.8.
  - Privileges and trigger protections are verified before production deployment.

Register: `OPEN-DECISIONS.md` §10 (owner acceptance decisions).
