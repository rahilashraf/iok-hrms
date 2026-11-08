# Phase 3 Architecture — Scheduling & Supply Coverage (Proposal)

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.** Nothing is implemented. Revision 2 is in [`ARCHITECTURE-REFINEMENTS.md`](ARCHITECTURE-REFINEMENTS.md) (R1–R9) and Revision 3 in [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) (R10–R14). Where they differ, the later revision governs. Labels are explained in
[`README.md`](README.md).

## 0. Summary

### 0.1 Architecture in one page

- **Schedules are expectations, not evidence** **[Confirmed]** (`HRMS-SPEC.md` §1.2).
  - Phase 3 records who is expected to do which duty, when and where, and who covers it.
  - It never records presence, hours worked or pay.
- **Every duty belongs to exactly one Phase 2 assignment** [Decision S1].
  - A `ShiftOccurrence` is one dated duty of one assignment: a School teaching day, a Hifdh
    session, a particular Salah.
  - It carries the assignment's Person, program and position, so access and history follow
    the Phase 2 rules unchanged.
- **Recurring duties come from templates** [Decision S2, S3].
  - A `ScheduleTemplate` is a weekly pattern: weekdays, local start and end time, and effective
    dates, for one assignment.
  - Its occurrences are **materialized** as rows with stable ids, up to a bounded horizon, so
    every duty has an identity Phase 4 can confirm against.
  - One-off occurrences exist without a template (Scenario F).
- **Time is stored as instants and planned as local wall time** [Decision S5, S6].
  - Templates hold America/Toronto wall times; occurrences hold `timestamptz` start and end
    plus the local attribution date.
  - Daylight-saving gaps and overlaps are resolved by a fixed, tested rule and flagged.
- **Publication is explicit and versioned** [Decision S7, S8].
  - Managers edit drafts; employees see only the last **published revision**.
  - Every change to a published duty creates a new revision; nothing is overwritten.
  - Cancelled duties are kept.
- **Coverage never rewrites the original duty** [Confirmed: Scenarios B, C].
  - A `CoverageRequirement` marks an interval of an occurrence as needing cover.
  - A `CoverageAssignment` names the substitute assignment for an exact sub-interval.
  - The original occurrence, its holder and its history stay intact. Who is expected for each
    minute is derived.
- **Overlaps are governed, not forbidden** [Confirmed: `DECISIONS.md`].
  - One Person's overlapping duties on **different** assignments need an
    `OverlapAuthorization` (standing, temporary or one-time) before they can be published
    [Decision S9].
  - Overlapping duties on the **same** assignment are impossible [Decision S11].
- **Access reuses Phase 2 coverage** **[Existing]**.
  - `schedules.read` and `schedules.manage` are evaluated with the same PROGRAM,
    ASSIGNED_PEOPLE, SELF and ORGANIZATION predicates as assignments
    (`apps/api/src/workforce/scope-coverage.ts`).
  - Age protection applies to schedules too.
- **Workforce changes cannot strand published duties** [Decision S16–S18].
  - Ending, cancelling or transferring an assignment that has future published duties is
    refused until the duties are resolved. The resolution happens in the same transaction and
    is audited.
- **Notifications are in-app records only** [Decision S21].
  - They are written in the same transaction as the change that causes them.
  - There is no worker, and no email until an approved provider exists.
- **Phase 4 reads a stable contract.** `ExpectedWorkSegment` gives, per Person and time
  window, each expected interval with its assignment, occurrence id and revision, and role
  (original or coverage). Phase 4 builds attendance on it without changing Phase 3 tables.

### 0.2 Phase 2 structures scheduling uses (no redesign)

| Phase 2 structure                                                                                                                                                      | Scheduling use                                                                                                             | Change needed                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `assignments` (id, person_id, engagement_id, program_id, position_id, work_location_id, kind `REGULAR`/`SUPPLY_POOL`, start/end dates, status) **[Existing]**          | The owner of every template and occurrence; the substitute's assignment on coverage; the subject of overlap authorizations | None to the table. **New guard hooks** on end, cancel and program transfer (§9) [Decision S16, S17] |
| Composite key `assignments(id, person_id)` **[Existing]**                                                                                                              | Composite foreign keys so an occurrence's denormalized `person_id` always matches its assignment                           | None                                                                                                |
| `engagements.kind` (`EMPLOYMENT`, `TEMPORARY_PAID`, `VOLUNTEER`) **[Existing]**                                                                                        | Substitute eligibility (a volunteer does not cover a paid duty) [Decision S14]                                             | None                                                                                                |
| `programs`, `positions`, `work_locations` **[Existing]**                                                                                                               | Denormalized onto occurrences for filtering and history; program deactivation guard                                        | Extend the program deactivation guard to future duties [Decision S27]                               |
| `supervision_relationships`, `program_oversight` **[Existing]**                                                                                                        | Who sees schedules through ASSIGNED_PEOPLE grants; who is notified. Never permissions                                      | None                                                                                                |
| Scope coverage: `coverageFor`, `personCoveredSql`, `assignmentCoveredSql`, resolvers and the parity test **[Existing]**                                                | The only source of schedule visibility and management reach                                                                | Reused as is; a schedule parity test is added                                                       |
| Age protection (`person_age_protected`, `workforce.read_minors`) **[Existing]**                                                                                        | Duties of age-protected Persons are hidden unless `read_minors` covers them                                                | None                                                                                                |
| Derived current eligibility (qualifications, verifications, `eligibility_requirements`) **[Existing]**                                                                 | Substitute and one-off duty eligibility checks                                                                             | Snapshots of the decision are stored on coverage (P44 said "Phase 3 or 5") [Decision S28]           |
| Local dates: `localDate`, `effectivePhase`, injected `Clock`, organization time zone `America/Toronto` (P47) **[Existing]**                                            | Attribution date of every occurrence; "today"; DST tests                                                                   | A wall-time-to-instant converter is added (pure function, unit-tested)                              |
| Access-control advisory lock (shared for workforce mutations), Person row lock, lock order **[Existing]**                                                              | Every schedule mutation takes the shared lock, then the Person row(s), so overlap checks for one Person serialize          | Lock order extended (§10)                                                                           |
| `idempotency_keys`, `Idempotency-Key` header **[Existing]**                                                                                                            | Create, publish and coverage endpoints                                                                                     | None                                                                                                |
| Audit log (append-only, redacted), revisions pattern (`workforce_revisions`) **[Existing]**                                                                            | Audit events for every change; scheduling uses its own append-only revision tables (higher volume)                         | New actions catalogued                                                                              |
| Permission catalogue: reserved `schedules.read` (any scope) and `schedules.manage` (organization and unit scopes); ADMIN and EMPLOYEE already list them **[Existing]** | Activated in Batch 3.1                                                                                                     | Activation, plus up to three new keys [Decision S10, S15, S27]                                      |
| Web shell, design system, `useApiQuery`, forwarder, axe and reflow conventions **[Existing]**                                                                          | Scheduling pages                                                                                                           | Navigation entry "Scheduling" enabled                                                               |

