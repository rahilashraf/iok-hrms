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
| 4   | LOW-MEDIUM | Creating an assignment in a covered program, for a Person the caller can already see, extends the caller's PROGRAM-scoped coverage (including `read_protected` held at PROGRAM) to that Person. A far-future start keeps it, and creation may go through an engagement the caller cannot see. Every step is audited. | **Not changed: owner decision.** It follows the approved rule (create = Cov(program) + Cov(person); API-CONTRACTS §5, ARCHITECTURE §8.5). Options below.                                                |
| 5   | LOW        | Some coverage reads inside transactions used the pool rather than the transaction: Person create and mutate, account-link visibility, `/me`, and protected details and history evaluated before their transaction. Snapshot inconsistency and possible pool starvation.                                              | **Fixed and CLOSED**: every such read uses the transaction.                                                                                                                                             |
| 6   | LOW        | `covers()` computed "today" separately in SQL, while lists used the API date. They could disagree at Toronto midnight.                                                                                                                                                                                               | **Fixed and CLOSED**: `covers()` receives the same organization date (`asOf`).                                                                                                                          |

## Options for finding 4 (owner decision)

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

- **History after a transfer.** Assignment revisions are filtered by the assignment's current
  coverage. After a transfer into the reader's program, the earlier snapshots from the
  previous program are visible.
- **Deactivated anchor Person.** Their ASSIGNED_PEOPLE grants stay unrevoked (they cover
  nothing while inactive) and apply again on reactivation. Unlink and relink do not revive
  revoked grants. Revoking grants on deactivation is a possible follow-up.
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
