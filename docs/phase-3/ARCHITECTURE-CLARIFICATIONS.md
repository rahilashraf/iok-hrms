# Phase 3 Architecture Clarifications (Revision 3)

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.**
Revision 3: clarifications requested in the owner's review of Revision 2 (head `472fc6b`).
This document has the highest precedence. Nothing is implemented or prototyped. No database experiment was
run for this revision. Statements about PostgreSQL behaviour cite documented semantics and are
marked where they **must be confirmed by the tests in §R10.6** before relying on them.

| Owner item               | Section | Supersedes                                                                                            |
| ------------------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| 1. S11 concurrency       | R10     | `ARCHITECTURE-REFINEMENTS.md` R2.4 and R2.5 (the Option B description and the "equally strong" claim) |
| 2. S34 migration         | R11     | R3.4 (backfill to `BLOCKING`)                                                                         |
| 3. S42 coverage requests | R12     | R4.1 (holder released by any live requirement)                                                        |
| 4. S23/S40 Salah slots   | R13     | R7.1 and the `(assignment, series key, local date)` key in R7.2                                       |

Decision changes: S11, S34, S40 and S42 are revised, and **one new decision, S43**, is added
(§R14). Earlier text that conflicts with this document is superseded by it.

## R10. Database concurrency for invariants I1–I6 [S11]

### R10.1 What exclusion constraints guarantee (Option A, preferred)

An exclusion constraint is checked through its GiST index at insertion and update time.

- **In-progress conflicts:** if a conflicting row was inserted by a transaction that has not
  finished, the checking backend **waits for that transaction** and re-checks once it
  commits or aborts. This is how PostgreSQL implements unique and exclusion checks against
  in-progress tuples.
- **Independent of isolation level:** the check does not depend on the checking
  transaction's snapshot. It works the same under READ COMMITTED, REPEATABLE READ and
  SERIALIZABLE.
- **Deferrable constraints** move the check to commit, but keep the same index-based,
  wait-on-conflict mechanism.
- **Bulk statements:** inserts, multi-row updates and `COPY` are all checked. A row that
  changes `assignment_id` is checked against its new key.
- **No session switch disables it.** Triggers can be bypassed with
  `session_replication_role = replica`; constraints cannot.

For these reasons **Option A is strongly preferred**. It covers the single-table invariants:
I1, I2, I3 (non-overlap part), I4 (non-overlap part) and I5 (coverage versus coverage).

Even under Option A, the **cross-table** invariants still need triggers (§R10.3):

