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

| Route                             | Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/series/timetable` | `?programId&from&to[&seriesKeys]`, ≤ 93 days. `schedules.read` must cover the **program** (organization or that program; slots confer no access) else `403`. Program managers (working access) see the working copy; other readers see published revisions only (none before 3.2). Holders are shown only where the scheduling predicate covers the assignment (age protection included); hidden holders are **counted for organization scope only** (`hiddenHolders`), never named. `unstaffed` reflects the holders the caller may see below organization scope                                                                                                    |
| `PUT /schedules/series/timetable` | `{programId, from, to, cells[≤ 1,000], reason}`; each cell `{localDate, seriesKey, congregationKey?, localStartTime, localEndTime?, workLocationId?, holderMode?, holders[≤ 10], cancelled?}`. One transaction: upserts slots by key, computes add / reassign / remove / retime, writes only the differences as draft revisions, returns the diff and a summary. The same payload writes nothing. `schedules.manage` (+ `workforce.read`) must cover the program and every holder (`404` hidden, `403` visible but not manageable, audited). Body limit 1.5 MB for this route only; transaction limit 60 s (Prisma's 5 s default is too short for a 1,000-cell save) |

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
- **Audit:** one event per changed slot (`schedule.slot.created|changed|cancelled`, listing the
  added, removed, reassigned and retimed duty ids) and a `schedule.timetable.saved` summary.

## Deviations and decisions for the owner

| #   | Item                                                                                                                                                                                                                                                        | Status                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| D1  | `GET /schedules/slots` and `PATCH /schedules/slots/:id` (API-CONTRACTS §10.3) are not implemented: the authorization named only the two timetable routes, and the grid read and the one-cell `PUT` cover the same needs                                     | **Decision: add in 3.1B?**  |
| D2  | I8 and the per-assignment part of I9 are equality-only exclusion constraints, equivalent to the partial unique indexes in DATA-MODEL §6.4 (Prisma drift)                                                                                                    | Implemented                 |
| D3  | Timetable writers of one program are serialized by a transaction-scoped lock (service level); the database guarantees do not depend on it                                                                                                                   | Implemented                 |
| D4  | A successor is an ordinary one-off duty with `succeeds_occurrence_id` (no `SUCCESSION` origin, which belongs to 3.2's impact successions)                                                                                                                   | Implemented                 |
| D5  | The timetable never changes a slot that has started (`409 OCCURRENCE_STARTED`) and has no backfill flag; started duties change only through the 3.1A exception paths                                                                                        | Implemented; confirm        |
| D6  | A cell whose slot has a live holder the caller cannot manage (e.g. a protected Person) is refused (`403`) unless unchanged; this tells a program manager that such a holder exists. The alternative is to leave hidden holders untouched and apply the rest | **Decision**                |
| D7  | Below organization scope `unstaffed` reflects the visible holders only (never a hint about hidden ones)                                                                                                                                                     | Implemented per §R13        |
| D8  | `PUT` requires a request-level `reason` (as every 3.1A write); `localEndTime` is required for a new slot and defaults to the slot's for an existing one; a new slot is `SINGLE` unless stated                                                               | Implemented; confirm        |
| D9  | Holders are paired for succession in request order against current holders in id order; a JOINT change that is really "swap A for B, keep C" is expressed exactly                                                                                           | Implemented                 |
| D10 | `PUT` cells are an upsert: slots not named in `cells` are left unchanged (the "replace the range" reading of `PUT` is not applied)                                                                                                                          | Implemented; confirm        |
| D11 | The JSON body limit is 1.5 MB for the timetable route only: the schema's maximum (1,000 cells × 10 holders with sub-intervals) is about 1.1 MB, above the general 100 KB                                                                                    | Implemented (`app.factory`) |
| D12 | Audit is one event per changed slot plus a summary (not one per duty) to keep a 1,000-cell save bounded                                                                                                                                                     | Implemented; confirm        |

## Changes to Batch 3.1A code (necessary, documented)

- `shift_occurrence_guard` and `shift_occurrence_commit_check` are replaced (`CREATE OR REPLACE`)
  to make `slot_id`/`succeeds_occurrence_id` immutable and part of the revision snapshot; no
  3.1A rule is relaxed.
- Duties expose `slotId` and `succeedsOccurrenceId`; `PATCH` refuses slot duties.
- `mapScheduleDatabaseErrors` maps `slot_holder_limit` and `slot_integrity`.
- Regression pins updated for the new routes, triggers and constraints (route protection, 3.1A
  migration and core suites); the backup rehearsal fingerprints and checks the slot tables.
