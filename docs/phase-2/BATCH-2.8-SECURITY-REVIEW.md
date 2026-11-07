# Phase 2, Batch 2.8 — Security Review (scoped authorization)

**Review:** independent and read-only, by a separate Claude agent that received the code and the
intended rules, not the implementer's conclusions. **Date:** 2026-11-06.

**Scope:** `fc7a652..HEAD` on `feature/phase-2-batch-2.8-scoped-access`.

**Fix verification:** a second, focused read-only pass by the same reviewer on commit `594293b`.

**Outcome:** no BLOCKER. Two MEDIUM, two LOW-MEDIUM and two LOW findings were confirmed:

- Five are fixed and re-verified CLOSED, each with a regression test that fails against the
  previous code.
- One (finding 4) follows the approved rule and needs an owner decision.

Before the review, the implementer's own scope suite found and fixed one further issue.

## Areas examined

- Resolver correctness and fail-closed behaviour.
- SQL predicates: parameterization, aliases and NULL handling.
- `covers()` / `listPredicate()` parity.
- Cross-program leakage in every read: directory, profile, engagements, assignments,
  supervision, oversight, history, `/users/:id` and `/access/me`.
- Age-protected leakage.
- Escalation: anchors, self-grants, role definitions, transfers, reinstatement, SELF.
- Session and grant staleness.
- Locking, deadlocks and compatibility with the Batch 2.7 advisory locks.
- Unlink and relink.
- Date boundaries.
- The migration's trigger paths.
- Audit, and earlier-phase regressions.

## Findings

| #   | Severity   | Finding                                                                                                                                                                                                                                                                                                              | Status                                                                                                                                                                                                  |
| --- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | LOW        | (Implementer's own suite.) Ending or cancelling a general supervision relationship that a unit-scope reader cannot list returned `403`, which revealed that it exists.                                                                                                                                               | **Fixed** in `b4debdf`: it is now `404`, identical to an unknown id.                                                                                                                                    |
| 1   | MEDIUM     | With organization-wide `workforce.read` plus PROGRAM `assignments.manage`, a caller could correct, end, cancel or supervise **ended** assignments in their program: manage authority was checked against the program, not the assignment.                                                                            | **Fixed and CLOSED** (`594293b`). Without organization-wide manage, the authority must cover the assignment itself (current or upcoming), in `forAssignment` and in supervision create, end and cancel. |
| 2   | MEDIUM     | The directory's `programId`, `positionId`, `workLocationId` and `engagementKind` filters matched any of a visible Person's work, revealing their assignments or paid engagements in programs the caller does not cover.                                                                                              | **Fixed and CLOSED**: filters match covered work only (`engagementKind`: an engagement with a covered assignment).                                                                                      |
| 3   | LOW-MEDIUM | Creating assignment supervision on an assignment of a visible holder gave `403` (another program), `409` (ended) or `404` (unknown). Hidden and missing were distinguishable.                                                                                                                                        | **Fixed and CLOSED**: an assignment the caller cannot see is `404` with the same detail, checked before program coverage and before any replay.                                                         |
| 4   | LOW-MEDIUM | Creating an assignment in a covered program, for a Person the caller can already see, extends the caller's PROGRAM-scoped coverage (including `read_protected` held at PROGRAM) to that Person. A far-future start keeps it, and creation may go through an engagement the caller cannot see. Every step is audited. | **Accepted (Option 1, IOK 2026-11-06)** and documented; audit marker `coverageExtended` added (Q4). See "Review amendments" below.                                                                      |
| 5   | LOW        | Some coverage reads inside transactions used the pool rather than the transaction: Person create and mutate, account-link visibility, `/me`, and protected details and history evaluated before their transaction. Snapshot inconsistency and possible pool starvation.                                              | **Fixed and CLOSED**: every such read uses the transaction.                                                                                                                                             |
| 6   | LOW        | `covers()` computed "today" separately in SQL, while lists used the API date. They could disagree at Toronto midnight.                                                                                                                                                                                               | **Fixed and CLOSED**: `covers()` receives the same organization date (`asOf`).                                                                                                                          |

## Options for finding 4 (decided: Option 1)

1. **Accept and document (current state).** A program manager's authority to place someone in
   their program is, by design, also authority to see them as a program member. The creation
   is audited.
2. **Require the narrower coverage to exist already.** Refuse creation unless every unit-scope
   permission the caller holds at that program (for example `read_protected`) already covers
   the Person. This is stricter, but blocks legitimate onboarding by program managers.
3. **Require a covered engagement.** Refuse creation through an engagement that has no
   assignment covered by the caller. This narrows silent extensions, but blocks adding a first
   program assignment to an existing engagement.

## Suspected and informational (documented, not changed)

- **History after a transfer.** Resolved by review amendment Q1/Q2 (below).
- **Deactivated anchor Person.** Resolved by review amendment Q3 (below): deactivation is
  refused while such a grant is unrevoked.
- **Anchor's own general relationships.** These are listed to the anchor in any phase (ended
  or upcoming). This is harmless, because the supervisee must still be visible.
