# Phase 3 Architecture Refinements (Revision 2)

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.**
Revision 2. It applies where `ARCHITECTURE-CLARIFICATIONS.md` (Revision 3) does not supersede
it. Nothing is implemented.

- Every choice below was a proposal and is now approved as recorded in `OPEN-DECISIONS.md` §0.
- Choices that need the owner are listed in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §7, as
  new decisions S33–S42 and revised S1, S11, S13, S16, S17, S21, S23 and S29.

| Review item       | Section |
| ----------------- | ------- |
| 1. S1/SD1         | R1      |
| 2. S11/C1         | R2      |
| 3. S13            | R3      |
| 4. S16/S17/C2     | R4      |
| 5. S21            | R5      |
| 6. S29            | R6      |
| 7. S23            | R7      |
| 8. Reconciliation | R8      |
| 9. New decisions  | R9      |

## R1. One assignment per occurrence: co-teaching, simultaneous and shared duties [S1, S33]

### R1.1 The rule restated

A `ShiftOccurrence` is **one Person's expected duty under one assignment**. Duties that several
people perform together are several occurrences. An optional **duty group** records that they
belong together [Decision S33].

### R1.2 Worked cases

| Case                                                                                                      | Model                                                                                                                                                                                                                                                                                                                                 | Why                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Co-teaching:** teachers T1 and T2 both teach Grade 4, 08:30–15:30                                       | Two occurrences: T1's School assignment and T2's School assignment, same times and label, both in duty group G ("Grade 4 classroom", `kind = CO_DELIVERED`, `required_staff = 2`)                                                                                                                                                     | Each teacher is expected separately. Each can be covered, cancelled or moved separately. Phase 4 allocates each teacher's attendance to their own occurrence |
| **One teacher absent in co-teaching**                                                                     | A coverage requirement on T1's occurrence only. T2's occurrence is untouched. The group view shows "1 of 2 staffed, 1 covered by S"                                                                                                                                                                                                   | Coverage remains per person and per interval                                                                                                                 |
| **Simultaneous duties of one Person** (Scenario A: School 08:30–15:30 and Hifdh 11:00–13:00)              | Two occurrences on two **different** assignments (School teacher, Hifdh teacher), plus an overlap authorization for the pair. No group                                                                                                                                                                                                | They are distinct responsibilities with distinct supervision, policy and (later) pay. Grouping is for several **people**, not several duties of one person   |
| **One Person, two responsibilities in the same assignment at once** (e.g. supervising two adjacent rooms) | **One** occurrence with a descriptive label ("Rooms 4A + 4B")                                                                                                                                                                                                                                                                         | Same assignment means the same responsibility. Two occurrences would be a same-assignment overlap, which is impossible (R2)                                  |
| **Shared responsibility:** "either Imam A or Imam B leads Dhuhr" (rota not yet decided)                   | **Not an occurrence until someone is responsible.** The Masjid scheduler assigns the duty to one Imam's assignment (R7 timetable grid). The other Imam can be named as cover if needed. Revision 3: for series duties such as Salah, the responsibility is a program-level **slot** whose holder can change without duplication (R13) | An occurrence with no responsible Person would give Phase 4 nothing to confirm against, and nobody to notify. "Open shifts" are deferred [Decision S33]      |
| **Team duty with a minimum** (e.g. at least 3 volunteers on event setup, 4 signed up)                     | Four occurrences in one group, `kind = TEAM`, `required_staff = 3`                                                                                                                                                                                                                                                                    | Staffing levels are visible. Each volunteer's service stays individually attributable (Phase 5)                                                              |
| **Lead and assistant** (e.g. Hifdh teacher plus an assistant)                                             | Two occurrences (each on their own assignment and position) in one group; the role is evident from the position                                                                                                                                                                                                                       | Positions already carry the role                                                                                                                             |

### R1.3 Duty group (proposed, optional) [Decision S33]

| Field              | Meaning                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `program_id` | A group lives in **one program**. Every member occurrence must be in that program. Cross-program "together" duties stay ungrouped, preserving program isolation |
| `kind`             | `CO_DELIVERED`, `TEAM` (`ROTA` withdrawn in Revision 3: rotas are `SINGLE` responsibility slots, R13)                                                           |
| `label`            | e.g. "Grade 4 classroom"                                                                                                                                        |
| `local_date`       | Members are on the same attribution date                                                                                                                        |
| `required_staff`   | Optional minimum, for staffing indicators only                                                                                                                  |
| Template linkage   | A **group template** (`duty_group_templates`) links member templates, so co-teaching recurs. Members still each belong to their own assignment template         |