### 0.3 Production restrictions preserved [Confirmed]

All Phase 2 restrictions stay in force:

- no deployment and no production migration;
- no Google Workspace configuration;
- no production document storage (P28, P30);
- no production linked-account recovery (B13-7);
- no duplicate-record merging (P14);
- no attendance, kiosk, compensation or payroll functionality.

### 0.4 Conflicts with approved Phase 2 decisions

| #   | Approved decision                                                                                             | Conflict                                                                                                                                                                                       | Proposal                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | **P19 withdrawn** (no `btree_gist` extension; Phase 2 enforced no hard overlap exclusion)                     | A database guarantee that one assignment never has two overlapping live duties, and that coverage intervals never collide, is best expressed as `EXCLUDE USING gist`, which needs `btree_gist` | [Decision S11]: enable `btree_gist` for scheduling only. Alternative: trigger-based checks under the Person row lock, with no extension                                                                                                                                                          |
| C2  | **Batch 2.4 behaviour:** an assignment can be ended, cancelled or transferred with only Phase 2 checks        | Doing so with future published duties would leave duties pointing at an assignment that no longer covers their date                                                                            | [Decision S16, S17]: the Phase 2 endpoints gain a schedule-impact check (`409 SCHEDULE_IMPACT`) and an optional resolution in the same transaction. This adds a hook, not a redesign                                                                                                             |
| C3  | **Program deactivation** (refused while current or upcoming assignments or PROGRAM grants reference it)       | Programs could otherwise be deactivated with future published duties                                                                                                                           | [Decision S27]: also refuse while future non-cancelled duties exist. This is a strictly tighter rule                                                                                                                                                                                             |
| C4  | **`HRMS-SPEC.md` §3 conceptual `ShiftAssignment`** (many assignments per occurrence)                          | Many-to-many allocation per occurrence duplicates what coverage already expresses and complicates scope filtering                                                                              | **SD1** [Decision S1]: one assignment per occurrence; coverage expresses the additional people. The alternative keeps `ShiftAssignment`                                                                                                                                                          |
| C5  | **`HRMS-SPEC.md` §3 `ScheduleTemplate.timezone`**                                                             | P47 fixes one organization time zone for every site                                                                                                                                            | **SD2**: no per-template time zone column; the organization time zone is used (consistent with P47)                                                                                                                                                                                              |
| N1  | **P22** (ended assignments give no unit-scope access)                                                         | None. Phase 3 keeps it: duties of ended assignments are visible only organization-wide                                                                                                         | Restated as [Decision S19] for past duties of current assignments                                                                                                                                                                                                                                |
| C6  | **Phase 2 eligibility is display-only** (`eligibility_requirements` has no enforcement attribute; Batch 2.10) | Safeguarding needs IOK to state which requirements block scheduling                                                                                                                            | Additive column `eligibility_requirements.enforcement` (`BLOCKING`/`ADVISORY`), existing rows become `UNCLASSIFIED` (treated as blocking with an explained reason) until IOK classifies them and explicitly activates enforcement; explicit choice for new rows (Revision 3, R11) [Decision S34] |
| C7  | **Phase 2 assignment mutations take the access-control lock in shared mode** (ARCHITECTURE §8.6)              | Resolving schedule impact needs a stable set of duties and coverage across several Persons                                                                                                     | Only when a change has schedule impact, the lock is taken **exclusively** (refinement R4.7) [Decision S41]; otherwise unchanged                                                                                                                                                                  |

There is no conflict with B13-1 to B13-8. Linked accounts are used only to show a Person their
own schedule and notifications.

## 1. Domain model

### 1.1 Entities

| Entity                              | Purpose                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ScheduleTemplate`                  | A recurring pattern for **one assignment**: weekdays, every N weeks, local start and end time, optional local end-day offset (overnight), effective start and end dates, label, optional work location. Versioned; revisions append-only                                                    |
| `ShiftOccurrence`                   | One dated duty of one assignment. Stable id. Origin `TEMPLATE`, `ONE_OFF` or `SUCCESSION` (a successor created when a covered duty is attributed to its substitute, R4.3); optional `seriesKey` (R7) and `dutyGroupId` (R1). Working fields plus the pointer to its last published revision |
| `DutyGroup` (+ `DutyGroupTemplate`) | **Revision 2, optional [Decision S33]:** groups several **people's** occurrences that belong together in one program and date (co-teaching, teams, rotas), with an optional staffing minimum. Display and staffing indicators only; never access, attendance or pay (R1)                    |
| `ShiftOccurrenceRevision`           | Append-only, full snapshot of an occurrence at each change. The published state is the revision a publication pointed at. Phase 4 references `(occurrence_id, revision)`                                                                                                                    |
| `SchedulePublication`               | One act of publishing: who, when, which program, which date range, which occurrence revisions. Immutable                                                                                                                                                                                    |
| `CoverageRequirement`               | "This interval of this occurrence needs cover", with a reason category and status. Never edits the occurrence                                                                                                                                                                               |
| `CoverageAssignment`                | "This substitute assignment covers this exact sub-interval", with a pay-arrangement category, an eligibility snapshot and status. Published like occurrences                                                                                                                                |
| `OverlapAuthorization`              | Approval that two assignments of one Person may overlap: `STANDING` (open-ended), `TEMPORARY` (date range) or `ONE_TIME` (specific occurrences). States physical compatibility explicitly                                                                                                   |
| `ScheduleException`                 | A reason-coded record of a deviation from a template on one date (cancelled, time changed, location changed, added). Links the occurrence revision that implements it                                                                                                                       |
| `Notification`                      | An in-app notice to one user about one schedule event. Contains no protected data                                                                                                                                                                                                           |
| `ExpectedWorkSegment`               | **Derived, not stored:** for a Person and window, each expected interval, with assignment, occurrence, revision and role. The Phase 4 contract                                                                                                                                              |

### 1.2 Relationships

```
Person 1─* Engagement 1─* Assignment ─┬─* ScheduleTemplate 1─* ShiftOccurrence (origin TEMPLATE)
                                      ├─* ShiftOccurrence (origin ONE_OFF)
                                      ├─* CoverageAssignment (as substitute)
                                      └─* OverlapAuthorization (as assignment A or B)

