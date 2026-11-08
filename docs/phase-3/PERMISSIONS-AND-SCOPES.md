# Phase 3 Permission and Scope Matrix (Proposal)

Status: **proposal; nothing is activated.** Each activation is listed here, put in its batch's
migration and pinned by the catalogue test **[Existing rule]**.

These Phase 1 and 2 rules are unchanged **[Existing]**:

- deny by default;
- grants re-read per request and inside mutations;
- delegation and account control;
- MFA for every non-SELF grant;
- age protection;
- ended assignments outside unit scopes (P22);
- relationships are not permissions;
- B13-4 permission dependencies (fail closed).

## 1. Permissions

| Key                                       | Status today | Proposed allowed scopes      | Sensitivity | Delegable | Batch | Purpose                                                                                                    |
| ----------------------------------------- | ------------ | ---------------------------- | ----------- | --------- | ----- | ---------------------------------------------------------------------------------------------------------- |
| `schedules.read`                          | RESERVED     | Org, Program, Assigned, Self | Standard    | Yes       | 3.1   | View duties, templates (managers), coverage and publications in scope; SELF = one's own published schedule |
| `schedules.manage`                        | RESERVED     | Org, Program (Dept inert)    | Standard    | Yes       | 3.1   | Templates, occurrences, exceptions, coverage requirements and assignments; never one's own duties          |
| `schedules.publish` **(new)**             | —            | Org, Program                 | Standard    | Yes       | 3.2   | Publish pending changes for a program [Decision S10]                                                       |
| `schedules.approve_overlap` **(new)**     | —            | Org, Program                 | Sensitive   | Yes       | 3.3   | Authorize or revoke overlaps; must cover **both** programs; never the Person or a holder [Decision S10]    |
| `schedules.read_coverage_terms` **(new)** | —            | Org, Program                 | Sensitive   | Yes       | 3.4   | See the coverage pay-arrangement category [Decision S15]                                                   |

**Proposed dependencies** (B13-4 mechanism **[Existing]**):

- `schedules.manage` requires `schedules.read`;
- `schedules.publish` requires `schedules.read`;
- `schedules.approve_overlap` requires `schedules.read`;
- `schedules.manage` also requires `workforce.read`, because managers must see the people they
  schedule.

## 2. Built-in roles [Decision S25]

| Permission                      | OWNER (Org) | ADMIN (Org)        | EMPLOYEE (Self)         | PAYROLL_STAFF (Org)                 |
| ------------------------------- | ----------- | ------------------ | ----------------------- | ----------------------------------- |
| `schedules.read`                | ✓ auto      | ✓ (already listed) | ✓ (already listed; own) | — (recommended until Phase 6) [S25] |
| `schedules.manage`              | ✓ auto      | ✓ (already listed) | —                       | —                                   |
| `schedules.publish`             | ✓ auto      | ✓ proposed         | —                       | —                                   |
| `schedules.approve_overlap`     | ✓ auto      | ✓ proposed         | —                       | —                                   |
| `schedules.read_coverage_terms` | ✓ auto      | ✓ proposed         | —                       | — (Phase 6 decides)                 |

- **Program managers:** IOK creates a custom role, "Program Scheduler" (`schedules.read`,
  `schedules.manage`, `schedules.publish`, `workforce.read`), granted at PROGRAM scope per
  program.
- **Supervisors:** a custom role with `schedules.read` at ASSIGNED_PEOPLE.
- None of these are seeded **[Existing convention]**.

## 3. Coverage (reach) per scope

| Scope (`scope_id`)              | Duties covered                                                                                            | Templates and coverage                                      | Notes                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| ORGANIZATION                    | All, including those of ended assignments                                                                 | All                                                         | Age protection still needs `workforce.read_minors`                                                              |
| PROGRAM (program id)            | Duties whose **occurrence `program_id`** is the scope program and whose assignment is current or upcoming | Same                                                        | A duty's program is frozen at creation (S17); transfers are refused while future duties exist, so the two agree |
| ASSIGNED_PEOPLE (own Person id) | Duties of assignments the grantee currently supervises (assignment or person supervision; P40)            | Read only (`schedules.manage` is not allowed at this scope) | Includes past duties of those **current** assignments [Decision S19]                                            |
| SELF                            | One's own duties and coverage duties, **published revisions only**                                        | —                                                           | Through `/me/schedule` only                                                                                     |
| DEPARTMENT                      | Nothing (inert)                                                                                           | —                                                           | **[Existing]**                                                                                                  |

**Implementation:** the duty predicate is the Phase 2 `assignmentCoveredSql` applied to the
occurrence's assignment, AND'ed with the age-protection predicate on its Person **[Existing]**.
A **schedule parity test** compares, for random worlds, list inclusion with
`covers(schedules.read, occurrence)`, as the Phase 2 parity test does for assignments.

## 4. Visibility projections

| Viewer → subject                                                | What is returned                                                                                                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Program manager → duty in their program                         | Full duty, revisions, coverage, the substitute's display name (same program, S12), overlap status                                                                                    |
| Program manager → the same Person's duty in **another** program | **Not returned**. Conflict checks report "busy (other program), {time range}" without program, position or label, and only when the manager is scheduling that Person [Decision S29] |
| ASSIGNED_PEOPLE supervisor → supervised assignment's duty       | Published revisions, coverage existence and the substitute's display name                                                                                                            |
| Employee → own duty                                             | Published revision; "Covered by {display name}" for covered parts [Decision S20]                                                                                                     |
| Employee (substitute) → the duty they cover                     | Time, program, position, label, location; the original holder's display name [Decision S20]                                                                                          |
| Anyone → coverage reason                                        | Category to managers covering the duty; never the note to employees; never to the substitute                                                                                         |
| Anyone → pay arrangement                                        | Only with `schedules.read_coverage_terms` covering the program                                                                                                                       |
| Anyone → age-protected Person's duties                          | Only with `workforce.read_minors` coverage, or oneself                                                                                                                               |

## 5. Mutation checks (inside the transaction, after locks)

| Operation                                           | Check                                                                                                                                                                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create or edit a template or occurrence             | `schedules.manage` covers the assignment; `workforce.read` covers the Person; the actor is not the Person                                                                          |
| Edit a started occurrence                           | Organization-scope `schedules.manage`, `exception: true`, reason [Decision S24]                                                                                                    |
| Create a coverage requirement                       | `schedules.manage` covers the original duty; the actor is not the original holder                                                                                                  |
| Assign a substitute                                 | The above, **and** `schedules.manage` covers the substitute's assignment (same program under S12), **and** `workforce.read` covers the substitute; the actor is not the substitute |
| Publish                                             | `schedules.publish` covers the program; no item is the actor's own duty or coverage (`own_schedule`) [Decision S29]                                                                |
| Authorize an overlap                                | `schedules.approve_overlap` covers both assignments' programs; the actor's Person is neither the subject nor a holder                                                              |
| Move future duties (position change)                | `schedules.manage` and `assignments.manage` cover both assignments                                                                                                                 |
| `scheduleResolution` on a Phase 2 assignment change | `schedules.manage` covers the assignment, in addition to the Phase 2 requirements                                                                                                  |

Refusals are audited `access.denied` or `access.escalation_blocked`, with the reasons
`own_schedule`, `self_overlap_approval` or `cross_program_coverage` **[Existing actions]**.