**What a group never does:**

- confer access;
- merge or share attendance;
- create pay;
- block publication.

Under-staffing is a warning.

**Attendance allocation (Phase 4 contract):**

- Each `ExpectedWorkSegment` belongs to exactly one Person and assignment, and carries
  `dutyGroupId?` for display.
- Phase 4 never allocates one Person's attendance to another Person's occurrence.
- The group is irrelevant to unique physical time.

**If the owner declines S33:** co-teaching still works as separate occurrences with matching
labels. Only the "staffed 1 of 2" indicator and recurring grouping are lost.

## R2. Exclusion constraints, revisions and coverage [S11, C1]

### R2.1 The exact invariants

Intervals are half-open (`[start, end)`). "Live" means not cancelled.

| ID     | Invariant                                                                                                                                       | State it applies to                                                                                   |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **I1** | Two live occurrences of the **same assignment** never overlap                                                                                   | **Working state** (what managers edit: current drafts and pending changes)                            |
| **I2** | Two **published** live occurrences of the same assignment never overlap                                                                         | **Published state** (what employees and Phase 4 see)                                                  |
| **I3** | Live coverage requirements of one occurrence never overlap, and each lies inside its occurrence's **working and published** intervals           | Both                                                                                                  |
| **I4** | Active coverage assignments (draft or confirmed) of one requirement never overlap, and each lies inside its requirement                         | Both                                                                                                  |
| **I5** | One substitute assignment is never booked twice at once: its active coverage intervals never overlap each other **or** its own live occurrences | Working; and published for confirmed ones                                                             |
| **I6** | Live occurrences and active coverage of an assignment lie within the assignment's dates and program (by attribution date)                       | Working and published                                                                                 |
| **I7** | Overlaps between **different** assignments of one Person are allowed only under an active authorization                                         | **Not a database invariant**. Checked by the service in drafts (flag) and at publication (block) [S9] |

### R2.2 Why one constraint on the working copy is not enough

Publication can publish **some** pending changes and not others. Example:

1. Occurrence X is published 09:00–10:00, and Y is published 10:00–11:00. Both are on the same
   assignment.
2. The manager moves Y to 08:00–09:00 (pending) and then X to 10:00–11:00 (pending). The
   working state is valid.
3. Publishing **only X** would give X at 10:00–11:00 alongside the published Y at
   10:00–11:00, which breaks I2.

So the **published** intervals need their own guarantee. Proposal:

- `shift_occurrences` carries **denormalized published columns**: `published_start_at`,
  `published_end_at`, `published_live`. They are set only by publication, and always equal
  the published revision (a trigger checks this).
- There are two guarantees, one per state, using the **same mechanism**.

### R2.3 Option A: exclusion constraints with `btree_gist` (approved, preferred)

```sql
-- I1 working state
EXCLUDE USING gist (assignment_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)
  WHERE (status <> 'CANCELLED') DEFERRABLE INITIALLY DEFERRED;
-- I2 published state
EXCLUDE USING gist (assignment_id WITH =, tstzrange(published_start_at, published_end_at, '[)') WITH &&)
  WHERE (published_live) DEFERRABLE INITIALLY DEFERRED;
-- I3 requirements per occurrence; I4 coverage per requirement; I5 coverage per substitute assignment
EXCLUDE USING gist (occurrence_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&) WHERE (status <> 'CANCELLED') DEFERRABLE INITIALLY DEFERRED;
EXCLUDE USING gist (requirement_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&) WHERE (status IN ('DRAFT','CONFIRMED')) DEFERRABLE INITIALLY DEFERRED;
EXCLUDE USING gist (substitute_assignment_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&) WHERE (status IN ('DRAFT','CONFIRMED')) DEFERRABLE INITIALLY DEFERRED;
```

- **`DEFERRABLE INITIALLY DEFERRED`:** a single transaction that **swaps** two duties (X
  09:00 → 10:00 and Y 10:00 → 09:00) passes. Checking row by row would fail on the
  intermediate state. The constraint is checked at commit.