ShiftOccurrence 1─* ShiftOccurrenceRevision
ShiftOccurrence 1─* CoverageRequirement 1─* CoverageAssignment
ShiftOccurrence 0..1─* ScheduleException
SchedulePublication *─* ShiftOccurrenceRevision (publication items)
SchedulePublication *─* CoverageAssignment revisions (publication items)
```

### 1.3 Invariants

1. An occurrence's Person, program and position are those of its assignment **at creation**.
   They are denormalized and frozen in each revision for history [Decision S17].
2. An occurrence's **attribution date** (its start's local date in America/Toronto) lies
   within its assignment's effective dates while the occurrence is live [Confirmed: Phase 2
   §5.4 local-date attribution].
3. A coverage interval lies inside its occurrence's interval. Active coverage intervals of one
   requirement never overlap. The substitute is never the original Person.
4. The substitute assignment is current on the occurrence's attribution date.
5. Two live occurrences of the **same** assignment never overlap [Decision S11].
6. Two live duties of the **same Person** on **different** assignments may overlap only under
   an active `OverlapAuthorization` for that assignment pair and date, before publication
   [Decision S9]. Coverage duties count as the substitute's duties.
7. Published revisions, publications, coverage snapshots and overlap authorizations are never
   updated or deleted. Corrections create new rows.
8. Nothing in scheduling creates or changes a Person, engagement, assignment, grant or
   supervision relationship, except the explicitly requested resolutions in §9.

## 2. Recurrence [Decision S2, S3]

### 2.1 Representation

A **structured weekly rule**, not free-form RFC 5545:

| Field            | Meaning                                                           |
| ---------------- | ----------------------------------------------------------------- |
| `weekdays`       | Set of ISO weekdays (1 = Monday … 7 = Sunday); at least one       |
| `intervalWeeks`  | 1–4 (every week, every second week…)                              |
| `anchorDate`     | The local date the interval counts from (for every-N-weeks rules) |
| `startDate`      | First local date the pattern applies (≥ the assignment's start)   |
| `endDate?`       | Last local date (inclusive; ≤ the assignment's end, if any)       |
| `localStartTime` | Wall time `HH:MM` in America/Toronto                              |
| `localEndTime`   | Wall time `HH:MM`                                                 |
| `endDayOffset`   | 0 (same day) or 1 (overnight: ends the next local day)            |

**Why not RFC 5545:**

- IOK's real patterns are weekly: the school week, Weekend School Saturdays, Hifdh sessions.
- RRULE parsing, `BYSETPOS`, monthly and yearly rules add a large surface for a small number of
  edge cases.
- One-off occurrences and exceptions cover everything else (holidays, special events).
- The structured form is easy to validate, display and test exhaustively.

If IOK needs monthly patterns later, a `monthlyRule` variant can be added without changing
occurrences.

### 2.2 Materialization

- **Materialized occurrences** give every duty a stable id before it happens. Phase 4
  presence confirmation (Scenario D) needs this **[Confirmed]**.
- **Horizon:** publishing or activating a template materializes its occurrences from the later
  of its start date and today, up to the earlier of its end date and today + 26 weeks
  [Decision S3].
- **Extension without a worker [Confirmed: no worker unless justified]:**
  - A manager action, "Extend schedule to …", materializes further dates. It is idempotent per
    template and date.
  - The calendar and coverage board show "Materialized until …" and a warning when a template's
    horizon is within 4 weeks of today.
  - No read path writes data.
- **Idempotency:** `UNIQUE (template_id, occurrence_date)` makes repeated materialization
  harmless.
- **Template changes** (time, weekdays, dates, location):
  - apply to **future, unstarted, not-detached** occurrences only, as new draft revisions
    (published after the next publish);
  - occurrences no longer produced by the rule are cancelled as draft revisions, with reason
    `TEMPLATE_CHANGED`;
  - occurrences with active coverage, or changed individually (detached), are **not changed
    automatically**: they are listed as conflicts for the manager to resolve;
  - past and started occurrences are never changed.
- **Ending a template** cancels its future occurrences as draft revisions.

### 2.3 Exceptions

An exception changes one date of a template:

- cancel that date ("Eid holiday");
- move it (time or location change);
- add an extra date (a one-off occurrence, linked to the template for context).

The occurrence becomes **detached** (`detached = true`), so later template changes leave it
alone. Each exception writes a `ScheduleException` row with a reason category and note, plus
the occurrence revision.

### 2.4 Masjid Salah duties (Scenario D) [Decision S23]

- Salah times move with the sun, so a single weekly time does not fit all year.
- **Proposal:**
  - Each Salah is its own template, with a label such as "Fajr" or "Dhuhr".
  - Its time is maintained per period: the template's time is changed from a date, which ends
    the old template and starts a new one.
  - Alternatively, use "bulk one-off" creation from a list of dates and times entered by the
    Masjid manager.
- **No astronomical prayer-time calculation in Phase 3.**
- Each occurrence is independently identifiable (id + label + local date). Phase 4 can confirm
  each Salah separately.

## 3. Time zones and daylight saving [Decision S5, S6]

### 3.1 Storage

| Value                   | Type                      | Note                                                                |
| ----------------------- | ------------------------- | ------------------------------------------------------------------- |
| Template wall times     | `time` (local)            | America/Toronto (P47; no per-site zone)                             |
| Occurrence start, end   | `timestamptz`             | The instants; the source of truth for overlap, duration and Phase 4 |
| Occurrence `local_date` | `date`                    | Attribution date = local date of the start [Decision S6]            |
| Occurrence local times  | `time` + `end_day_offset` | What the manager entered, kept for display and re-materialization   |
| Effective dates         | `date`                    | As in Phase 2 **[Existing]**                                        |

The API accepts **local date + wall time** for scheduling input and returns both instants
(ISO 8601 with offset) and local fields. Clients never send UTC offsets as authority. The
server computes instants from the organization time zone, so a client cannot shift a duty by
lying about its offset.

### 3.2 Conversion rule (pure function, exhaustively tested)

| Case                                                              | Rule                                                                                                                    | Flag                     |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Normal wall time                                                  | The unique instant                                                                                                      | —                        |
| **Nonexistent** (spring forward: 02:00–02:59 on the March change) | Move forward by the gap (02:30 → 03:30 EDT)                                                                             | `DST_SHIFTED`            |
| **Ambiguous** (fall back: 01:00–01:59 on the November change)     | The **first** occurrence (EDT, before the change)                                                                       | `DST_AMBIGUOUS_RESOLVED` |
| Overnight (`endDayOffset = 1`)                                    | End on the next local date, converted with the same rules                                                               | —                        |
| Duration                                                          | Always end instant − start instant. A 22:00–06:00 overnight duty is 7 h on the spring night and 9 h on the autumn night | `DST_DURATION_CHANGED`   |

- Flags are stored on the occurrence revision and shown on the calendar.
- Managers can correct a flagged duty as an exception.

### 3.3 Attribution [Decision S6]

- An occurrence is attributed to its **start's local date**. This confirms the Phase 2 rule
  (ARCHITECTURE §5.4).
- An overnight duty on Friday 22:00 → Saturday 06:00 belongs to Friday. The assignment must
  be current on Friday.
- **Multi-day schedules** [Decision S4]:
  - modelled as a series of occurrences (one per day or shift);
  - a single occurrence is limited to 24 hours.

## 4. Lifecycles

### 4.1 Template

```
DRAFT ──activate──▶ ACTIVE ──end (date)──▶ ENDED
  │                   │
  └──cancel──▶ CANCELLED ◀──cancel (no published occurrence yet)
