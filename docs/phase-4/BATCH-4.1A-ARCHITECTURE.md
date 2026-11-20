# Phase 4, Batch 4.1A — Historical Assignment Context: Investigation and Architecture

**Status:** implemented on branch `feature/phase-4-batch-4.1a-historical-assignment-context` from `main` `3387490a5bfd11eef7f68cc8b5984d1610112a6a` (tree `1f0147f6e221a78c3fbf130fe84e31fc3b2bf230`, rahilashraf/iok-hrms#40 merged). Owner decisions H1, H2 and H3 of 2026-11-20 (OPEN-DECISIONS §0b) govern this document.

## 1. Problem

Batch 4.1 resolves an attendance policy for an assignment on a date. The POSITION and PROGRAM precedence levels need the assignment's position and program **on that date**, but Phase 2 edits both in place (`PATCH /assignments/:id`) with no effective date.

- **R1:** Batch 4.1 therefore refused every date on or before a recorded change (`POLICY_CONTEXT_UNRELIABLE`).
- **S4:** authorization of PROGRAM-scoped readers used the **current** program, so after a transfer from Y to X a Y reader lost, and an X reader gained, the earlier dates.

## 2. Mutation-path investigation (brief §4)

Every write path to `assignments.position_id` and `assignments.program_id`, found by searching the API for `assignment.update`, `UPDATE assignments`, `positionId:` and `programId:` writes, and by reading each service.

| Path                                                     | Changes position / program | Changes dates / status               | Version | Revision                      | Transaction and lock                                               |
| -------------------------------------------------------- | -------------------------- | ------------------------------------ | ------- | ----------------------------- | ------------------------------------------------------------------ |
| `POST /engagements/:id/assignments` (`createAssignment`) | Sets both (creation)       | Sets                                 | 1       | 1, `created`                  | `AccessMutations` transaction                                      |
| `PATCH /assignments/:id` (`updateAssignment`)            | **Yes: the only path**     | Yes                                  | +1      | +1, `transferred`/`corrected` | Same; Phase 3 impact `prepare` and `apply` in the same transaction |
| `POST /assignments/:id/end`, `/cancel`                   | No                         | End date, status                     | +1      | +1, `ended`/`cancelled`       | Same                                                               |
| Engagement end / cancel cascades                         | No                         | End date, status of open assignments | +1 each | +1 each, `ended`/`cancelled`  | Same                                                               |
| Program / position deactivation                          | No (refused while in use)  | No                                   | —       | —                             | Structure services                                                 |
| Move Future Duties, templates, slots, coverage           | No (scheduling rows only)  | No                                   | —       | Scheduling revisions          | Scheduling services                                                |

**Findings:**

- **One API path** changes position or program. Each API mutation increments `version` by exactly one and writes exactly one revision.
- **Program changes** were already database-guarded (`assignments_transfer_revision_guard`: a `transferred` revision in the same transaction). **Position changes were not:** direct SQL could change a position with no trace.
- **The Phase 3 transfer cut (rule TR)** is "duty not yet started" at `WorkforceImpactService.compute()`'s `clock.now()`. The workforce revision recorded a **second** `clock.now()` read. With a real clock the two could differ by milliseconds; neither was stored as the moment the context changed.
- **Existing direct-SQL test** (`scoped-supervision-visibility.int-spec.ts`, "any path"): a raw program update with a manual revision is accepted by the program guard. The new design must keep accepting it.

## 3. Legacy data classification

Existing assignments have only `workforce_revisions` snapshots. A chain is **complete** (reconstructable) only if all of these hold:

1. revisions numbered 1..n with no gap, revision 1 `created`;
2. `n` equals `assignments.version` (one revision per mutation, §2; a version without its revision reveals an unrecorded change);
3. every snapshot names a position and a program (valid UUIDs);
4. `recorded_at` never decreases;
5. the latest snapshot equals the current position and program;
6. two context changes never share one instant (they could not be ordered).

A matching latest revision alone (Batch 4.1's test) is **not** sufficient: rules 1–4 and 6 detect changes made outside the API between recorded revisions. Anything else is **unknown before the migration** (§4.4).

## 4. Options compared (brief §5)

| Criterion                                                | **A. Strengthen workforce revisions** (derive context from revisions at read time; add a position guard) | **B. Dedicated effective-dated context history** (chosen)                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Transition instant                                       | Could share the captured instant too (not a differentiator once the instant is passed to the revision)   | One captured instant, written by a trigger with the update; revision and TR cut use the same value |
| Completeness of legacy data                              | Re-derived on every read; every reader must re-implement §3                                              | Classified **once** in the migration, with provenance per interval                                 |
| Database guarantees                                      | Revisions are append-only, but nothing ties them to the row's actual intervals                           | Exclusion constraint, one current interval, contiguity and "current = row" checked at commit       |
| Direct-SQL changes                                       | Undetectable without a revision                                                                          | Recorded by the trigger (provenance `DIRECT`); position and program still need their revisions     |
| Read cost (per resolution)                               | Window functions over all revisions of the assignment                                                    | One query on a small table, indexed by assignment (the date filter is computed per row)            |
| Change to existing Phase 2/3 tables, APIs, revisions     | None                                                                                                     | New table and triggers on `assignments`; direct-SQL position changes now need their revision (H3)  |
| Instant contract for later batches (capture at instants) | Must be derived from revisions each time                                                                 | Direct (`contextAt`)                                                                               |

**Selected: B**, the smallest design that meets H1–H3 with database-enforced integrity. The decisive differences: legacy classification happens once and is stored with provenance, contiguity and "current = row" are checked by the database, and direct-SQL changes are recorded. A (even with the shared instant and the H3 guard) would keep the completeness rules in application code on every read path and could not enforce contiguity without a table (architecture review A7, A8).

## 5. Design

### 5.1 Table `assignment_context_history`

Half-open instant intervals `[valid_from, valid_to)`; `valid_from` NULL = since creation, `valid_to` NULL = current.

| Column                       | Meaning                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `assignment_id`, `person_id` | Composite foreign key to `assignments(id, person_id)`                                      |
| `position_id`, `program_id`  | Foreign keys; both NULL only for `UNKNOWN_LEGACY`                                          |
| `valid_from`, `valid_to`     | `timestamptz(3)`; `valid_to > valid_from`                                                  |
| `reliable`                   | TRUE with both ids; FALSE only for `UNKNOWN_LEGACY` (CHECK)                                |
| `provenance`                 | `CREATED`, `TRANSITION`, `DIRECT`, `RECONSTRUCTED`, `MIGRATION_BASELINE`, `UNKNOWN_LEGACY` |
| `source_revision_id`         | The workforce revision a `RECONSTRUCTED` interval comes from                               |

**Database guarantees:**

- **no overlap** per assignment (GiST exclusion on `tstzrange`);
- **one current interval** (partial unique index);
- **append-only:** delete and truncate refused; the only update closes the current interval once;
- **writer-only inserts:** refused unless the trigger functions (or the migration) set `iok.assignment_context_writer`;
- **at commit** (deferred constraint triggers on the history and on `assignments`): one contiguous chain from NULL, ending in one reliable current interval equal to the assignment's position and program;
- **invariant view** row `ACX` in `attendance_invariant_violations`.

### 5.2 Writing (H1, H3)

- **Creation:** `AFTER INSERT ON assignments` writes one `CREATED` interval from NULL.
- **Transition:** `AFTER UPDATE OF position_id, program_id` (only when one changes) closes the current interval and opens the next at the instant in the transaction setting `iok.assignment_transition_at` (`TRANSITION`). Without the setting (direct SQL, which still needs its revisions) it uses `transaction_timestamp()` (`DIRECT`). An instant not later than the current interval's start is refused.
- **API (`updateAssignment`):** captures `transitionAt = clock.now()` once (inside the locked transaction), refuses a same-instant second change with `409 CONFLICT` (§7), sets the transaction setting before the update, passes `transitionAt` to the Phase 3 impact context (the TR cut) and to the workforce revision's `recordedAt`. **One instant across the cut, the revision and the history.**
- **H3 guard:** `assignments_position_revision_guard` (deferred) requires, at commit, a revision written in the same transaction whose snapshot records the new position — mirroring the program guard.

### 5.3 Legacy reconstruction (migration)

Per assignment, before the triggers exist:

- **complete chain (§3):** one `RECONSTRUCTED` interval per distinct recorded context, boundaries at the recorded instants of the revisions that changed it, each with its `source_revision_id`; revisions that do not change the context add no interval;
- **otherwise:** `UNKNOWN_LEGACY` (no position or program, not reliable) from NULL to the migration instant, then `MIGRATION_BASELINE` (current values) from the migration instant.

No revision is created or changed; no existing row changes (fingerprinted in the upgrade test).

### 5.4 Reading

- **Day context (H2):** each interval's organization-local first and last touched dates are computed in SQL (`valid_to − 1 ms`, so an interval ending exactly at local midnight does not touch the next day). A date is `SINGLE` (one position and program, all reliable), `AMBIGUOUS` (more than one) or `UNKNOWN` (any unreliable interval, or none).
- **Policy resolution:** ASSIGNMENT first (no context needed); POSITION and PROGRAM only with `SINGLE`, using the date's context (never the current values); `AMBIGUOUS` → `POLICY_CONTEXT_UNRELIABLE` / `ASSIGNMENT_CONTEXT_CHANGED`; `UNKNOWN` → `ASSIGNMENT_CONTEXT_UNRECORDED`. Bindings are loaded for every position and program in the range's intervals.
- **Instant contract:** `AttendancePolicyService.contextAt(assignmentId, instant)` returns the interval containing the instant (`KNOWN` with provenance) or `UNKNOWN`. Internal only; for Batches 4.3–4.5.

### 5.5 Authorization (S4)

`GET /attendance/policy-resolution`, before any resolution:

| Reader                                      | Rule on the requested date                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SELF (`attendance.read`, own linked Person) | Allowed, every date                                                                                                                                           |
| Organization-wide `attendance.read`         | Allowed (age protection as before)                                                                                                                            |
| ASSIGNED_PEOPLE                             | Unchanged: supervision in effect on the date                                                                                                                  |
| PROGRAM                                     | Allowed only if the date has **exactly one reliable program** and it is among the reader's **current active** program grants; otherwise `404` (no diagnostic) |

The assignment must still be ACTIVE and open on the date; age protection uses today. Because this runs first, an ASSIGNMENT binding can never widen access.

## 6. Phase 2 and Phase 3 compatibility

| Area                                                                                  | Effect                                                                                                                                                                         |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Transfer, START_LATER, END, combined changes                                          | Unchanged behaviour; the TR cut reads the captured transition instant (a clock read taken earlier in the same request than the former one, inside the same locked transaction) |
| Move Future Duties, templates, P38C-T2 Option B, slots, coverage, publications        | Unchanged (no position or program write); suites re-run (LOCAL-VERIFICATION)                                                                                                   |
| Published history, notifications, overlaps, safeguarding, idempotency, preview tokens | Unchanged; safeguarding stays inactive                                                                                                                                         |
| Program transfer guard and supervision transfer cutoff (Batch 2.8 R1)                 | Unchanged; the "any path" direct-SQL test still passes (`DIRECT` provenance)                                                                                                   |
| Position changes by direct SQL                                                        | **Now refused without their revision** (H3). No API path is affected                                                                                                           |

## 7. Edge cases

- **Two context changes at the same instant, or an instant not after the current interval's start:** `409 CONFLICT`; nothing changes. Reachable with a frozen or settable test clock, a clock stepping backwards, or an application clock behind the database clock against a `MIGRATION_BASELINE` or `DIRECT` start (architecture review A5). Existing suites using frozen clocks pass (LOCAL-VERIFICATION).
- **Transition exactly at local midnight:** both days unambiguous.
- **DST:** local dates come from `AT TIME ZONE` with the organization zone.
- **Direct-SQL change at a transaction time before an API-recorded instant** (only with a test clock ahead of real time): refused by the trigger; fails closed.
- **The writer setting** can be set by any database session; like Batch 4.1 S7, the control against a deliberate direct-SQL writer is database role separation (F8, before production). The commit-time chain check still holds, and every `TRANSITION` interval must match a revision recorded at its instant (security review S1, re-review RR1).
- **Phase 3 deferred backstop guards** (`assignment_schedule_guard`, `assignment_coverage_guard`) still decide "not yet started" with the database's `now()` (transaction start), not the transition instant (architecture review A1). This predates 4.1A, can only refuse a commit (fail closed) for a duty starting within milliseconds of the change, and the guards were not changed (approved Phase 3 objects, outside this batch). The transition setting now stays set until commit so a later, approved change could read it. **Owner decision 4.1A-Q2 (2026-11-20): approved; implementation paused on 4.1A-Q2a** (the validation window between the application and database clocks; BATCH-4.1A-NOTES §10).
- **Precision:** instants are truncated to milliseconds before comparison and storage (the column precision; review A4).