- **Revisions are not constrained:** append-only revision tables are history, not state.
- **Cancelled rows are excluded** by the `WHERE` predicate, so cancelling frees the slot.
- **Not expressible as an exclusion constraint,** because they span two tables:
  - I5's "coverage versus the substitute's own occurrences";
  - I3/I4 containment;
  - I6.

  These are **deferred constraint triggers** (`CREATE CONSTRAINT TRIGGER … DEFERRABLE INITIALLY
DEFERRED`) that run at commit and lock the assignment row (`FOR SHARE`) to read a stable
  state.

- **Changes to existing occurrences:**
  - Shortening or moving an occurrence so that a live requirement or coverage falls outside it
    fails at commit (the containment trigger).
  - The service first offers "release or adjust coverage" (`409 COVERAGE_OUTSIDE_DUTY`), so
    users rarely reach the database error.

**Is `btree_gist` necessary?**

- Exclusion constraints need GiST operator classes for **both** columns. `uuid WITH =` has no
  GiST operator class in core PostgreSQL, so `btree_gist` is required for Option A.
- `btree_gist` ships with standard PostgreSQL contrib. It is marked **trusted** (since
  PostgreSQL 13), so a database owner with `CREATE` on the database can install it without
  superuser rights.
- Whether the production provider's image includes contrib **must be verified before Batch
  3.1** [Decision S11]. This is a documentation and checklist step, not a prototype.

### R2.4 Option B: no extension (fallback; not approved, see `OPEN-DECISIONS.md` §0.4)

> **Superseded in Revision 3:** see [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) R10 (Option B is **not** equivalent to exclusion constraints; it holds only under the conditions and tests in R10.3–R10.6).

| Invariant  | Mechanism                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1, I2, I5 | A **deferred constraint trigger** on `shift_occurrences` and `coverage_assignments`. At commit it takes `pg_advisory_xact_lock(hashtextextended('sched:asg:' \|\| assignment_id, 0))` (a per-assignment serialization lock), then queries for overlapping live rows of that assignment (working, published, coverage). A hit raises `exclusion_violation` |
| I3, I4     | The same pattern, keyed by occurrence and by requirement                                                                                                                                                                                                                                                                                                  |
| I6         | The same containment triggers as Option A                                                                                                                                                                                                                                                                                                                 |

- **Why it is safe:**
  - every insert or update of a guarded row fires the trigger;
  - the advisory lock serializes concurrent commits touching the same assignment;
  - the second committer sees the first's rows, because the trigger runs after the lock is
    granted in READ COMMITTED.
- **Costs:**
  - more code to review;
  - checks at commit rather than by index;
  - ordinary B-tree indexes on `(assignment_id, start_at)` keep the queries fast.
- **Same tests:** the integration tests assert behaviour (refusal, swap allowed, races), so
  they are identical for A and B. Switching options does not change the test suite (Option B itself requires separate owner approval, `OPEN-DECISIONS.md` §0.4).

### R2.5 Recommendation

> **Superseded in Revision 3:** see [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) R10.4 and S11 (revised).

- Use **Option A** (`btree_gist`), which is approved. If the provider does not support it, implementation stops pending a separate owner decision. Option B is **not approved** (separate owner decision required, `OPEN-DECISIONS.md` §0.4).
- Either way, the service also checks the same rules **before** writing, so users get
  friendly `409`/`422` errors. The database is the backstop.

## R3. Safeguarding versus suitability [S13, S34, S35]

### R3.1 Principle

- **The system does not decide which qualifications are legally required.** IOK decides and
  configures it; the system enforces what IOK configured, as configured.
- Nothing in the code names a qualification, a law or a check type **[Confirmed: no invented
  rules]**.

### R3.2 Three tiers

| Tier                                       | What it is                                                                                                       | Source in Phase 2                                                                                                                                                                                               | Phase 3 behaviour                                                                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Mandatory safeguarding requirements** | Requirements IOK designates as **blocking** (for example a check IOK requires before anyone works with children) | An existing `eligibility_requirements` row (qualification type, plus optional position, program and engagement kind, and dates) **plus a new `enforcement = BLOCKING`** [Decision S34, compatibility change C6] | A duty (original **or** substitute) whose holder does not meet it **on the duty's dates** cannot be published. A coverage assignment cannot be created. **No override in Phase 3** [Decision S35] |
| **2. Configurable qualification checks**   | Requirements IOK marks `ADVISORY` (useful, not mandatory)                                                        | The same table, `enforcement = ADVISORY`                                                                                                                                                                        | A warning that must be acknowledged with a reason. The acknowledgement is recorded in the publication or coverage snapshot                                                                        |
| **3. Position suitability**                | Whether a substitute's position fits the duty's position                                                         | Positions exist; there is **no** compatibility model                                                                                                                                                            | Same position: no message. A different position: a warning that must be acknowledged. A future "compatible positions" configuration is deferred [Decision S13]                                    |