```

- `DRAFT`: editable; materializes **draft** occurrences for preview only.
- `ACTIVE`: occurrences are published through publications. Changes create revisions (§2.2).
- `ENDED`: has an end date. Future occurrences were cancelled as draft revisions and then
  published.
- `CANCELLED`: entered in error. Only possible before any occurrence was published.
  Otherwise, end it.

### 4.2 Occurrence

```
                 publish                    edit (draft revision)          publish
  DRAFT ─────────────────▶ PUBLISHED ──────────────────────────▶ PUBLISHED* ──────▶ PUBLISHED (rev n+1)
    │                          │                                    │
    │ cancel                   │ cancel (draft)                     │ discard draft
    ▼                          ▼                                    ▼
  CANCELLED (never published)  CANCELLATION PENDING ──publish──▶ CANCELLED (published)
```

- The stored status is `DRAFT`, `PUBLISHED` or `CANCELLED`. `pending_change` marks a
  published occurrence whose working copy differs from its last published revision. This is
  the spec's "changed" state, derived from `published_revision < revision`.
- **Employees, notifications and Phase 4 see only published revisions.**
- **Draft changes to a published occurrence can be discarded,** which restores the working copy
  from the published revision.
- **Started occurrences** (start ≤ now) [Decision S24]:
  - cannot be moved or shortened through ordinary editing;
  - can only be cancelled, or given a recorded exception, by an organization-scope manager,
    with a reason;
  - Phase 4 will additionally lock occurrences that have attendance evidence.

### 4.3 Coverage requirement

```
OPEN ──partially covered──▶ PARTIALLY_COVERED ──fully covered──▶ COVERED
  │                                │                                 │
  └────────────── cancel (reason) ─┴─────────────────────────────────┴──▶ CANCELLED
COVERED ──a coverage assignment is released──▶ PARTIALLY_COVERED / OPEN
```

The status is **derived and stored** in the same transaction as the coverage assignments
that change it, from the union of active coverage intervals against the requirement interval.

### 4.4 Coverage assignment

```
DRAFT ──publish──▶ CONFIRMED ──release (reason)──▶ RELEASED
  │                    │
  └──cancel──▶ CANCELLED   (CONFIRMED stays; a correction creates a new assignment)