- **Trigger paths.** An UPDATE that both revokes a grant and changes its scope is not
  validated. It is inert, because a revoked grant can never be reinstated.
- **Performance.** `covers()` adds one time-zone read per unit-scope check.

## Found sound

- **Resolvers:**
  - PROGRAM requires an ACTIVE program and a current or upcoming ACTIVE assignment.
  - ASSIGNED_PEOPLE requires the live link, an ACTIVE anchor, and supervision that is started,
    current and ACTIVE.
  - Assignment versus general supervision scope matches P40.
  - DEPARTMENT is inert.
  - SELF is excluded everywhere outside `/me`.
- **SQL:**
  - The TS and SQL branches agree.
  - Every value is parameterized; `Prisma.raw` is used only for literal aliases.
  - No alias collisions.
  - The inclusive end is handled correctly.
- **Reads:**
  - Directory, profile, engagements, assignments, supervision (including the minors filter on
    both parties), oversight (`hasProgramGrant` only for `grants.read`) and history (entity
    filter, protected snapshots, age-protected revisions) are narrowed correctly.
  - `/users/:id` and `/access/me` are correct.
- **Grants:**
  - The ASSIGNED_PEOPLE anchor is derived; arbitrary anchors are refused.
  - A PROGRAM grant needs an ACTIVE program.
  - Delegation is evaluated against organization-wide authority, and self-grants are refused.
  - Scope-allowed permissions are filtered.
  - `assignments.manage` is not allowed at ASSIGNED_PEOPLE.
- **Migration:**
  - The pre-flight check is in place.
  - DEPARTMENT is refused, and a revoked grant cannot be reinstated.
  - Unlink ordering matches the API.
  - The program deactivation guard is in place.
  - Every Batch 2.5 link check is kept.
- **Locking:**
  - Mutations re-read grants and coverage under the shared lock, with the transaction.
  - Access changes take the lock exclusively.
  - No new row locks were added, so no new deadlock risk with the Batch 2.7 locks.
- **Other:**
  - The self-supervision block stays.
  - General supervision and oversight remain organization-only.
  - Hidden rows return `404` before `403`.

## Evidence

- **Negative control:** the three regression tests for findings 1–3 fail against the code
  before `594293b` and pass after it.
- **Full suite:** the integration suite passes (results in `BATCH-2.8-LOCAL-VERIFICATION.md`).
- **Re-verification:** the reviewer marked each fixed finding CLOSED with file and line
  evidence. Its only note on the fixes was a negligible millisecond gap in one re-read of the
  clock inside `forEngagement`.

## Review amendments and independent re-review (2026-11-06, PR #21)