### R3.3 What the system can safely enforce today, using Phase 2 data

**The evaluation is the existing Phase 2 derived eligibility logic** **[Existing:
`bestQualification`, states MET / EXPIRING_SOON / UNVERIFIED / EXPIRED / MISSING]**, evaluated
for the **duty's dates** instead of "today".

- **When a requirement applies:** the duty's assignment matches the requirement's position,
  program and engagement kind (null means any), and the duty's attribution date is within the
  requirement's dates.
- **When it is met:** the Person has an active qualification of the type whose **latest
  verification decision is `VERIFIED`** and whose `expiresOn` (if any) is **on or after the
  duty's end local date**. For an overnight duty, the qualification must be valid when the duty
  ends.
- **What blocks for a BLOCKING requirement:**
  - `MISSING`;
  - `UNVERIFIED` (a recorded but unverified check is not proof);
  - `EXPIRED` (on the duty date);
  - a revoked verification.
- `EXPIRING_SOON` (within 30 days of the duty date) is a warning only.

**What the system cannot know, and does not pretend to:**

- whether a check is legally sufficient;
- whether a check from another organization is acceptable;
- age-specific legal rules;
- whether a supervisor must be present.

These remain IOK policy. They are documented, and if needed they are configured as
requirements. Age-related scheduling rules (e.g. a minor volunteer's maximum hours) are **not**
in Phase 3. An open question is recorded.

**Snapshots** [Decision S28]: each publication item and coverage records the requirements
evaluated, their enforcement, the qualification and verification ids, the state and the
acknowledgements. Later changes never rewrite them.

### R3.4 Migration and defaults for `enforcement` (C6) [Decision S34]

> **Superseded in Revision 3:** see [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) R11 (existing rows become `UNCLASSIFIED`, not `BLOCKING`; preflight, classification and explicit activation).

- **The change:** an additive column on the Phase 2 table, `eligibility_requirements.enforcement`
  (`BLOCKING`/`ADVISORY`, NOT NULL).
- **Existing rows:** backfilled to **`BLOCKING`**, which fails safe. They are listed in the
  Batch 3.4 notes for IOK to review. There is no production data today.
- **New rows:** the API requires an explicit choice, with no default, so nobody creates a
  requirement without deciding its force.
- **Who may change it:** only `organization.manage`, the existing requirement editors. Changes
  are audited.

## R4. Ending, cancelling and transferring assignments with future duties [S16, S17, S36, S37, S41, S42]

### R4.1 First, a correction: who is expected while cover is sought [Decision S42]

> **Superseded in Revision 3:** see [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) R12 (only a **published `RELEASED`** requirement releases the holder; `EXPLORING` requests do not).

The original text derived the original holder's expected time as "occurrence minus
**confirmed coverage**". That would make an absent holder **expected again** whenever cover is
released or not yet found. **Revised proposal:**

- **Original holder:** expected for the occurrence interval **minus the union of live
  coverage requirements**. A requirement records that the holder is not available for that
  interval.
- **Each substitute:** expected for their confirmed coverage intervals.
- **Uncovered gap** = requirement minus confirmed coverage. It is shown on the board and given
  to Phase 4 as `UNCOVERED` segments (no Person), so attendance does not wrongly expect the
  holder.

**Alternative:** the holder stays expected until cover is confirmed.

### R4.2 Impact preview

`GET /assignments/:id/schedule-impact?change=END|CANCEL|TRANSFER|START_LATER&date=…` returns
the affected items in five categories, plus an **impact token** (a hash of the affected ids and
their versions). The categories for assignment A (the subject):

| Category                                 | Items                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **H1 Future own duties, uncovered**      | A's occurrences after the cut-off with no live requirement                                           |
| **H2 Future own duties, partly covered** | A's occurrences after the cut-off with requirements covering part of the interval                    |
| **H3 Future own duties, fully covered**  | A's occurrences after the cut-off whose whole interval is under requirements with confirmed coverage |
| **S1 Coverage A provides as substitute** | Confirmed or draft coverage assignments **by A** for duties after the cut-off                        |
| **T Templates**                          | A's templates extending past the cut-off                                                             |

**The cut-off is:**

- **END:** duties with attribution date > the new end date;
- **START_LATER:** duties before the new start;
- **CANCEL:** every live duty (see R4.4);
- **TRANSFER:** duties on or after the transfer date (R4.5).

### R4.3 Resolutions (request field `scheduleResolution`) [Decision S36]

| Category | Options                                                                                                                                                                                                                                                                                            | Recommended default                |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| H1       | `CANCEL` (cancel the duty); `REASSIGN` to a named target assignment in the same program (eligibility and overlap checked per duty)                                                                                                                                                                 | None: the manager must choose      |
| H2       | Covered part: **`ATTRIBUTE_TO_SUBSTITUTE`**. Each confirmed coverage interval becomes a new one-off occurrence **on the substitute's assignment** (origin `SUCCESSION`, `succeeds_occurrence_id` → original, `succeeds_coverage_id` → coverage). Uncovered part: `CANCEL` or `REASSIGN`, as for H1 | `ATTRIBUTE_TO_SUBSTITUTE` + choose |
| H3       | **`ATTRIBUTE_TO_SUBSTITUTE`** (as above, the whole duty), or `CANCEL`                                                                                                                                                                                                                              | `ATTRIBUTE_TO_SUBSTITUTE`          |
| S1       | `RELEASE` (the covered duty's requirement re-opens; its holder stays released, R4.1) or `REASSIGN_COVERAGE` to another assignment of an eligible substitute                                                                                                                                        | None: the manager must choose      |
| T        | Templates are **ended** at the cut-off (always)                                                                                                                                                                                                                                                    | Automatic                          |

**What happens to the originals (history stays intact):**

- The original occurrence gets a **published cancellation revision** with reason
  `ASSIGNMENT_IMPACT` and a link to its successors. It is never deleted.
- Its requirements are marked `SUPERSEDED`, a new status.
- Its coverage assignments are marked `SUPERSEDED`, a new status, linking to the successor
  occurrence. The eligibility snapshot is kept.
- The substitute's successor occurrence is a normal duty **of the substitute's assignment**.
  From then on it is attributable to the substitute, appears in their schedule, and carries
  `ORIGINAL` role segments for Phase 4. History shows that it came from covering A's duty.

### R4.4 Cancelling an assignment (entered in error) [Decision S37]

- **Refused** (`409`) if any of its duties has **started** or has a **published** past
  revision. Use END instead, so worked history is not erased.
- If nothing has started: all its live duties and coverage are resolved as above, at "every
  date", and the assignment is cancelled.

### R4.5 Transferring an assignment to another program [S17 revised]

Duties freeze their program, so a transfer from date D:

- **Duties before D:** unchanged. They stay in the old program. Unit-scope visibility of them
  follows the existing Phase 2 transfer rule: unit scopes lose sight of them, and organization
  scope keeps it.
- **Duties on or after D:**
  - must be resolved with H1–H3 options plus **`MOVE_WITH_ASSIGNMENT`**: cancel each one and
    recreate it on the **same** assignment in the new program (new occurrence, `succeeds_*`
    link);
  - coverage on them is superseded and must be re-requested in the new program, because the
    substitutes belong to the old program (S12);
  - templates are ended at D, and copies are created in the new program as `DRAFT`.
- **Coverage the assignment provides (S1):** `RELEASE` or `REASSIGN_COVERAGE`. Its old-program
  supply duties no longer fit S12.

### R4.6 Engagement end; Person deactivation

- **Engagement end:** ends its assignments (Phase 2 triggers), so the preview aggregates every
  assignment and one resolution set applies to all of them.
- **Person deactivation:** already requires no current engagement. Nothing new.

### R4.7 Transaction boundary and concurrency [Decision S41]

**One transaction** performs the Phase 2 change and the schedule resolution:

1. Take the **access-control lock EXCLUSIVELY**. Today Phase 2 assignment changes take it
   shared; schedule-impacting changes upgrade to exclusive, which is compatibility change C7.
   - This is a rare operation.
   - It waits for all in-flight schedule and workforce mutations (they hold it shared), and
     blocks new ones until commit.
   - So the affected set cannot change underneath it. There is no deadlock risk, because
     nothing else holds row locks it needs.
2. Re-read the actor's grants. The actor needs:
   - the Phase 2 requirement (`assignments.manage` covering the program(s));
   - `schedules.manage` covering every affected duty's program;
   - for `ATTRIBUTE_TO_SUBSTITUTE` and `REASSIGN`, coverage of the target assignments.
3. Lock the involved Persons (ascending id), then the assignment rows, occurrences,
   requirements and coverage (each ascending id).
4. **Recompute the impact set and compare it with the request's impact token.** If they
   differ, return `409 SCHEDULE_IMPACT_CHANGED` with a fresh preview. Nothing is written.
5. Validate the resolutions:
   - eligibility (R3);
   - overlaps for successors and reassignments (I7: an unauthorized overlap on a **successor
     duty** is allowed to be created but blocks its publication, as with any draft);
   - containment.
6. Write:
   - the Phase 2 change;
   - occurrence cancellations, successors, superseded statuses and template ends;
   - an **automatic publication** (`kind = IMPACT_RESOLUTION`, listing every item), so
     employees see the result at once;
   - revisions, audit events (`schedule.impact.resolved` with counts; Phase 2's own events
     unchanged);
   - notifications.
7. The deferred database constraints (R2) are checked at commit.

**Idempotency:** `Idempotency-Key` is required when `scheduleResolution` is present. A replay
returns the first result.

**Without a resolution,** the Phase 2 request returns `409 SCHEDULE_IMPACT` with the preview
(counts only, for readers without schedule coverage). This happens before any write. If no
schedule data is affected, Phase 2 behaves exactly as today and takes the shared lock as
today.

**Races covered by tests:**

- coverage assigned during an assignment end (the token mismatches, or the exclusive lock
  makes it wait);
- the substitute's assignment ends while A's end attributes duties to them (serialized by the
  exclusive lock; the second sees the first's result);
- a publication in progress during an end (it waits).

## R5. Notifications for employees without linked accounts [S21, S38]

### R5.1 Addressing [Decision S38]

- **Address:** a notification is addressed to the **Person** (`recipient_person_id`), not to
  a user.
- **Who reads it:** the account currently linked to that Person, via `/me/notifications`
  (SELF).
- **After unlinking or relinking** (B13-8): the next linked account sees the Person's
  notifications. B13-8 already ensures that a newly linked account's credentials are trusted.
- **Content:** minimal (R5.3), about the Person's own duties.
- **Alternative:** address to the user who was linked at creation. A later account then sees
  nothing from before.

### R5.2 Undeliverable: who cannot receive an in-app notice

A Person is **undeliverable** when:

- they have no linked account; or
- the linked account is not `ACTIVE`; or
- it cannot sign in (for example `RESET_REQUIRED` after B13-8).

**Behaviour:**

- The notification row is **still written**, so it is visible once the Person gains a usable
  account. It is marked `delivery_state = UNDELIVERABLE_AT_CREATION`.
- **Managers are warned**, and do not learn account details unless they hold `users.read`:

  | Where                                      | What the manager sees                                                                                                                                                                                                            |
  | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Publish preview and result                 | "N people affected by this publication cannot see it online. Inform them directly": a list of display names (only Persons the manager already covers). With `users.read`: the reason (no account, or the account cannot sign in) |
  | Coverage assignment (substitute or holder) | The same warning on the dialog and the board card ("No online notice")                                                                                                                                                           |
  | Impact resolution (R4)                     | The same, in the result                                                                                                                                                                                                          |
  | Calendar                                   | A badge on the Person row: "No online access"                                                                                                                                                                                    |

- **Acknowledgement:** publishing to undeliverable people requires the warning code
  `UNDELIVERABLE_RECIPIENTS` to be acknowledged. It is recorded on the publication. **This is
  not a block:** schedules must not depend on accounts.
- **No manual-contact log in Phase 3.** "Informed by phone" tracking is deferred
  [Decision S38]. The acknowledgement is the record.
- **No other channel:** no email or SMS until a provider is approved (B13-7). A Person
  without an account has no other channel, and the UI says so plainly.

### R5.3 Content and privacy (unchanged)

- **Included:** kind, local date, time range, program name and a link.
- **Never included:** reasons, coverage categories, other people's details beyond display
  names (S20), or pay arrangements.
- Supervisors are not notified by default [S21].

## R6. When the only scheduler is also a scheduled employee [S29, S39]

### R6.1 What counts as "own"

An item **involves the actor** when the actor's linked Person is:

- the holder of the occurrence or template;
- the substitute on a coverage;
- the Person of an overlap authorization; or
- the holder of an assignment being ended or transferred (R4).

### R6.2 Rule: prepare yes, decide no [Decision S39]

| Action on an item that involves the actor            | Allowed?                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Create or edit **drafts** of own duties or templates | **Yes.** They are marked `self_prepared`. This lets a working teacher-scheduler draft the whole program including themselves |
| **Publish** an item that involves oneself            | **No.** It needs a **different** person holding `schedules.publish` covering the program                                     |
| Request cover for one's own duty                     | Draft only. Another publisher confirms it with the coverage                                                                  |
| Assign oneself as substitute                         | Draft only. Another publisher confirms it                                                                                    |
| Authorize an overlap of one's own assignments        | **Never**, by anyone involved (unchanged)                                                                                    |
| Resolve a schedule impact for one's own assignment   | **Never.** Another authorized person (R4)                                                                                    |

### R6.3 Publication with mixed items

- A publication that includes items involving the publisher is **refused for those items
  only** when the request names specific occurrences. A range publication returns `422
PUBLICATION_BLOCKED` (`SELF_INVOLVED`).
- The UI's "Publish all except mine" option publishes the rest and leaves own items pending.

### R6.4 Fallback chain when the program has no other publisher

1. **Another program publisher.** Any other holder of `schedules.publish` with PROGRAM scope
   for that program.
2. **Organization publisher.** Any holder of organization-wide `schedules.publish` (by default
   ADMIN and OWNER), provided they are not involved in the item.
3. **The "needs another publisher" queue.**
   - Own items wait in a queue visible to every eligible publisher (steps 1–2): `GET
/schedules/publications/awaiting-other-publisher`.
   - An in-app notification goes to each eligible publisher with a linked account.
   - The queue shows the age of each item. Items for duties starting within 72 hours are
     highlighted.
4. **No eligible publisher exists at all.** For example, the only Owner and Admin is the
   scheduled person.
   - The items stay pending.
   - The system reports a **configuration problem** on the Scheduling home: "Your own schedule
     needs another authorized publisher".
   - IOK must grant `schedules.publish` to a second person. The last-Owner protections ensure an
     Owner exists, but not a second one.

### R6.5 Not proposed (alternatives the owner may choose instead) [Decision S39]

- **(a) Restricted self-publication.** Allowed only for own items, with a mandatory reason
  and **retrospective review**: each self-published item appears in an Owner review list and
  the weekly audit review, and is flagged until reviewed. This is not recommended, because it
  is still self-approval.
- **(b) A time-boxed emergency path.** Self-publication only for a duty starting within 24
  hours, under the same retrospective review.

**Unrestricted self-approval is not offered.**

## R7. Masjid Salah schedules: bulk timetable and exceptions [S23, S40]

### R7.1 Model

> **Superseded in Revision 3:** see [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) R13 (program-level responsibility slots replace the `(assignment, series key, local date)` key; the timetable workflow is retained).

- Each Salah duty is a **one-off occurrence** with a stable **series key**, such as
  `salah:fajr`, `salah:dhuhr` or `salah:jumuah`.
- The key is unique per (assignment, series key, local date) [Decision S40].
- This makes timetable entry an **idempotent upsert**:
  - re-entering a month changes only the dates whose times differ, each as a draft revision;
  - publishing then follows the normal rules.
- Weekly templates remain available for fixed-time duties (for example a weekly halaqa).

### R7.2 Timetable workflow (UI and API)

1. **Choose:** program (Masjid), one or more Imam assignments, the series keys to edit, and a
   local date range (≤ 93 days).
2. **Grid:** rows are dates and columns are series keys. Each cell holds a **time** and the
   **responsible assignment**, so a rota between Imams is a per-cell choice (R1 shared
   responsibility).
3. **Fill tools, all client-side and producing explicit values:**
   - "Same time from date X to Y";
   - "Shift selected cells by ±N minutes";
   - "Copy last period";
   - **paste** of a plain-text table (date, time per prayer) the Masjid already has. It is
     parsed in the browser; the server receives only explicit items. There is no file upload or
     storage [Decision S40].
4. **Preview:** a diff against the current working and published values (added, changed,
   unchanged, removed). DST-day times are shown with their offsets. There are warnings for:
   - duplicate assignments at the same time;
   - overlaps with other duties (I7);
   - times outside 00:00–23:59 (Salah duties never use the overnight flag).
5. **Save:** `PUT /schedules/series/timetable` with at most **1,000 items** per request (93
   days × 6 series = 558, with margin). It is idempotent, in one transaction, and writes draft
   revisions.
6. **Publish:** through the normal publish centre, for the Masjid and the range.

### R7.3 Exceptions specific to the Masjid (all ordinary mechanisms)

| Situation                                              | Handling                                                                                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Jumu'ah instead of Dhuhr on Fridays**                | IOK's choice per Friday in the grid: a `salah:jumuah` cell and an empty or cancelled `salah:dhuhr` cell. A grid rule "Fridays: Jumu'ah replaces Dhuhr" fills it; it is not hardcoded |
| **Ramadan additions** (Taraweeh, Qiyam)                | Additional series keys (`salah:taraweeh`) for the date range                                                                                                                         |
| **Eid prayers**                                        | One-off occurrences with series key `salah:eid` on the day                                                                                                                           |
| **A guest Imam leads a particular Salah**              | Ordinary coverage on that occurrence. The guest needs an assignment in the Masjid program (S12), and eligibility applies (R3)                                                        |
| **A Salah is cancelled for a day** (e.g. venue closed) | Cancel that occurrence (reason category) and publish                                                                                                                                 |
| **Time correction after publication**                  | Edit the cell, which creates a pending change, then publish. The Imam is notified                                                                                                    |
| **DST change days**                                    | Times are local wall times. The converter applies the S5 rule; Salah times are never in the 02:00–03:00 window in practice, so this is shown only if it occurs                       |

### R7.4 Outside Phase 3 unless separately approved

- prayer-time calculation (calculation methods, coordinates, juristic options);
- automatic iqamah offsets;
- importing from external services.

The series-key upsert is the seam a future calculator would write through, with no model
change.

## R8. Reconciliation summary

| Document                      | Changes in this revision                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ARCHITECTURE.md`             | §0.4 conflicts C6–C7 added; §1 duty group and `SUCCESSION` origin; §6.1 holder released by requirements (S42); §7.1 classification references I1–I7; §9 rows point to R4; §13 points to R5; §14 segment roles `ORIGINAL`/`COVERAGE`/`UNCOVERED` and `dutyGroupId`                                                                                                 |
| `DATA-MODEL.md`               | Published-interval columns; deferrable exclusions (Option A) and constraint triggers (Option B); `duty_groups` and `duty_group_templates`; `series_key`; `origin = SUCCESSION` and `succeeds_*`; `SUPERSEDED` statuses; publication `kind`; `eligibility_requirements.enforcement` (C6); notification `recipient_person_id` and `delivery_state`; `self_prepared` |
| `API-CONTRACTS.md`            | Schedule-impact preview and resolution body (token, categories); timetable upsert; duty groups; "awaiting other publisher" queue; undeliverable warnings; new error codes                                                                                                                                                                                         |
| `PERMISSIONS-AND-SCOPES.md`   | Self-involvement rule (R6); resolution authority (R4); the enforcement column is editable with `organization.manage`                                                                                                                                                                                                                                              |
| `OPEN-DECISIONS.md`           | S1, S11, S13, S16, S17, S21, S23, S29 revised; S33–S42 new; compatibility changes C1–C7                                                                                                                                                                                                                                                                           |
| `ROADMAP.md`                  | Duty groups and series keys in 3.1; impact resolution, the exclusive lock (C7) and other-publisher rules in 3.2; enforcement (C6) and safeguarding in 3.4; undeliverable warnings in 3.5; timetable UI in 3.6                                                                                                                                                     |
| `TEST-AND-ACCEPTANCE-PLAN.md` | SA61–SA80 added; SA36, SA44 and SA45 revised                                                                                                                                                                                                                                                                                                                      |

## R9. New and revised owner decisions created by this review

**New:**

- S33 duty groups;
- S34 requirement enforcement (C6);
- S35 safeguarding applies to original holders too;
- S36 the resolution set;
- S37 assignment cancellation with started duties;
- S38 notifications addressed to the Person, plus undeliverable handling;
- S39 self-involvement and the fallback chain;
- S40 Salah series keys, timetable paste and bulk limit;
- S41 exclusive access lock for schedule-impacting workforce changes (C7);
- S42 holder released by a coverage requirement.

**Revised:** S1, S11, S13, S16, S17, S21, S23 and S29. Details and alternatives are in
[`OPEN-DECISIONS.md`](OPEN-DECISIONS.md).