- I3/I4 containment;
- I5 (coverage versus the substitute's own occurrences);
- I6 (assignment dates and program).

So the trigger analysis below applies in part to Option A as well.

### R10.2 Option B (no extension): the mechanism, precisely

**Each guarded table** (`shift_occurrences`, `coverage_requirements`, `coverage_assignments`)
has a **deferred constraint trigger**:

- `AFTER INSERT OR UPDATE … DEFERRABLE INITIALLY DEFERRED FOR EACH ROW`;
- it runs at commit, once per inserted or updated row, against the row's final values.

**For each row, the trigger:**

1. Computes the row's **serialization keys**: `'asg:' || assignment_id` for occurrences and
   coverage, `'occ:' || occurrence_id` for requirements, and `'req:' || requirement_id` for
   coverage.
   - On UPDATE, the keys of both the **old and the new** values are included, so moving a row
     between keys is checked under both.
2. Takes `pg_advisory_xact_lock(hashtextextended(key, 0))` for each key, in ascending key
   order. Taking a lock the transaction already holds is a no-op.
3. **After the locks are granted,** runs a new statement that searches for conflicting live
   rows: an overlapping interval with the same key, in the working or published columns as
   appropriate.
4. Raises `exclusion_violation` (SQLSTATE 23P01) on a hit, which aborts the commit.

### R10.3 Why Option B can be correct, and the conditions it depends on

**The argument.** Suppose T1 and T2 commit conflicting rows for the same key.

1. Both rows' triggers need the same advisory lock, so one of them, say T1, takes it first.
2. T1 holds the lock until its transaction ends.
3. PostgreSQL makes a committed transaction **visible before it releases its locks**: the
   commit is recorded and the transaction leaves the in-progress list, and only then are
   locks released.
4. When T2 obtains the lock, T1's row is therefore committed and visible to any snapshot
   taken **after** that point.

**So T2 detects the conflict if, and only if, T2's search statement uses a snapshot taken
after it acquired the lock.**

| Condition                                                                                                                                                                             | Holds?                                                                                                                                                                                               | Requirement                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **C-a Snapshot after lock.** In **READ COMMITTED**, each statement in a PL/pgSQL function takes a new snapshot. The search statement runs after the `pg_advisory_xact_lock` statement | Yes, in READ COMMITTED, provided the function is `VOLATILE` (the default) and the lock and the search are separate statements                                                                        | The function must be VOLATILE. Lock and search must be separate statements. **To be confirmed by test R10.6-T1**                                                                                                                                                                                                                                                      |
| **C-b Isolation level.** In **REPEATABLE READ** or **SERIALIZABLE**, every statement uses the **transaction's** snapshot, taken at its first statement, which is _before_ the lock    | **No.** T2 would not see T1's committed row, and the check would pass wrongly. SERIALIZABLE's conflict detection might abort one of them, but relying on that is not proposed                        | The trigger **refuses to run unless `current_setting('transaction_isolation') = 'read committed'`** (it raises an error). The application already uses READ COMMITTED, the PostgreSQL and Prisma default **[Existing]**                                                                                                                                               |
| **C-c Every write fires the trigger**                                                                                                                                                 | Inserts, updates and `COPY` fire it. `session_replication_role = replica` and `ALTER TABLE … DISABLE TRIGGER` **bypass it**                                                                          | The runtime database role (B13-5) cannot set `session_replication_role` (superuser only) and does not own the tables, so it cannot disable triggers. Restores with triggers disabled must restore consistent data, and the invariant audit (C-f) runs after every restore                                                                                             |
| **C-d Deadlocks with multi-row and multi-key transactions**                                                                                                                           | Row-level triggers fire in an order the application does not control. Two transactions touching keys {X, Y} in different orders can deadlock                                                         | PostgreSQL detects the deadlock and aborts one transaction. **That is safe (no violation), but it is an error.** Mitigation: the service takes the same advisory locks for all affected keys **in ascending order before writing** (the trigger's locks are then no-ops). Tests assert that no invariant is violated and that deadlocks are absent from service paths |
| **C-e Containment across tables** (I3/I4 containment, I5 versus own occurrences, I6)                                                                                                  | The occurrence trigger reads the assignment with `SELECT … FOR SHARE` after its key lock. The assignment guard (BEFORE UPDATE, running after the row lock) re-queries occurrences in a new statement | **Both sides must lock a common row** (the `assignments` row) so that one waits for the other. Then the later one's fresh statement sees the earlier one's committed row. The same reasoning applies to occurrences versus requirements versus coverage, through the occurrence row (`FOR SHARE` / `FOR UPDATE`)                                                      |
| **C-f Detection if something slipped through**                                                                                                                                        | —                                                                                                                                                                                                    | An **invariant audit view** (`schedule_invariant_violations`) lists any violation of I1–I6 by a set-based query. It is run by the test suite after every concurrency test, by the backup rehearsal after restore, and (operationally) weekly. **This applies to Option A too**, for the cross-table invariants                                                        |

### R10.4 Is Option B equivalent to exclusion constraints?

**No, and this document does not claim it.**

| Property                              | Option A (exclusion)                      | Option B (triggers and advisory locks)                                                     |
| ------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| Isolation-level independence          | Yes                                       | **No.** READ COMMITTED only (enforced by refusal, C-b)                                     |
| Can be bypassed by disabling triggers | No                                        | **Yes**, by privileged roles (C-c); this is mitigated by roles and audit                   |
| Concurrent conflict outcome           | Waits, then error for the loser           | Waits (on the advisory lock), then error for the loser; **possible deadlock aborts** (C-d) |
| Check timing                          | Per row, or at commit if deferred         | At commit only                                                                             |
| Performance                           | GiST index probe                          | B-tree range query per row at commit; acceptable at the S31 volumes, to be measured        |
| Correctness argument                  | Built in; documented PostgreSQL behaviour | Depends on C-a to C-e holding, **to be demonstrated by tests** before acceptance           |

**Conclusion.**

- Option B can enforce I1–I6 **under the stated conditions**, but it is weaker and more
  fragile.
- It is a fallback only, used **if the production provider cannot install `btree_gist`**.
  Even then, it is acceptable only if the owner accepts the limitations above
  [Decision S11 (revised)].
- The cross-table invariants rely on triggers **in both options**, so the C-a, C-c, C-e and
  C-f requirements and tests apply to Option A as well.

### R10.5 Provider check (before Batch 3.1; documentation only)

1. Ask the provider, or inspect `pg_available_extensions` on a non-production instance, for
   `btree_gist`.
2. Confirm that the migration role can `CREATE EXTENSION btree_gist`. It is a trusted
   extension from PostgreSQL 13, so a database owner with `CREATE` privilege can install it.
3. Record the answer in `DEPLOYMENT.md` and in Batch 3.1's notes.
4. **Option A is the approved approach.** If it is unavailable, **implementation stops**
   pending a separate owner decision. Option B is **not** automatically approved
   (`OPEN-DECISIONS.md` §0.4).

### R10.6 Testing requirements (Batch 3.1, both options unless noted)

| Test                                                            | Method                                                                                                                                                                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1 Concurrent conflicting inserts** (each of I1–I5)           | Two connections. Each inserts a conflicting row; a barrier (`holdTransaction`) makes both reach commit together. **Exactly one commits**; the other fails with 23P01. Repeat 200 times with randomized timing |
| **T2 Insert versus update**                                     | T1 moves an existing row into a slot while T2 inserts into the same slot                                                                                                                                      |
| **T3 Swap within one transaction**                              | Two rows exchange intervals in one transaction: commits (deferred). The same swap split across two transactions: one fails                                                                                    |
| **T4 Multi-row, multi-key, opposite order**                     | T1 updates X then Y; T2 updates Y then X. Assert no violation, and record whether a deadlock occurred. **Service paths must show no deadlock**, because they pre-lock keys in ascending order                 |
| **T5 Key change**                                               | Move an occurrence to another assignment that has an overlapping duty; must fail                                                                                                                              |
| **T6 Cross-table containment races** (I3/I4, I5 versus own, I6) | Coverage insert versus occurrence shortening; occurrence insert versus assignment end-date change; substitute coverage versus the substitute's own new occurrence                                             |
| **T7 Isolation guard** (Option B)                               | A write under REPEATABLE READ or SERIALIZABLE is refused by the trigger                                                                                                                                       |
| **T8 Randomized stress**                                        | N = 8 workers × 2,000 random operations (insert, move, cancel, publish, cover, release) over a small key space; afterwards **`schedule_invariant_violations` is empty**                                       |
| **T9 Restore audit**                                            | The backup rehearsal runs the invariant view after restore                                                                                                                                                    |
| **T10 Mutation checks**                                         | Remove the lock (Option B), or the constraint (Option A), or the snapshot-after-lock ordering: T1 and T8 must then fail                                                                                       |

## R11. Safe transition of existing eligibility requirements [S34, S43]

### R11.1 The problem

- Phase 2 requirements are **display-only** today.
- Making all of them `BLOCKING` at once could stop publication without anyone understanding
  why.
- Making them `ADVISORY` would silently weaken safeguarding.

Neither is acceptable.

### R11.2 Three-state classification

| Value          | Who sets it                                                                        | Scheduling effect (when a duty's holder or substitute does not meet the requirement on the duty's dates)                                                                                                                                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNCLASSIFIED` | **Only the migration**, for rows that existed before it. Never accepted by the API | **Treated as blocking, with a distinct, explained reason**: `REQUIREMENT_UNCLASSIFIED`. The message names the requirement and says "IOK has not yet decided whether this requirement is mandatory for scheduling. An authorized administrator must classify it in Organization → Eligibility requirements". **It is never silently advisory** |
| `BLOCKING`     | Classification (S43 authority)                                                     | Blocks: `SAFEGUARDING_REQUIREMENT_UNMET`. No override in Phase 3 (S35)                                                                                                                                                                                                                                                                        |
| `ADVISORY`     | Classification (S43 authority)                                                     | A warning that needs an acknowledgement with a reason                                                                                                                                                                                                                                                                                         |

- **A met requirement never blocks,** whatever its classification. An unclassified
  requirement therefore affects only people who do **not** meet it, and they get an
  explanation.
- **New requirements** created after the migration must be classified at creation, so the
  number of unclassified requirements can only go down.

### R11.3 Preflight and approval procedure (operator; before enabling Batch 3.4 scheduling enforcement in any environment with real data)

1. **Migrate.** Batch 3.4's migration adds `enforcement` (`UNCLASSIFIED`, `BLOCKING`,
   `ADVISORY`), backfills existing rows with `UNCLASSIFIED` and drops the default. It changes
   nothing else. Scheduling is already deployed but **eligibility enforcement is OFF**
   (R11.4).
2. **Preflight report** (read-only; `GET /organization/eligibility-requirements/classification-report`,
   `organization.read`). One row per requirement:
   - the qualification type name;
   - applicability: position, program, engagement kind, dates;
   - current classification;
   - the number of current and upcoming assignments it applies to;
   - **how many of those holders do not meet it today**, and on the dates of their future
     duties;
   - **the number of future published duties that would be blocked** if it were `BLOCKING`.

   There are no names: counts only, plus a drill-down for readers who already cover those
   Persons.

3. **IOK decides** which requirements are mandatory, if necessary with legal advice. **The
   system makes no recommendation about specific qualifications.**
4. **Classify** each requirement through the API, with a reason (S43 authority). It is
   audited as `organization.eligibility_requirement.classified` (old → new, reason).
5. **Remediate.** For each `BLOCKING` requirement with unmet holders, arrange qualification
   verification or coverage **before** enforcement is turned on. The report shows the
   remaining blocked duties.
6. **Explicit approval to enforce.**
   - `POST /organization/scheduling-eligibility/activate` with `{ reason, confirmation:
"ENFORCE ELIGIBILITY" }`, using the S43 authority.
   - It is **refused while any requirement is `UNCLASSIFIED`**.
   - The response repeats the counts of duties that will be blocked. Activation proceeds only
     if the request echoes those counts (`expectedBlockedDuties`), so the operator approves
     what they saw.
   - It is audited as `organization.scheduling_eligibility.activated`.
7. **After activation:**
   - blocking and advisory rules apply at coverage creation and publication;
   - the enforcement flag cannot be turned off through the API (a deliberate one-way switch);
   - turning it off would need a reviewed migration and an owner decision.

### R11.4 Before activation

- Scheduling works.
- Eligibility is **displayed** on candidate lists, coverage dialogs and the publish preview,
  with each requirement's classification.
- A persistent banner reads: "Eligibility requirements are not yet enforced for scheduling.
  N requirements await classification" (or "classification complete; awaiting activation").
- **Nothing is called advisory. The state is explicitly "not yet enforced", visible to every
  scheduler, and recorded in every publication** (`eligibilityEnforcement: NOT_ACTIVE`).
- **This is the transition period IOK approves, not a silent default.**
- **Production go-live of scheduling (outside this phase's authorization):** the deployment
  checklist requires activation before staff schedules are published from real data.

### R11.5 Migration implications

- **Additive:** a new enum, a new column, a new singleton setting row
  (`scheduling_settings.eligibility_enforcement_active_at`), and audit actions.
- **Phase 2 API:** create and update of requirements requires `enforcement` ∈ {`BLOCKING`,
  `ADVISORY`}; `UNCLASSIFIED` is rejected. The Phase 2 eligibility display gains a
  classification badge. Display semantics are unchanged.
- **Rollback before activation:** drop the column and setting. Rollback after activation is
  forward-fix only.
- **No production data exists today.** The procedure is written for the first environment
  that has real requirements.

### R11.6 Tests

| Test                                                                                                                    | Expectation                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| The migration on a database with Phase 2 requirements                                                                   | Every existing row is `UNCLASSIFIED`; none `ADVISORY`, none `BLOCKING`; nothing else changed (fingerprint) |
| Create or update with `UNCLASSIFIED` or no value                                                                        | `400`                                                                                                      |
| Before activation: an unmet requirement                                                                                 | Not blocking; shown with its classification; the publication records `NOT_ACTIVE`                          |
| After activation: unmet `UNCLASSIFIED` (impossible by the activation rule, so tested via direct SQL)                    | `REQUIREMENT_UNCLASSIFIED` refusal with the explanation                                                    |
| After activation: unmet `BLOCKING`, unmet `ADVISORY`, met any                                                           | Refuse / warn and acknowledge / no effect                                                                  |
| Activation while any requirement is unclassified; with a wrong `expectedBlockedDuties`; by a role without S43 authority | Refused (audited)                                                                                          |
| Classification report counts                                                                                            | Match a hand-built synthetic world; no names leak beyond the reader's coverage                             |
| Classification changes                                                                                                  | Audited with old → new and reason; a downgrade from `BLOCKING` to `ADVISORY` needs S43 authority           |

## R12. Exploratory coverage requests versus confirmed release [S42]

### R12.1 Two distinct facts

| Fact                                                                                           | Represented by                                       | Effect on the holder's expected work                 |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| "We may need cover; let us look" (speculative, e.g. a teacher might attend a training)         | A requirement in state **`EXPLORING`**               | **None.** The holder stays expected                  |
| "The holder will not do this interval" (confirmed unavailability, or a release by the manager) | A requirement in state **`RELEASED`**, **published** | The holder is not expected for the released interval |

### R12.2 Requirement states (`release_state`)

```
              confirm release (reason)            publish
 EXPLORING ───────────────────────────▶ RELEASED* ─────────▶ RELEASED (published)
   │   │                                   │                         │
   │   └─ withdraw ──▶ WITHDRAWN            └─ discard ──▶ EXPLORING │
   └─ cancel duty / impact ──▶ SUPERSEDED / CANCELLED                └─ reinstate holder (reason) ──▶ WITHDRAWN* ──publish──▶ WITHDRAWN
                                                                         (only when no confirmed coverage remains)
```

- **`EXPLORING`:**
  - visible to managers only (draft-like);
  - candidates can be lined up as **`PROPOSED`** coverage assignments (a new coverage
    status), but **none can be confirmed**;
  - never published;
  - never affects employees, notifications or Phase 4.
- **`RELEASED`:**
  - a deliberate action ("Confirm the holder will not work this interval") with a reason
    category (S22);
  - it is a **pending change** until published (staged publication, S7). The holder and
    Phase 4 see the release only after publication;
  - confirming a coverage assignment **requires** the requirement to be `RELEASED`, in the same
    publication or earlier. The UI offers "Release the holder and confirm cover" as one step,
    still published together.
- **`WITHDRAWN`:**
  - from `EXPLORING`: immediate (nothing was published);
  - from published `RELEASED`: "reinstate the holder", allowed only when no confirmed coverage
    remains (release it first). It is published like any change, and the holder is expected
    again.
- **`CANCELLED` / `SUPERSEDED`:** the duty was cancelled, or its impact resolved (R4).
- **Fill status** (`OPEN`, `PARTIALLY_COVERED`, `COVERED`) is derived **only for `RELEASED`**
  requirements, from confirmed coverage.
- **Self-involvement (R6):** a holder may create an `EXPLORING` request for their own duty.
  Release and publication need another person.

### R12.3 How Phase 4 determines expected work and gaps (published state only)

For a published, live occurrence O of holder H:

- **H expected** = O's published interval − ⋃ (published `RELEASED` requirement intervals of
  O).
- **Each substitute S expected** = their published `CONFIRMED` coverage intervals.
- **`UNCOVERED` gaps** = ⋃ (published `RELEASED` intervals) − ⋃ (published `CONFIRMED`
  coverage intervals).

`EXPLORING`, `WITHDRAWN`, `CANCELLED`, `PROPOSED` and unpublished changes **never** enter the
calculation.

`ExpectedWorkSegment` gains `coverSought: boolean`, which is true when an `EXPLORING`
requirement overlaps the segment. It is informational only: Phase 4 must not treat it as
absence.

### R12.4 Data and invariant changes

- **`coverage_requirements` gains:**
  - `release_state` (`EXPLORING`, `RELEASED`, `WITHDRAWN`, `CANCELLED`, `SUPERSEDED`);
  - `revision`, `published_revision`, and published-interval columns (as for occurrences);
  - an append-only revision table.
- **`coverage_assignment_status` gains `PROPOSED`.**
- **I3 (requirements of one occurrence do not overlap)** applies to live requirements in
  `EXPLORING` or `RELEASED`. This avoids two simultaneous conflicting requests.
- **I4 / I5** apply to coverage in `DRAFT` or `CONFIRMED`. `PROPOSED` coverage is excluded,
  so several candidates may be proposed for the same interval while exploring.

### R12.5 Scenario C restated

1. A manager asks "who could cover 08:30–11:00?" (`EXPLORING`). The holder is still expected
   08:30–15:30.
2. Once the absence is confirmed: release 08:30–11:00, confirm S for 08:30–10:00, and
   publish.
3. Phase 4 then expects:
   - the holder 11:00–15:30;
   - S 08:30–10:00;
   - an `UNCOVERED` gap 10:00–11:00.

## R13. Salah responsibility slots [S23, S40]

### R13.1 Why `(assignment, series key, local date)` is not the right key

The key includes the **holder**. Changing the Imam for a date would therefore upsert a
**second** row for the new Imam's assignment, leaving the first in place: two Dhuhr duties.
The identity of "Dhuhr on 12 March at the main hall" must not depend on who leads it.

### R13.2 Responsibility slot (program-level)

| Field                                                     | Meaning                                                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `program_id`                                        | The slot belongs to one program (e.g. Masjid)                                                                                                     |
| `series_key`                                              | e.g. `salah:dhuhr`, `salah:jumuah`, `salah:taraweeh`                                                                                              |
| `congregation_key`                                        | Distinguishes **explicitly distinct** congregations of the same series on the same date (e.g. `1`, `2`, `youth`, `main-hall`). Defaults to `main` |
| `local_date`                                              | The attribution date                                                                                                                              |
| `local_start_time`, `local_end_time`, `work_location_id?` | The responsibility's planned time and place. Occurrences take their interval from the slot unless they are joint sub-intervals (R13.4)            |
| `holder_mode`                                             | `SINGLE` (one responsible Imam) or `JOINT` (several jointly responsible, e.g. Taraweeh shared between two Imams)                                  |
| `status`, `revision`, `published_revision`, `version`     | As for occurrences (staged, published, cancelled)                                                                                                 |

- **Uniqueness:** at most one **live** slot per `(program_id, series_key, congregation_key,
local_date)`. This is the **timetable upsert key**.
- **Occurrences** (each Imam's duty) reference `slot_id`.
- **One live occurrence per assignment per slot:** unique `(slot_id, assignment_id)` where
  live.
- **`SINGLE` slots:** at most one live occurrence per slot (a partial unique index on `slot_id`
  where live and the slot is `SINGLE`, enforced by trigger because the mode is on another
  table).

Slots never confer access and have no attendance of their own. **Each Imam's occurrence
remains the unit of expected work and of Phase 4 presence confirmation.** The slot gives a
stable identity to the responsibility across changes of Imam.

### R13.3 Changing the assigned Imam (no duplicates)

**In the timetable** a cell is a slot, and its value is the responsible assignment or
assignments.

1. **Changing the cell's Imam from A to B:**
   - A's occurrence gets a revision `CANCELLED` (reason `REASSIGNED`);
   - B's new occurrence is created with `slot_id` and `succeeds_occurrence_id` → A's;
   - both are pending until published. The slot is unchanged.
2. **Idempotency:** resubmitting the same timetable finds the same slots and the same live
   holders and writes nothing.
3. **Reassignment versus coverage:**
   - **Reassignment** changes **who is responsible** (a planned rota change).
   - **Coverage** records that the responsible Imam is **unavailable** and someone stands in
     (R12).
   - Both are allowed; the UI asks which applies.

### R13.4 Distinct congregations and joint Imams

| Situation                                                          | Model                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Two Jumu'ah congregations** (e.g. 13:15 and 14:30, or two halls) | **Two slots**, `salah:jumuah` with `congregation_key` `1` and `2`. Each is independent: its own Imam, time, coverage, publication and Phase 4 identity. They are **never merged**, even with the same Imam at different times                  |
| **The same Imam for both congregations at different times**        | Two occurrences on one assignment with non-overlapping intervals (I1 allows them)                                                                                                                                                              |
| **Joint responsibility** (two Imams share one Taraweeh)            | One `JOINT` slot with two occurrences (one per Imam). Each covers the **whole** slot interval, or a declared **sub-interval** (e.g. rak'ahs 1–10 and 11–20 by time), stored on each occurrence. Each Imam is expected for their own occurrence |
| **Lead Imam plus a separately scheduled muezzin**                  | Different positions, so different assignments; two occurrences in one `JOINT` slot, or the muezzin in its own series (`adhan:dhuhr`). This is IOK's choice                                                                                     |
| **A joint co-Imam is unavailable**                                 | A coverage request on that Imam's occurrence only (R12). The other is unaffected                                                                                                                                                               |

**Relation to duty groups (S33):**

- Slots are the program-level responsibility identity for **series** duties (Salah and
  similar).
- Duty groups remain for ordinary co-delivered or team duties.
- The `ROTA` group kind is **withdrawn**: rotas are slots with `SINGLE` mode.

### R13.5 Timetable workflow (retained, with the new key)

The bulk workflow of R7.2 is unchanged, except that the server's upsert key is the slot.

- **Request body:** `PUT /schedules/series/timetable` with `{programId, from, to, cells: [{localDate,
seriesKey, congregationKey?, localStartTime, localEndTime?, workLocationId?, holderMode?,
holders: [{assignmentId, localStartTime?, localEndTime?}]}] ≤ 1,000}`.
- **Server behaviour, in one transaction:**
  - **upserts slots** by key;
  - computes the holder changes (add, reassign, remove);
  - **writes only the differences** as draft revisions;
  - returns the diff.
- **Empty `holders`:** the slot stays, with no responsible person, and is flagged "unstaffed".
  It produces no occurrence, so no expected work.
- **Cancelled cell:** the slot is cancelled, and so are its occurrences.
- **Guarantees:**
  - the same payload means no writes (idempotent);
  - changing an Imam never duplicates a slot;
  - two congregations are two slots by key;
  - a joint slot is one slot with several occurrences.

### R13.6 Invariants added

| ID     | Invariant                                                                                                                                                                                                   | Mechanism                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **I8** | One live slot per (program, series, congregation, date)                                                                                                                                                     | Partial unique index (no extension needed)                                |
| **I9** | Within a slot, at most one live occurrence per assignment, and at most one in total for `SINGLE` slots. Each occurrence's program and date equal the slot's; any sub-interval lies within the slot interval | Partial unique index plus a deferred constraint trigger (R10 rules apply) |

## R14. Decision changes in Revision 3

| ID                | Change                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **S11** (revised) | **Option A (`btree_gist`) preferred.** Option B only if the provider lacks it **and** the owner separately approves it after reviewing the R10.4 limitations; implementation stops until then (`OPEN-DECISIONS.md` §0.4) (READ COMMITTED only, trigger-bypass risk for privileged roles, possible deadlock aborts, demonstrated by tests R10.6). Invariant audit view in both options                                                      |
| **S34** (revised) | **Three-state `enforcement` with `UNCLASSIFIED` for existing rows**, treated as blocking with an explained reason. The preflight report, classification and explicit activation (refused while anything is unclassified, counts echoed) are as in R11. The original "backfill `BLOCKING`" is withdrawn                                                                                                                                     |
| **S40** (revised) | **Program-level responsibility slots** keyed by (program, series, congregation, date), with `SINGLE` or `JOINT` holders. Reassignment cancels and succeeds without duplication. The timetable upsert is keyed by slot. The `ROTA` group kind is withdrawn                                                                                                                                                                                  |
| **S42** (revised) | **`EXPLORING` requests do not affect expected work.** Only **published `RELEASED`** requirements release the holder. `PROPOSED` coverage is allowed while exploring. Gaps = released − confirmed coverage                                                                                                                                                                                                                                  |
| **S43** (new)     | **Who may classify requirements and activate enforcement?** Recommended: classifying `UNCLASSIFIED` → `BLOCKING` or `ADVISORY` with `organization.manage`. Any **downgrade** from `BLOCKING`, and **activation**, by **Owner only** (a new non-delegable permission `organization.manage_safeguarding`, held only by OWNER, like `organization.manage_identity`). Alternatives: `organization.manage` for everything; Owner for everything |