```

- `DRAFT` coverage is visible to managers only.
- Publishing makes it visible to the substitute, the original holder (as "covered by …",
  [Decision S20]) and Phase 4.
- `RELEASED` keeps the history ("substitute withdrew at 07:10"). The requirement re-opens for
  that interval.

### 4.5 Overlap authorization

```
ACTIVE ──revoke (reason)──▶ REVOKED
ACTIVE ──valid_to passes──▶ (derived) EXPIRED
```

Revoking it does not unpublish duties. Affected future published overlaps are listed as
"unauthorized overlap" conflicts that block their next publication, and the managers are
notified [Decision S9].

## 5. Publication and revisions [Decision S7, S8]

### 5.1 Model

- **Working copy:** `shift_occurrences` holds the current working fields and `revision`.
- **Revisions:** every change writes a `shift_occurrence_revisions` row with a full snapshot:
  - assignment, person, program, position, location;
  - instants, local fields, label;
  - status, DST flags, change reason, actor and time.
- **Publication:** `POST /schedules/publications` with a program and a local date range,
  optionally narrowed to selected occurrences. In one transaction, it:
  1. takes the access-control lock (shared), then locks the affected Persons (ascending id),
     then the occurrences (ascending id);
  2. re-checks the actor's grants (`schedules.publish` covering the program);
  3. validates every occurrence with a pending change in the range:
     - the assignment is still current on its date;
     - there are no unauthorized overlaps;
     - coverage is consistent;
     - the template horizon is valid;
  4. **refuses the whole publication on any blocking problem** (`422 PUBLICATION_BLOCKED`,
     with a per-occurrence list). Warnings, such as expiring qualifications, require explicit
     acknowledgement in the request;
  5. sets `published_revision = revision` for each, writes `schedule_publication_items`, audit
     events and notifications.
- **Idempotent:** publishing the same range with the same `Idempotency-Key` returns the first
  result. Publishing when nothing is pending is a no-op publication with zero items, which is
  still recorded.

### 5.2 What each audience sees

| Audience                                                         | Sees                                                                                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Managers with `schedules.manage` covering the program            | Working copies, drafts, pending changes and a diff against the published revision                                                            |
| Readers with `schedules.read` (not `manage`), employees, Phase 4 | The **last published revision** only                                                                                                         |
| History viewers                                                  | Every revision of an occurrence in their scope. Who changed what, when and why; reasons redacted per Phase 2 `redactFreeText` **[Existing]** |

### 5.3 Historical integrity

- A published revision is immutable. Phase 4 and later phases reference `(occurrence_id,
revision)`, so "what was scheduled when the duty happened" can always be answered.
- Cancelling keeps the occurrence. Its published revision becomes `CANCELLED`.
- Templates keep their revisions. Ending a template never deletes its occurrences.

## 6. Coverage [Confirmed: Scenarios B, C, F]

### 6.1 Full and partial coverage

1. **The need:** a manager marks an occurrence, or an interval of it, as needing cover:
   `CoverageRequirement(occurrence, interval, reasonCategory, note)`.
   - Reason categories: `UNAVAILABLE`, `ILLNESS`, `LEAVE`, `TRAINING`, `OTHER`.
   - No medical details are stored. The note is redacted and limited [Confirmed: data
     minimization].
2. **The cover:** the manager assigns one or more substitutes:
   `CoverageAssignment(requirement, substituteAssignment, interval ⊆ requirement interval,
payArrangement)`.
3. **What is derived:**
   - **Original holder:** expected for the occurrence interval minus the union of
     **published `RELEASED` requirements** (Revision 3, R12 [Decision S42]). An `EXPLORING`
     (speculative) request never removes the holder. A confirmed release does, and the holder
     is never expected again just because cover was released or not yet found.
   - **Each substitute:** expected for their confirmed coverage interval.
   - **Uncovered remainder** (requirement minus confirmed coverage): shown on the coverage
     board and given to Phase 4 as `UNCOVERED` segments with no Person.
4. **Scenario B (full):** one coverage assignment for the whole interval. The original
   occurrence stays `PUBLISHED`. The original holder's expected segments for it become empty.
   History shows both.
5. **Scenario C (partial):** for example, coverage 08:30–11:00 of an 08:30–15:30 duty. The
   original holder is still expected 11:00–15:30. The exact covered interval is stored.
6. **Several substitutes** may split one requirement into non-overlapping intervals.

### 6.2 Substitutes from another program [Decision S12]

- **Recommended:**
  - Coverage always attaches to a substitute **assignment in the occurrence's program**.
  - A teacher whose regular assignment is in Weekend School covers an Islamic School duty
    under a `SUPPLY_POOL` (or `REGULAR`) assignment at Islamic School. That assignment is held
    by the **same Person**; no duplicate Person is created **[Confirmed]**.
- **Why:**
  - access follows each assignment's own program (Phase 2 §8.3);
  - Phase 4 policy resolution and Phase 6 compensation are per assignment;
  - a program manager's schedule never names an assignment outside their program.
- **Creating the supply-pool assignment** follows the Phase 2 assignment rules unchanged.
- **Alternative:** allow the substitute's assignment in **any** program. This is simpler for
  ad hoc cover. But the cover would be attributed to the wrong program for policy and pay,
  and it widens cross-program visibility.

### 6.3 Unscheduled coverage (Scenario F)

A manager creates a **one-off occurrence** directly on the substitute's assignment:

- `origin = ONE_OFF`, with a reason such as "Covering an unscheduled class".
- Optionally linked to a requirement elsewhere.
- Audited as `schedule.occurrence.created` with `origin: ONE_OFF`.

It follows the same publication, overlap and eligibility rules. No template is needed.

### 6.4 Eligibility [Decision S13, S14, S28]

Checked inside the transaction for every coverage assignment and one-off occurrence.

**Revision 2:** qualification checks are split into **blocking safeguarding requirements**,
**advisory requirements** and **position suitability**. Blocking requirements also apply to
original holders at publication. The tiers, the exact evaluation against the existing Phase 2
derived eligibility, and the new `enforcement` attribute are in refinement **R3** [Decision S13,
S34, S35], which governs the qualification bullets below.

**Blocking (`422 NOT_ELIGIBLE`):**

- the substitute assignment is not current on the attribution date, or is `CANCELLED`;
- the substitute assignment's program differs from the occurrence's [Decision S12];
- the substitute is the original holder;
- a `VOLUNTEER` engagement is covering a duty of a paid assignment [Decision S14];
- a **required qualification** (`eligibility_requirements` for the position, program or
  engagement kind) is missing, unverified or expired on the date [Decision S13];
- there is an unauthorized overlap with the substitute's other published or draft duties.
  Drafts are allowed but flagged; publication is blocked.

**Warnings** (the request must acknowledge them):

- a different position from the original duty's position [Decision S13];
- a qualification expiring within 30 days of the duty;
- the substitute's assignment kind is `REGULAR` in that program with no `SUPPLY_POOL`
  (allowed).

**Snapshot:** the evaluated eligibility (rules, qualification ids and verification ids,
result, warnings acknowledged) is stored on the coverage assignment at confirmation
[Decision S28]. It is never recomputed, so history explains why a cover was allowed.

### 6.5 Pay arrangement [Decision S15]

- **Recorded as a category only:** `INCLUDED_IN_SALARY`, `SEPARATELY_PAID`,
  `UNPAID_VOLUNTEER` or `TO_BE_DETERMINED`.
- **No rates, amounts, hours or pay computation** **[Confirmed: Phase 6]**.
- Visible only to readers with `schedules.read_coverage_terms` [Decision S15]. Phase 6 reads it
  as input.

## 7. Overlaps [Decision S9, S10, S11]

### 7.1 Detection

- **What overlaps:** for one Person, every live duty interval (their occurrences, plus their
  coverage intervals as substitute, minus intervals they are covered for), compared pairwise
  across **different** assignments.
- **When it is checked:**
  - after any change, under the Person row lock;
  - again at publication.
- **How:** a `tstzrange && tstzrange` query on indexed columns.
- **Classification:**

  | Class             | Meaning                                                      | Effect                                   |
  | ----------------- | ------------------------------------------------------------ | ---------------------------------------- |
  | `SAME_ASSIGNMENT` | Two duties of one assignment overlap                         | Impossible (database exclusion) [S11]    |
  | `AUTHORIZED`      | Covered by an active authorization for the pair on that date | Allowed; shown with its authorization    |
  | `UNAUTHORIZED`    | No authorization                                             | Draft allowed (flagged); publish blocked |
  | `ADJACENT`        | One ends exactly when the other starts (half-open intervals) | Not an overlap                           |

### 7.2 Authorization

- **Fields:**
  - Person;
  - assignment A and assignment B (ordered so that A < B);
  - kind;
  - `validFrom` and `validTo` (local dates; `STANDING` has none);
  - for `ONE_TIME`, the specific occurrence ids;
  - a **compatibility statement** (required text: why the duties are physically compatible,
    for example "Hifdh circle runs in the same classroom during the school lunch block");
  - reason, approver and time.
- **Who approves** [Decision S10]:
  - `schedules.approve_overlap` covering **both** assignments' programs;
  - never the Person themselves;
  - never someone who is the holder of either assignment (self-approval prevention,
    **[Confirmed]**).
- **Scenario A:** a standing authorization for (School teacher assignment, Hifdh assignment),
  stating that the 11:00–13:00 Hifdh session is compatible with the school day. Both duties
  publish. Phase 4 counts the union, 7 h of unique physical time, while attributing both
  assignments **[Confirmed: `HRMS-SPEC.md` §8 case 1]**.
- **Showing it:** the calendar shows "Authorized overlap" badges. The Person's daily view shows
  unique scheduled time (union) and assignment-attributed time separately, both labelled
  "scheduled, not worked".

### 7.3 Physically incompatible work [Confirmed]

- An authorization states compatibility, but overlap never implies it.
- Two different work locations in one overlap raise a warning, "different locations at the
  same time", that requires acknowledgement.

## 8. Authorization and scopes

Summary only; the full matrix is in [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md).

### 8.1 Reach

- **Reads:** an occurrence is visible when `schedules.read` covers **its assignment** under
  the Phase 2 assignment predicate (`assignmentCoveredSql`):
  - ORGANIZATION: everything;
  - PROGRAM: the assignment's program is the scope program;
  - ASSIGNED_PEOPLE: the reader currently supervises the assignment or the Person;
  - SELF: one's own assignments, published revisions only.
- **Age protection:** applied in the same SQL, with `workforce.read_minors` **[Existing]**.
- **Coverage across programs:**
  - The original duty's program manager sees the coverage assignment on their occurrence.
    The substitute's identity is shown at directory tier (display name), because the
    substitute's assignment is in the same program [Decision S12].
  - Under the alternative to S12, a cross-program substitute is shown only as "covered (other
    program)" unless the reader's `workforce.read` covers that Person.
- **Writes:**
  - `schedules.manage` covering the assignment's program, for templates, occurrences,
    exceptions and coverage;
  - `schedules.publish` covering the program, for publication [Decision S10];
  - `schedules.approve_overlap` covering both programs, for overlap authorization.
- **Never one's own (refined in R6 [Decision S39]):** drafts of one's own duties may be prepared and marked `self_prepared`, but no actor publishes, confirms cover for, resolves impact on or approves an overlap for duties
  of their **own** Person. This is `403`, audited `access.escalation_blocked` /
  `own_schedule`. Publication of self-involved items needs a different publisher, through the
  fallback chain in R6 (no unrestricted self-approval) [Decision S29, S39].

### 8.2 Workforce changes after publication (special attention)

See §9. Visibility is always computed per request from current grants, supervision and
assignments **[Existing]**, so a supervisor change takes effect on the next request:

- the new supervisor sees the supervisee's duties at once;
- the old supervisor stops seeing them.

## 9. When workforce data changes after publication [Decision S16–S19]

**Revision 2:** the full definition of ending, cancelling and transferring assignments with future duties and supply coverage (categories, resolutions including `ATTRIBUTE_TO_SUBSTITUTE`, impact token, transaction boundary and the exclusive lock) is in refinement **R4** and governs the first rows of this table.

| Change (Phase 2 action)                                              | Effect on published schedules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Assignment end date set earlier, or assignment cancelled**         | **Refused** with `409 SCHEDULE_IMPACT` if non-cancelled occurrences or coverage assignments of it fall after the new end (counts, earliest date). The request may include `scheduleResolution`: `CANCEL_FUTURE` (cancel them, publish the cancellations, notify) or `OPEN_COVERAGE` (cancel them and open coverage requirements for the affected duties). This happens in the **same transaction**, with an audit event per effect [Decision S16]. A database trigger guarantees no live occurrence outside its assignment's dates, so another code path cannot bypass it |
| **Assignment transferred to another program**                        | Refused while future non-cancelled duties exist [Decision S17]. The manager first moves them, using "Reassign future duties" (cancels and recreates them on a successor assignment, keeping the link) or cancels them. Rationale: occurrences freeze their program for access and history; silently moving duties between programs would change who can see them                                                                                                                                                                                                          |
| **Position change** (Phase 2 models this as ending A and starting B) | Ending A hits the rule above. The UI offers **"Move future duties to the new assignment"**: one transaction cancels A's future occurrences and creates B's (templates are copied, coverage is re-validated) [Decision S16]                                                                                                                                                                                                                                                                                                                                                |
| **Assignment start date moved later**                                | Refused if duties fall before the new start, with the same resolution choices                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Supervisor relationship created, ended or changed**                | **No schedule data changes.** Visibility for ASSIGNED_PEOPLE readers changes on the next request. Notifications go to supervisors current at the time they are created [Decision S18]. Phase 4 approvals will use the relationship current on the duty's date (to be confirmed in Phase 4)                                                                                                                                                                                                                                                                                |
| **Program oversight changed**                                        | None (oversight never confers access) **[Existing]**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Person deactivated**                                               | Already requires no current engagement (Phase 2). Ending engagements and assignments triggers the rules above first                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Engagement ended**                                                 | Ends its assignments (Phase 2 triggers): the same rules, evaluated for each assignment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Account unlinked or relinked** (B13-8)                             | None to schedules. The Person's SELF view moves with the link. Notifications are addressed to the user linked when they are created                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Qualification expires or verification revoked**                    | Existing coverage stays (its snapshot explains why it was allowed). The coverage board shows "eligibility changed" for future duties, and the next publish of those duties warns                                                                                                                                                                                                                                                                                                                                                                                          |
| **Program deactivated**                                              | Refused while future non-cancelled duties exist [Decision S27]                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Grant revoked mid-edit**                                           | The mutation re-reads grants under the lock and is refused **[Existing pattern]**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**Past duties of an ended assignment** stay in history, visible organization-wide only
(P22) [Decision S19].

## 10. Transactions and concurrency

- **Every schedule mutation** runs in one transaction:
  1. access-control lock (shared) **[Existing]**;
  2. the affected Person rows `FOR UPDATE`, in ascending id order. This covers the original
     holder and the substitute;
  3. re-read the actor's grants and coverage;
  4. lock the template, occurrence or requirement rows (ascending id);
  5. validate (dates, overlaps, eligibility);
  6. write rows, revisions, audit events and notifications.
- **Lock order:** access-control lock → `users` → `persons` (ascending) → `assignments` →
  `schedule_templates` → `shift_occurrences` (ascending) → `coverage_requirements` →
  `coverage_assignments` → `overlap_authorizations`. Phase 2 workforce mutations that call the
  schedule-impact check (§9) already hold the Person lock, so the order is consistent.
- **Optimistic concurrency:** `version` on templates, occurrences, requirements, coverage and
  authorizations; `409` on mismatch **[Existing]**.
- **Idempotency:** `Idempotency-Key` on creates, materialization, publication and coverage
  **[Existing]**.
- **Database guarantees:**
  - exclusion constraints for same-assignment occurrences and same-requirement coverage
    [Decision S11];
  - CHECK constraints for interval order and duration;
  - triggers for assignment-date containment, coverage containment, append-only revision
    tables and immutable publications.
- **Races to test:**
  - two managers covering the same interval;
  - publish during an edit;
  - an assignment end during a publish;
  - overlap authorization revoked during a publish;
  - double publish;
  - materialize twice;
  - a coverage confirm while the substitute's assignment ends.

## 11. Frontend

### 11.1 Navigation (UX only; the API decides)

| Item                   | Visible with                                                        |
| ---------------------- | ------------------------------------------------------------------- |
| Scheduling → Calendar  | `schedules.read` at a non-SELF scope                                |
| Scheduling → Coverage  | `schedules.manage` (any unit) or `schedules.read` org-wide          |
| Scheduling → Templates | `schedules.manage`                                                  |
| Scheduling → Publish   | `schedules.publish`                                                 |
| Scheduling → Overlaps  | `schedules.approve_overlap`, or `schedules.manage` (read-only list) |
| My schedule            | SELF `schedules.read` and a linked Person                           |
| Notifications (bell)   | Any signed-in user with a linked Person                             |

### 11.2 Pages and workflows

1. **Calendar:**
   - week view by default; day and month views;
   - filters: program, position, location, person and status (draft, published, pending
     change, cancelled);
   - colour by program and badges for "covered", "partially covered", "authorized overlap",
     "unauthorized overlap", "DST adjusted" and "pending change";
   - mobile: an agenda list below 768 px **[Existing convention]**.
2. **Duty detail drawer:**
   - published vs working copy;
   - revision history;
   - coverage timeline;
   - actions: edit, cancel, need cover, exception.
3. **Templates** (per assignment, reached from the person profile's assignment card or the
   Templates list): weekday picker, times, overnight toggle, dates, a preview of the next
   8 weeks' occurrences, and a DST preview.
4. **Coverage board:**
   - open and partially covered requirements by date and program;
   - an interval bar that shows covered and uncovered parts;
   - a substitute picker listing eligible assignments in the program, with eligibility
     reasons and warnings (§6.4);
   - "Find cover" sorts by fewest conflicts.
5. **Publish centre:**
   - pending changes for a program and date range, grouped as added, changed and cancelled;
   - blocking problems and warnings;
   - "Publish N changes" (idempotent).
6. **Overlaps:**
   - unauthorized overlaps by person and date;
   - authorizations list;
   - an approve dialog with the required compatibility statement;
   - revoke.
7. **My schedule** (employee):
   - agenda and week view of published duties, including coverage duties;
   - covered parts marked "Covered by {display name}" [Decision S20];
   - no drafts and no other people's details.
8. **Person profile:** a "Schedule" section (next 14 days, links to the calendar filtered to
   the person) for readers with `schedules.read` covering the Person.

Every page and dialog follows the Phase 2 accessibility standard: axe, 320 px reflow,
keyboard, and announced live updates.

## 12. Audit events

| Action                                                                            | Details (ids and field names only; no free text)                |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `schedule.template.created` / `.changed` / `.activated` / `.ended` / `.cancelled` | template, assignment, program, changed fields                   |
| `schedule.occurrences.materialized`                                               | template, date range, count                                     |
| `schedule.occurrence.created` / `.changed` / `.cancelled` / `.change_discarded`   | occurrence, revision, origin, changed fields, DST flags         |
| `schedule.exception.recorded`                                                     | occurrence, category                                            |
| `schedule.published`                                                              | publication, program, range, item counts, warnings acknowledged |
| `schedule.publication.blocked`                                                    | program, range, problem counts by kind                          |
| `schedule.coverage.requested` / `.cancelled`                                      | requirement, occurrence, reason category                        |
| `schedule.coverage.assigned` / `.confirmed` / `.released` / `.cancelled`          | coverage, substitute assignment, interval, eligibility result   |
| `schedule.overlap.authorized` / `.revoked`                                        | authorization, Person, assignments, kind, validity              |
| `schedule.impact.resolved`                                                        | assignment, resolution, counts                                  |
| `access.escalation_blocked` (`own_schedule`, `self_overlap_approval`)             | **[Existing action]**                                           |
| `access.denied`                                                                   | **[Existing action]**                                           |

Reads are not audited, except schedule views of age-protected Persons, which follow the
Phase 2 pattern if IOK chooses [Decision S30].

## 13. Notifications [Decision S21]

**Revision 2:** notifications are addressed to the **Person** (S38); delivery to people without a usable linked account and the manager warnings are defined in refinement **R5**. Where this section says "recipient user", read "recipient Person, read by the currently linked account".

- **Model:** a `notifications` table (recipient user, kind, subject reference, created, read
  at). It is written in the same transaction as the publication or coverage event.
- **Recipients:**
  - the Person whose published duty was added, changed or cancelled, or who was assigned or
    released from coverage;
  - the original holder when their duty is covered;
  - optionally, the current assignment supervisors [Decision S21].
  - Only linked, active accounts receive them. Persons without accounts get none, and the
    manager is told.
- **Content:** kind, date, local time range, program name and a link. **No reasons, medical
  categories or other people's protected data.**
- **Delivery:** in-app only (bell and list), polling on page load. No worker, email, SMS or
  push.
- **A delivery seam (`NotificationChannel`):** an interface with one implementation, `IN_APP`.
  A future email channel plugs in after a provider is approved (B13-7), with a transactional
  outbox.
- **Retention:** read notifications older than 180 days may be hidden, not deleted
  [Decision S26].

## 14. Phase 4 attendance boundary (contract, not implementation)

### 14.1 `ExpectedWorkSegment` (read contract, exposed internally and on a read endpoint)

```
ExpectedWorkSegment {
  personId, assignmentId, programId, positionId, workLocationId?
  occurrenceId, occurrenceRevision         // the published revision
  role: ORIGINAL | COVERAGE | UNCOVERED    // UNCOVERED: personId and assignmentId null (R12.3)
  coverageAssignmentId?                    // when role = COVERAGE
  dutyGroupId?, slotId?                    // display and identity only; never shared allocation (R1.3, R13)
  coverSought                              // informational: an EXPLORING request overlaps (R12.3); never absence
  startAt, endAt                           // instants; the expected interval
  localDate                                // attribution date
  label?                                   // e.g. "Fajr" (Scenario D)
  overlapAuthorizationIds[]                // authorizations that make overlaps with this segment legitimate
}
```

- **Derived from published revisions only:**
  - the original holder's occurrence interval minus **published `RELEASED`** requirement intervals (S42, R12.3; `EXPLORING` requests never release the holder);
  - plus each confirmed coverage interval for the substitute;
  - plus `UNCOVERED` segments for published `RELEASED` intervals without published confirmed coverage.
- **Guarantees for Phase 4:**
  - stable ids;
  - immutable published revisions;
  - every interval half-open;
  - overlaps between segments of one Person are always authorized, or flagged;
  - presence duties (Salah) are individual occurrences with their own ids;
  - "scheduled" never implies "present".
- **Attendance mode is not stored on schedules.** Phase 4 resolves TIMED, PRESENCE or NONE per
  assignment through its policy precedence **[Confirmed]**. A Salah duty is PRESENCE because the
  Imam assignment's policy says so.
- **Phase 4 will add, not change:**
  - an occurrence lock once evidence exists;
  - allocation rows referencing segments;
  - unscheduled-event flags.

### 14.2 What Phase 4 must not need from Phase 3

- No clock-in or out, presence status, or approvals.
- No "completed" or "missed" shift states. Fulfilment (EXPECTED → EVIDENCED → APPROVED) is a
  Phase 4 state machine over segments.

## 15. Phase 6 payroll boundary

- **Scheduling computes no hours, pay or premiums.** Scheduled minutes are not payable
  minutes **[Confirmed]**.
- **Phase 6 receives:**
  - the coverage pay-arrangement category;
  - the substitute assignment id (for agreements);
  - the expected segments for reconciliation against approved attendance.
- **Phase 6 decides:**
  - overlap pay (extra pay for overlapping duties only when agreed **[Confirmed]**, §8 case
    11);
  - supply rates (hourly, daily, per shift, included).

## 16. Performance expectations

**Assumed volumes** (to be confirmed [Decision S31]):

- 400 Persons, 800 assignments, 20 programs;
- 1,500 templates;
- about 150,000 occurrences per 26-week horizon, 1,000,000 kept historically;
- 10,000 coverage requirements a year.

| Operation                                         | Target (p50 / p95, local smoke) |
| ------------------------------------------------- | ------------------------------- |
| Program week calendar (≈ 1,500 occurrences)       | ≤ 250 ms / 600 ms               |
| Person 4-week schedule                            | ≤ 100 ms / 250 ms               |
| Expected segments, one Person, one day            | ≤ 30 ms / 80 ms                 |
| Overlap check per mutation                        | ≤ 20 ms                         |
| Publish a program month (≈ 3,000 pending changes) | ≤ 5 s, one transaction          |
| Materialize one template for 26 weeks             | ≤ 300 ms                        |
| Coverage board (program, 2 weeks)                 | ≤ 300 ms / 700 ms               |

**Indexes:**

- `(assignment_id, start_at)`;
- `(program_id, local_date)`;
- `(person_id, local_date)`;
- GiST on `(person_id, tstzrange(start_at, end_at))` for overlap checks;
- `(occurrence_id)` on coverage.

Scope predicates are joined on indexed assignment ids **[Existing pattern]**. A Phase 3
performance smoke extends the Phase 2 harness (`docs/perf/`).

## 17. Security and privacy threat model

| Threat                                                                                                    | Mitigation                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Whereabouts of minors** (a schedule reveals where and when a child will be)                             | Age protection on every schedule query and notification. Self views are allowed. No public or tokenized calendar feeds in Phase 3 [Decision S30, S32]                                                                                                                                                               |
| **Cross-program leakage** through coverage, substitute pickers, the overlap list or a Person's daily view | All lists use the assignment predicate in SQL. Pickers list only assignments the actor's `schedules.manage` and `workforce.read` cover. The Person daily view shows only covered assignments; other programs' duties appear as "busy (other program)" only to managers who need conflict information [Decision S29] |
| **IDOR** on occurrence, requirement, coverage or authorization ids                                        | Every single-resource route resolves the owning assignment and calls `covers()`. Hidden means `404` **[Existing]**                                                                                                                                                                                                  |
| **Self-dealing:** scheduling oneself, covering one's own duty for extra pay, approving one's own overlap  | `own_schedule` refusals; the substitute is never the original holder; overlap approval is never by the holder of either assignment                                                                                                                                                                                  |
| **Silent history rewrite**                                                                                | Append-only revisions, publications and snapshots (triggers); audit events                                                                                                                                                                                                                                          |
| **Time manipulation** (a client-supplied offset or local date mismatch)                                   | The server converts local wall time with the organization time zone. Clients cannot supply instants for templates. One-off instants are validated against the local fields                                                                                                                                          |
| **Stale authority** (grant revoked during a publish)                                                      | Grants re-read under the lock **[Existing]**                                                                                                                                                                                                                                                                        |
| **Mass-change abuse or denial of service** (huge publish or materialize ranges)                           | Range limits (publish ≤ 93 days, materialize ≤ 26 weeks, one-off bulk ≤ 200), rate limits, statement timeouts, idempotency                                                                                                                                                                                          |
| **Notification leakage**                                                                                  | Minimal content; only to the linked recipient; never reasons or categories of others                                                                                                                                                                                                                                |
| **Pay information leaking** through coverage terms                                                        | Pay-arrangement category gated by `schedules.read_coverage_terms` [Decision S15]; no amounts exist                                                                                                                                                                                                                  |
| **Free-text sensitive data** (illness detail in reasons)                                                  | Reason categories, length limits, `redactFreeText`, UI guidance "do not enter medical details" **[Existing]**                                                                                                                                                                                                       |
| **Export or CSV injection**                                                                               | No schedule export in Phase 3 [Decision S32]. If added later: formula escaping                                                                                                                                                                                                                                      |
| **Supervisor change reveals history**                                                                     | A new supervisor sees past duties of a currently supervised assignment [Decision S19]. This is documented and the owner chooses                                                                                                                                                                                     |