IOK approved Q1–Q5 and F4 Option 1 in the PR #21 review (`docs/DECISIONS.md`). They were
implemented in `fe908cf` and re-reviewed independently (read-only, a separate Claude agent given
the code and the approved rules, not the implementer's conclusions). Re-review fixes are in the
following commit.

### F4: protected details and P22 timing (confirmed)

- No path makes protected details readable before the new assignment is covered under P22:
  coverage is evaluated per request from committed rows, and an upcoming assignment is covered
  from the moment its creation commits. There is no earlier window.
- The deliberate expansion: PROGRAM-scoped `read_protected` (and `read_minors`) reach the Person
  from creation, however far ahead the start date. A back-dated, already-ended assignment widens
  nothing; cancellation removes the coverage on the next request.
- No path reaches a Person the caller could not already see: creation and transfer re-check
  visibility (including age protection) under the Person row lock; a hidden minor is `404`.
- Audit coverage: `workforce.assignment.created` / `.transferred` / `.corrected` (reinstatement)
  carry `coverageExtended: true` and `extendedPermissions` when the change widened the actor's own
  coverage; every protected-details read is audited (`workforce.person.protected_viewed`).

### Re-review findings

| #   | Severity  | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Status                                                                                                                                                         |
| --- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | LOW       | After a transfer, supervision relationships recorded in the previous program (for example ended ones) are still listed to destination readers on `GET /assignments/:id/supervision` and `GET /people/:id/supervision`. Q1 covers revisions, not current rows.                                                                                                                                                                                                                                                                                         | **Owner decision.** Not changed: hiding rows would be a new rule. Options: hide relationships that ended before the last transfer from unit scopes, or accept. |
| R2  | LOW       | Reinstating an ended assignment (organization-wide authority) could widen the actor's PROGRAM-scoped coverage without the Q4 marker.                                                                                                                                                                                                                                                                                                                                                                                                                  | **Fixed**: the marker is computed for transfers and reinstatements; regression test fails against the previous code.                                           |
| R3  | LOW       | The deactivation guard is race-safe under READ COMMITTED only; a direct SQL session at REPEATABLE READ could deactivate while a grant commits.                                                                                                                                                                                                                                                                                                                                                                                                        | **Documented** in the migration. API paths are serialized by the access-control lock and use READ COMMITTED.                                                   |
| R4  | LOW       | An expired, unrevoked grant could be revived by direct SQL (`valid_until` extended) after deactivation, so reactivation would restore it.                                                                                                                                                                                                                                                                                                                                                                                                             | **Fixed**: trigger `user_role_grants_anchor_validity` refuses validity changes while the anchor is not ACTIVE; test fails against the previous migration.      |
| R5  | LOW       | The concurrent history test could assert nothing (all reads answered before the transfer).                                                                                                                                                                                                                                                                                                                                                                                                                                                            | **Fixed**: the transfer is held in flight; reads are shown to wait for it, and at least six responses are checked.                                             |
| R6  | INFO      | `revision` numbers on the visible transfer revision reveal that earlier revisions exist; a reader covering both programs also loses the previous-program revisions after a transfer (matches the rule); the `409` gives the number of anchored grants; the trigger-mapped `409` path is reachable only on a clock disagreement and is untested; a missing `::timestamptz` cast (fixed); migration atomicity depends on Prisma's per-migration transaction; the pre-flight inner-joins `persons`; three extra coverage reads per creation or transfer. | Documented. The cast was added.                                                                                                                                |
| R7  | SUSPECTED | Outside this diff: a supervisor from another program is named to program readers on supervision lists, though a code comment says no relationship names a worker outside the caller's coverage.                                                                                                                                                                                                                                                                                                                                                       | Not confirmed; recorded for review with R1.                                                                                                                    |

Found sound by the re-review: the Q1 filter (NULL program fails closed, every writer records the
program, single-statement evaluation, `entityType` cannot bypass it, history is the only revision
reader, audit is organization-only); Q2; Q3 (API check and trigger agree on scope, revocation and
expiry; clock disagreement only refuses; MERGED covered; nothing revoked; unlink and relink
safeguards unchanged; lock order consistent, no deadlock); the `resolveScopeId` change; the
migration (forward-only, pre-flight first); Q4 (same transaction, absent when unchanged, not
written on replay, audit only); the tests (substantive, races proven to block).

## R1 and R7 (approved 2026-11-06) and the second independent re-review

**R7 (confirmed authorization defect, fixed).** The supervision-list predicate checked the
assignment's coverage and age protection, but not `workforce.read` coverage of the named
supervisor, so a unit-scope reader could learn the name and id of a supervisor working only in
another program. Every projection that names a supervisor or designated Person now applies
`nameFilter`: for unit scopes, a Person is named only if non-SELF `workforce.read` covers them
(plus `read_minors` when age-protected) or they are the reader's own linked Person.
Audited projections:

| Projection                                                                                        | Result                                                      |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `GET /assignments/:id/supervision`, `GET /people/:id/supervision` (both parties, all three lists) | Filtered                                                    |
| `primarySupervisor` (assignment detail and list)                                                  | `null` when not nameable                                    |
| Supervision history revisions (`supervisorPersonId`)                                              | Excluded when not nameable                                  |
| Supervision end/cancel                                                                            | `404` (same as an unknown id) when not nameable             |
| Supervision create replay (idempotency)                                                           | Visibility re-checked before replay (re-review L3)          |
| Program oversight via PROGRAM-scoped `workforce.read`                                             | Filtered; `organization.read` holders unchanged (Batch 2.7) |
| `/me/assignments`                                                                                 | Unchanged (approved self-service names; no SELF change)     |
| Directory, profile, engagements, error messages, P41 warnings                                     | No supervisor names or ids (verified)                       |

**R1 (approved, fixed).** Unit scopes do not see assignment supervision that ended before the
assignment's latest transfer into its current program; current and upcoming relationships stay;
organization-wide readers and the stored records are unchanged. Before implementing, the
transfer history was verified: the only program writer records a `transferred` revision in the
same transaction, and revisions are append-only. The cutoff is that revision's organization-local
date. Where the history cannot support it, nothing is approximated: unit scopes see no ended
relationship of that assignment (fail closed). A deferred constraint trigger
(`20261112120000_assignment_transfer_revision_guard`) now refuses any program change committed
without its transfer revision.

### Second re-review findings

| #    | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                            | Status                                                                                                                                                                                                                                       |
| ---- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1   | LOW      | The cutoff trusted the history when only the latest revision recorded the current program; legacy out-of-band program changes could yield an approximated cutoff.                                                                                                                                                                                                                  | **Fixed**: trusted only if the latest transfer went into the current program and every later revision (or every revision without a transfer) records it; the transfer row is chosen by revision number. Test fails against the previous code |
| L2   | LOW      | A relationship ending on the transfer day stays visible to the destination program afterwards (inclusive end date: it was in effect at the transfer).                                                                                                                                                                                                                              | **Approved and fixed** (IOK 2026-11-06): visible on the transfer date, hidden from the following local day (`end_date > cutoff`); see "L2" below                                                                                             |
| L3   | LOW      | An idempotent replay of a supervision create could name a supervisor the caller no longer sees.                                                                                                                                                                                                                                                                                    | **Fixed**: visibility re-checked before any replay. Test fails against the previous code                                                                                                                                                     |
| L4   | LOW      | Revision timestamps came from the database driver's clock, the API's "today" from the injectable clock.                                                                                                                                                                                                                                                                            | **Fixed**: revisions record the API clock                                                                                                                                                                                                    |
| L5   | LOW      | Test gaps (`asSupervisor`, legacy history, valid raw-SQL transfer, replay).                                                                                                                                                                                                                                                                                                        | **Fixed**: four tests added; the transfer race test is a consistency check only (the update and revision commit together)                                                                                                                    |
| INFO | —        | The trigger can be bypassed by privileged roles (replica mode, disabled triggers); the function has no fixed `search_path` (not `SECURITY DEFINER`, consistent with the other guards); generic codes reveal existence without names (PRIMARY overlap `409`, cross-program mutual-supervision warning, `409` for cancelled rows); per-row subqueries use the revision unique index. | Documented                                                                                                                                                                                                                                   |

Found sound: R7 on every traced projection; the own-Person exception (live link only, no SELF
grant, NULL fails closed); organization-wide access and `/me/assignments` unchanged; R1 NULL and
time-zone handling; the trigger does not refuse API transfers (same transaction, no savepoints,
row lock serializes concurrent transfers); the migration is forward-only.

## L2 (approved 2026-11-06) and its focused re-review

**Rule.** For unit-scope readers, an assignment-supervision relationship ending on the
assignment's transfer date is listed on that date (inclusive end) and hidden from the following
America/Toronto day. Implemented in `keptAfterTransferSql` by comparing the end date strictly
after the verified cutoff (`end_date > cutoff`), while the existing "ends on or after today"
clause keeps it on the transfer date itself. Everything else is unchanged: the cutoff
derivation and its fail-closed cases, R7 and age protection, organization-wide access, stored
records and audit history. The rule applies everywhere R1 applies (both lists, end/cancel and
history), with the request's single organization date.

**Tests** (`test/scoped-transfer-day.int-spec.ts`, controlled clock): the transfer day (and
23:59 that day), 00:01 the following day, a subsequent transfer (the cutoff moves to the new
transfer date; the previous program no longer reaches the assignment), an age-protected
supervisor (`read_minors` required on the transfer day, hidden from the next), a supervisor the
reader does not cover (R7: never named; named on the transfer day to a reader covering both
programs, hidden from the next), a relationship recorded after the transfer but ending that day
(lists and history), a never-transferred control (ended relationships stay), end/cancel `404`
identical to an unknown id, and organization-wide completeness with records unchanged.
Negative control: the following-day and subsequent-transfer tests fail with the previous
comparison (`>=`); the transfer-day test passes with both (no change on that day).

**Focused independent re-review (read-only, a separate Claude agent):** no BLOCKER, HIGH or
MEDIUM finding. The change only tightens visibility. Verified: the SQL truth table (open-ended,
upcoming, ending today, ending on the cutoff before today, before the cutoff, strictly after it,
no transfer, untrustworthy history), one helper and one request date for lists, end/cancel and
history, consistent time zones, no regression to R1, R7, organization-wide readers or
`/me/assignments`, and substantive tests.

| #    | Severity | Finding                                                                                                                                                                                                                                                                              | Status                                                                                                                                                |
| ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| L2-1 | LOW      | No test kept a relationship that ended strictly after the transfer date but before today.                                                                                                                                                                                            | **Fixed**: a relationship ending the day after the transfer is listed (and in history) after it ends, until a later transfer moves the cutoff past it |
| L2-2 | LOW      | No transfer-day check that a destination manager can still act on the relationship.                                                                                                                                                                                                  | **Fixed**: on the transfer day a stale-version cancel is `409` (found, unchanged), the next day `404`                                                 |
| L2-3 | INFO     | A transfer committed across local midnight could take the next day as its cutoff (the revision time is read after the request date).                                                                                                                                                 | Documented: only hides more (fail-closed direction)                                                                                                   |
| L2-4 | INFO     | The cutoff is the recorded date, which is correct because transfers take effect immediately; an impossible `-infinity` end date would now be hidden; DST is not exercised in this suite (time zone handling is shared with the DST-tested P22 code); the tests share state in order. | Documented                                                                                                                                            |
| L2-5 | INFO     | A missing comma in `OPEN-DECISIONS.md`.                                                                                                                                                                                                                                              | Fixed                                                                                                                                                 |
