# Phase 2, Batch 2.7 — Implementation Notes

Scope: the supervision and program-oversight backend (authorized 2026-11-06): database,
contracts, API, auditing, lifecycle handling and tests. **No frontend work** (Batch 2.9) and
**no access effects** (scoped grants are Batch 2.8). Approved decisions: P21 (three relationship
types, D3), P33, P41 and P45 (`docs/DECISIONS.md`). P40 remains deferred to Batch 2.8.
Design: ARCHITECTURE §7, DATA-MODEL §3 and §4.5, API-CONTRACTS §6.

**Specification source.** No separate Batch 2.7 implementation prompt was available in the
implementing session; the batch follows the approved design documents above and the approved
decisions. Every interpretation that goes beyond them is listed under
[Implementation clarifications](#implementation-clarifications-for-review) for review.

## Relationships confer nothing

Assignment supervision, person (general) supervision and program oversight are records of
fact. **No route, trigger or service in this batch reads, creates, changes or implies a role
grant**, and no permission or role is added or changed. Tests prove that creating all three for
a Person linked to an Employee account leaves the grant count unchanged and the account still
limited to its own record. ASSIGNED_PEOPLE and PROGRAM access arrive only with Batch 2.8.

## What was built

- **Migration** `20261109120000_supervision_oversight`:
  - enums `supervision_kind` (`PRIMARY`, `SECONDARY`) and `oversight_role` (`COORDINATOR`,
    `SUPERVISOR`); tables `supervision_relationships` and `program_oversight` (`ON DELETE
RESTRICT` foreign keys, `version` columns, the DATA-MODEL §6 indexes);
  - CHECK constraints: exactly one target (`assignment_id` XOR `supervisee_person_id`),
    dates in order and in range, `cancelled_at` exactly on `CANCELLED` rows, no general
    self-supervision; a partial unique index on open designations
    (`program_id, person_id, role` where ACTIVE with no end date);
  - `supervision_relationships_guard`: identity columns immutable, cancelled rows frozen, the
    end date only set or brought forward; not self (supervisor ≠ supervisee, ≠ assignment
    holder); assignment supervision within the assignment's dates and never on a cancelled
    assignment; new rows need ACTIVE Persons (locked `FOR SHARE`); **P41** on insert:
    overlapping person-level cycles (recursive walk over relationships that share at least one
    date, depth ≤ 32, serialized by a transaction advisory lock) and same-program mutual
    assignment supervision over overlapping dates;
  - `program_oversight_guard`: the same lifecycle rules; a new designation needs an ACTIVE
    program and Person and must not overlap an ACTIVE designation with the same program,
    Person and role;
  - `assignments_supervision_guard` (AFTER UPDATE on `assignments`): a changed assignment must
    still contain its ACTIVE supervision, a cancelled assignment has none, and a program
    transfer must not create same-program mutual supervision;
  - the program deactivation guard also refuses current or upcoming oversight; the Person
    guard also refuses deactivation while the Person supervises, is generally supervised, or
    holds a designation that is current or upcoming;
  - no `DELETE` or `TRUNCATE` on either table; `workforce_revisions` accepts
    `supervision_relationship` and `program_oversight` rows (with `program_id`).
- **Contracts** (`@iok/contracts` `supervision.ts`): strict request, response and query
  schemas, routes, kinds, roles and the `cross_program_mutual_supervision` warning. `work.ts`,
  `account-link.ts`, `people.ts` and `audit.ts` gain the staged Batch 2.7 fields (below).
- **API** (`apps/api/src/workforce`): `SupervisionService`, `SupervisionController` (10
  routes), `supervision-projection.ts` (set-based loaders); cascades and checks in
  `WorkService`; the directory filter in `PeopleService`; supervisors on `GET /me/assignments`;
  the program deactivation check in `StructureService`.
- **Backup rehearsal** extended to both tables (fingerprints), their guards and constraints.

## Endpoints (`/api/v1`)

| Method and route                            | Requirement                                                           | Notes                                                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /assignments/:id/supervision`          | `workforce.read` covering the assignment                              | `{items}`; `includeCancelled=true` adds cancelled rows                                                        |
| `POST /assignments/:id/supervision`         | `assignments.manage` covering the assignment's program; not one's own | `{supervisorPersonId, kind, startDate, endDate?, reason?}` → `201 {supervision, warnings}`; `Idempotency-Key` |
| `GET /people/:id/supervision`               | `workforce.read` covering the Person                                  | `{asSupervisee: {general, assignments}, asSupervisor}`                                                        |
| `POST /people/:id/supervision`              | `assignments.manage` organization-wide; not one's own                 | `{supervisorPersonId, kind, startDate, endDate?, reason}` → `201 {supervision, warnings: []}`                 |
| `POST /supervision/:id/end`                 | As creation, for that relationship's type                             | `{version, endDate, reason}`; only earlier, never extended                                                    |
| `POST /supervision/:id/cancel`              | As creation                                                           | `{version, reason}`; entered in error; kept as `CANCELLED`                                                    |
| `GET /organization/programs/:id/oversight`  | `organization.read` or `workforce.read`, organization-wide            | `{items}`; `includeCancelled=true` adds cancelled rows                                                        |
| `POST /organization/programs/:id/oversight` | `assignments.manage` organization-wide; not one's own Person          | `{personId, role, startDate, endDate?, reason}` → `201` designation; `Idempotency-Key`                        |
| `POST /oversight/:id/end`, `/cancel`        | `assignments.manage` organization-wide; not one's own                 | `{version, endDate, reason}` / `{version, reason}`                                                            |

Staged fields that arrive with this batch (they were rejected or empty before):

| Item                                                                        | Batch 2.7 behaviour                                                                                                                                        |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /assignments?supervisedByMe=true`                                      | Assignments the caller's own linked Person currently supervises (that assignment, or its holder generally). No linked Person: nothing. Other values: `400` |
| `GET /people?supervisedByMe=true`                                           | Persons the caller's own linked Person currently supervises (generally, or through a current or upcoming assignment)                                       |
| `primarySupervisor` on `GET /assignments` and `GET /assignments/:id`        | The current (started, not ended) PRIMARY assignment supervisor, or `null`. Absent from other responses                                                     |
| `endedSupervisionIds` (`POST /assignments/:id/end`, `/engagements/:id/end`) | The assignment supervision ended or shortened with the assignment(s)                                                                                       |
| `supervisors` on `GET /me/assignments`                                      | Current supervisors' names, kinds and `scope` (`assignment` or `general`)                                                                                  |

None of these routes or fields widens what a caller can see: every read still needs
`workforce.read` covering the record, and age protection applies.

## Rules

- **Who may supervise (P33).** The supervisor (and the designated Person, see the
  clarifications) must be ACTIVE and have a current engagement of any kind (started, not ended,
  not cancelled): employees and volunteers alike. Otherwise `409`.
- **Not self.** Supervisor = supervisee, or supervisor = assignment holder: `400` (and the
  database refuses it on any path).
- **Self-designation.** An actor whose own account is linked to a Person cannot create, end or
  cancel a relationship in which that Person is the supervisor, the supervisee or the assignment
  holder, nor a designation of that Person: `403`, audited after the rollback as
  `access.escalation_blocked` with `reason: self_supervision` and the actor's role
  (`supervisor`, `supervisee` or `overseer`).
- **Cycles (P41).** General supervision: a new relationship is refused (`409`) when it closes a
  cycle A → B → … → A among ACTIVE general relationships that are all in effect on at least one
  common date. Relationships with disjoint dates, and cancelled ones, never form a cycle.
- **Mutual assignment supervision (P41).** Refused (`409`) when the assignment holder already
  supervises an assignment of the new supervisor in the **same program** over overlapping
  dates; across different programs it is created with `warnings:
["cross_program_mutual_supervision"]` (also recorded in the audit event).
- **Dates.** Calendar dates in America/Toronto with an inclusive end (D5). Assignment
  supervision lies within the assignment; a new one cannot be added to an ended or cancelled
  assignment. Phases (`UPCOMING`, `CURRENT`, `ENDED`) are derived; `null` for `CANCELLED`.
- **Ending** sets or brings forward the last day (never extends; never before the start:
  cancel instead). **Cancelling** marks an entry made in error. Both take the `version`.
- **Idempotency.** Creates accept an `Idempotency-Key`; a replay returns the original response
  (marked `Idempotency-Replayed: true`) after the actor's authority is re-checked, and creates
  nothing.

## Lifecycle handling

Nothing is ended or cancelled silently; every cascaded change gets its own revision and audit
event (`viaAssignment: true`).

| Event                                                  | Effect on supervision and oversight                                                                                                       |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Assignment ended (`POST …/end`)                        | Its ACTIVE supervision running past the new last day ends on that day (`endedSupervisionIds`). One starting after it: `409`, cancel first |
| Engagement ended                                       | The same, for each assignment it ends (`endedSupervisionIds` on the engagement response)                                                  |
| Assignment cancelled (directly or with its engagement) | Its ACTIVE supervision is cancelled with it                                                                                               |
| Assignment corrected                                   | New dates must still contain its ACTIVE supervision (`409`); a program transfer must not create same-program mutual supervision (`409`)   |
| Person deactivated                                     | Refused (`409`) while they supervise, are generally supervised, or hold a current or upcoming designation; end those first                |
| Program deactivated                                    | Refused (`409`) while a current or upcoming designation names it                                                                          |
| Supervisor's engagement ends                           | Nothing changes automatically (P33 is checked when the relationship is created); see clarification 2                                      |

The database guards enforce the same rules (the final authority); their refusals are answered
with `409`, and the "today"-dependent ones join the Batch 2.4 midnight-retry handling.

## Authorization and privacy

- Organization-wide grants only in this batch: `assignments.manage` for changes,
  `workforce.read` for reads (`organization.read` also lists oversight). Program coverage is
  checked through the same `{type: 'program'}` target as Batch 2.4, so Batch 2.8 adds PROGRAM
  scope without changing these code paths.
- Payroll Staff and readers can read supervision; they cannot change it (`403`). SELF-only
  `workforce.read` (Employees) covers no other Person: `404`.
- **Age protection.** A Person hidden from the caller (minor or unknown age, without
  `workforce.read_minors`) is never named: their records are `404` like missing ones,
  relationships naming them as the other party are omitted, `primarySupervisor` is `null`,
  naming them as supervisor gives the same `400` as an unknown id, and supervision revisions are
  marked age-protected if either party is protected.
- Responses carry names, ids, kinds, roles, dates and status only. Reasons live only in
  revisions and audit events (redacted); audit details hold ids and dates, never names.

## Concurrency

**Merge-review audit (2026-11-06): overlapping oversight and mutual supervision.** The guards'
row locks on programs and Persons are SHARED, so two concurrent transactions could each pass an
overlap check before the other committed. Reproduced in plain PostgreSQL before the fix:
two overlapping FINITE designations of one Person, program and role both committed (the
partial unique index covers only open-ended ones), and so did a same-program mutual pair of
assignment supervision. The API was not affected (its Person row locks serialize both cases;
tested). Fixed by migration `20261109130000_program_oversight_overlap_lock`, which only
replaces three guard functions: an insert takes a transaction advisory lock on (program, Person,
role) for oversight, and on (the unordered pair of Persons, program) for assignment supervision,
before the check; a program transfer takes the pair locks for the new program. A second insert
for the same key now waits, then is refused when the first commits or proceeds when it rolls
back. Unrelated programs, Persons and roles never wait. No rule, column, constraint, index or
row changes. Tests: `test/supervision-concurrency.int-spec.ts` (oversight via the API and via
SQL with controlled interleavings, rollback, non-conflicting keys, program and Person
deactivation and cancellation during an uncommitted insert; the SQL mutual pair). The two SQL
oversight tests failed before the fix (the second insert did not wait).

Every mutation: access-control lock (shared) → session and grants re-read → the Persons
involved `FOR UPDATE` in ascending id order → the assignment `FOR SHARE` (creation) or the
relationship row `FOR UPDATE` → idempotency key. Person-level inserts additionally take a
transaction advisory lock inside the guard, so two relationships that form a cycle only
together, with no Person in common, cannot both commit. Tested
(`test/supervision-concurrency.int-spec.ts`): a simultaneous 2-cycle, a 4-cycle closed by two
disjoint relationships (the second waits for the first, then is refused), a 12-Person cycle,
simultaneous same-program and cross-program mutual pairs, two simultaneous PRIMARY supervisors,
ending an assignment while supervision is added, and deactivating a Person while they are made
a supervisee.

## Audit

`workforce.supervision.{created, ended, cancelled}` (subject `supervision`) and
`workforce.oversight.{created, ended, cancelled}` (subject `oversight`); refusals
`access.escalation_blocked` (`self_supervision`) and `access.denied`. Details: type,
assignment, program, supervisor, supervisee or Person ids, kind or role, dates, warnings and
`viaAssignment`. The free-text reason is the event `reason`. The six new actions are in
`AUDIT_ACTIONS`; the audit viewer shows their raw action names until Batch 2.9 adds labels
(no frontend change in this batch).

## Tests and evidence

- **Contracts:** `packages/contracts/src/supervision.spec.ts` (routes, kinds, strictness, no
  access fields, required reasons); `work.spec.ts` and `people.spec.ts` updated from "rejected
  until Batch 2.7" to the new behaviour.
- **API unit:** `src/workforce/supervision-guards.spec.ts` pins each mapped guard message to a
  `RAISE` in the migration.
- **Integration** (`test/supervision.int-spec.ts`, 22 tests): creation, idempotency, reads,
  primary supervisor, revisions and audit; P33 (volunteers, upcoming-only, no engagement,
  inactive); self and date refusals; PRIMARY and duplicate rules; P41 same-program refusal,
  cross-program warning and disjoint dates; general cycles of length 2 and 3, disjoint dates and
  cancelled rows; self-designation on every path (audited); permissions; age protection on every
  read and write; "no access by designation"; `supervisedByMe`; `/me/assignments` supervisors;
  end, extend, stale and cancel; all lifecycle cascades; database guards via SQL; oversight
  (designation, overlap, eligibility, inactive program, deactivation guard, history, audit).
- **Concurrency** (`test/supervision-concurrency.int-spec.ts`, 22 tests, including the merge-review
  oversight, mutual, PRIMARY and duplicate races in the API and in PostgreSQL with controlled
  interleavings), **migration** (`test/supervision-migration.int-spec.ts`, 3 tests: fresh install
  and idempotency; the PRIMARY guard's existing-data refusal and re-application; upgrade of a
  populated Batch 2.6 database with every existing row, permission, role and grant unchanged)
  and **performance** (`test/supervision-performance.int-spec.ts`: 5,000 Persons, 15,000
  assignments, ~3,000 supervision rows; list, `supervisedByMe` and the per-Person view in tens of
  milliseconds locally; `EXPLAIN` uses the three supervision indexes).
- Existing suites updated only where they pinned the staged behaviour (`supervisedByMe` was
  `400`; the trigger list of `assignments`) and the route-protection table (10 new routes).

## Implementation clarifications (for review)

These follow from the approved design but go beyond its exact wording. Each is easy to change.

1. **P33 also applies to oversight designations.** A COORDINATOR or SUPERVISOR designation is
   supervision of a program, so the designated Person must be ACTIVE with a current engagement.
2. **Eligibility is checked when the relationship is created.** If the supervisor's engagement
   later ends, the relationship is not ended automatically (no silent change); deactivating the
   Person is refused until their relationships are ended explicitly.
3. **One PRIMARY at a time.** A target (assignment, or Person generally) has at most one ACTIVE
   PRIMARY relationship on any date, and the same supervisor cannot hold two overlapping
   relationships for the same target. SECONDARY relationships from distinct supervisors are
   unlimited. Enforced by the API and, since the merge review, by the database (migration
   `20261109140000_supervision_primary_overlap_guard`).
4. **Cascades refuse rather than guess** when supervision would start after a new assignment
   end date (`409`, like Batch 2.4 engagement ends). Ending an engagement does not touch the
   Person's general supervision (they may have other engagements).
5. **Program deactivation** is refused while a current or upcoming designation names the
   program (consistent with the other deactivation guards).
6. **No `reason` column** on either table (DATA-MODEL listed one): reasons are kept only in
   revisions and audit events, as for engagements and assignments (P18).
7. **Age-protected supervisors** are not named on `GET /me/assignments` to callers without
   `workforce.read_minors`, so a protected Person is never disclosed through another Person's
   own record.
8. **Response shapes.** Creates return `{supervision, warnings}` so the P41 warning has a home.
   `GET /people/:id` and `GET /assignments/:id` do not embed full supervision lists (API-CONTRACTS
   says "with supervision"); they are read through the dedicated routes, and assignments carry
   `primarySupervisor`.
9. **Oversight list** accepts `organization.read` or `workforce.read` organization-wide; the
   program-scoped `workforce.read` and `hasProgramGrant` (`grants.read`) wait for Batch 2.8.
10. **Cancel** is allowed at any time (entered in error), as for assignments; ending can be
    backdated to any day on or after the start.
11. **Self-designation covers cancel too.** ARCHITECTURE §7.3 says "create, change or end"; a
    cancellation is a change, so it is refused the same way (stricter, never wider).
12. **A hidden Person named in a request** (supervisor or designated Person) gives the same
    `400` as an unknown id, so a request cannot probe for age-protected Persons.
13. **The oversight list uses the `any` access mode** (`organization.read` or `workforce.read`),
    previously used only for reference data. The requirement itself is the one API-CONTRACTS §6
    states; the decorator's comment records the new use.
14. **Database-level serialization of overlap checks** (above): advisory locks inside the
    guards, rather than an exclusion constraint (which would need the `btree_gist` extension).

## Database enforcement of the PRIMARY and duplicate rules (merge review, 2026-11-06)

Before the review, the API refused overlapping PRIMARY relationships and same-supervisor
overlaps, but direct SQL could create both (reproduced: two overlapping PRIMARY supervisors and a
same-supervisor overlap on one assignment). Migration
`20261109140000_supervision_primary_overlap_guard` (forward-only; earlier migrations untouched)
adds the same two checks to `supervision_guard` on INSERT, after a transaction advisory lock
keyed on the target. It is the narrowest enforcement matching the API: no new column, no
exclusion constraint (which would need `btree_gist`), no change for updates (which can only
shorten or cancel). Kept: unlimited distinct SECONDARY supervisors, the same supervisor on other
targets, cross-program mutual supervision, ended and cancelled history, and non-overlapping
periods (inclusive end: a relationship ending on day D overlaps one starting on D, not on D + 1).
The migration first checks existing ACTIVE rows and refuses to apply, changing nothing, if any
already violate either rule (tested, including resolving and re-applying). The API maps both
new guard messages to `409`.

**Lock order and deadlock review.** Every supervision insert takes, in this order: the
assignment row (`FOR SHARE`) → the Person rows (`FOR SHARE`; the API already holds them
`FOR UPDATE` in ascending id order) → the target lock → the pair lock (assignment supervision) or
the global cycle lock (general supervision). A program transfer holds its assignment row
`FOR UPDATE` and takes only pair locks, in key order; an insert on that assignment waits at the
row lock before taking any advisory lock, so no lock is ever taken in the opposite order by two
single-row operations. Oversight uses its own lock namespace. General-supervision inserts all
serialize on the cycle lock (by design since `20261109120000`), so they wait for one another even
for unrelated Persons; assignment supervision for unrelated targets never waits. A multi-row
transaction written directly in SQL could still deadlock against another; PostgreSQL then aborts
one of them, so no invariant can be broken. Tested with a burst of concurrent mixed inserts (no
deadlock, no violation).

## Permission review (merge review, 2026-11-06)

No clarification changes an approved permission. Checked against PERMISSIONS-AND-SCOPES §4 and
API-CONTRACTS §6:

| Area                               | Approved requirement                                          | Implemented                                                                 |
| ---------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Supervision reads                  | `workforce.read` Cov(assignment or person)                    | Same (organization-wide until Batch 2.8); age protection applied            |
| Assignment supervision create, end | `assignments.manage` Cov(assignment); own Person not involved | Same; the program is checked through the Batch 2.4 program target           |
| Person supervision create, end     | `assignments.manage` Org; same safeguards                     | Same                                                                        |
| Program oversight create, end      | `assignments.manage` Org; own Person not involved (P45)       | Same                                                                        |
| Oversight list                     | `organization.read` Org, or `workforce.read` Cov(program)     | Same (program-scoped `workforce.read` waits for Batch 2.8)                  |
| Roles, permissions, grants         | Designations confer no access (P21, P45)                      | No permission, role or grant row is added, changed or read; pinned by tests |

The clarifications only add refusals (self-designation on cancel, P33 for designations, one
PRIMARY, deactivation guards, hidden supervisors) or describe response shapes; none grants a
caller anything the matrix does not.

## Not in this batch

Frontend (2.9: supervision UI, audit labels, My team); PROGRAM and ASSIGNED_PEOPLE scope
resolution and P40 (2.8); documents and qualifications (2.10). No deployment.
