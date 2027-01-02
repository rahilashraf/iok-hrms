# Phase 4 — Architecture

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).** **Batch 4.2 (2026-11-21) implements the kiosk device and PIN authentication parts; the implemented contract, deviations and residuals are in [BATCH-4.2-NOTES.md](BATCH-4.2-NOTES.md).**

Approved requirements are cited from [`REQUIREMENTS.md`](REQUIREMENTS.md). Open questions are cited as `P4-D*` from [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md).

## 0. Principles

1. **Evidence, derivation and review are separate layers.**
   - Evidence is append-only and is never deleted automatically; its retention follows the IOK records and privacy policy required before production (P4-D24, P4-R1).
   - Derived state (sessions, breaks, presence confirmations, allocations, durations) can always be rebuilt from evidence, the published schedule and the policy revision it used.
   - Review records (exceptions, corrections, approvals) refer to both.
2. **The server is the clock.** Kiosk-supplied timestamps are stored as untrusted metadata only (§3.3).
3. **Nothing is guessed.** Ambiguous or unscheduled attendance is captured and flagged, and it stays unallocated until a person resolves it (approved).
4. **One physical timeline per Person.** Durations are interval unions. Assignment attribution is an overlay and never adds physical time (approved).
5. **Attendance is not pay.** No rates, overtime, deductions or payable amounts exist in Phase 4 (approved).
6. **The API is authoritative.** Validation, authorization, idempotency and invariants are enforced in the API and the database. The kiosk and web clients are untrusted.
7. **Modular monolith.** There is one new NestJS module, `attendance`, with internal sub-areas. There are no new services or infrastructure such as Redis, consistent with P4-D22 (approved: in-process scheduling).

## 1. Module structure

```
apps/api/src/attendance/
  policy/        policies, revisions, bindings, resolution (ATTENDANCE-POLICY-ENGINE)
  kiosk/         devices, enrollment, device credentials, PIN credentials, interaction tokens
  capture/       kiosk and manual event intake → attendance_events (append-only)
  timeline/      timed sessions and breaks: the state machine (derived from events)
  presence/      presence confirmations against published occurrences
  allocation/    expected-work matching, allocations, durations (consumes ExpectedWorkService)
  review/        exceptions, correction requests, administrative corrections, approvals
  read/          daily view, timesheets, My Attendance read models
  jobs/          scheduled detection (missing clock-out, unconfirmed presence), P4-D22
packages/contracts/src/attendance.ts   shared Zod contracts
apps/web/src/app/(app)/attendance/...  administration and employee pages
apps/web/src/app/kiosk/...             the kiosk application (separate layout, no web session)
```

**Dependencies:**

- `attendance` depends on `workforce` (Persons, assignments, scopes, age protection), `scheduling` (the read-only `ExpectedWorkService`, the overlap classifier and slot labels), `access`, `audit`, `common/idempotency` and `common/clock`.
- `scheduling` gains exactly one dependency on attendance: a read-only check used at publication time for P4-D20.

## 2. Layered data flow

```mermaid
flowchart LR
  K[Kiosk device] -->|signed request + interaction token| CAP[capture]
  A[Admin web] -->|manual entry / correction| CAP
  CAP -->|append| EV[(attendance_events<br/>append-only)]
  CAP -->|same transaction| TL[timeline:<br/>timed_sessions, session_breaks]
  CAP -->|same transaction| PR[presence_confirmations]
  TL --> AL[allocation]
  PR --> AL
  ES[ExpectedWorkService.forPerson<br/>published segments] --> AL
  POL[policy resolution<br/>revision per assignment+date] --> AL
  AL --> ALL[(attendance_allocations<br/>+ day summaries)]
  ALL --> RV[review: exceptions,<br/>corrections, approvals]
  RV -->|correction = new event| CAP
  ALL --> RD[read models:<br/>daily, timesheets, My Attendance]
  RD --> P6[Phase 6 compensation<br/>approved attendance only]
```

**Transaction boundaries** [Proposed]. Detail is in [`CONCURRENCY-AND-INVARIANTS.md`](CONCURRENCY-AND-INVARIANTS.md).

- **Capture:**
  - one transaction per kiosk action, in the lock order of CONCURRENCY §3 and §5: verify the device signature and nonce, look up the idempotency replay, lock the device row `FOR SHARE`, lock the Person, then validate and consume the interaction token;
  - then append the event, apply the timeline transition, and upsert the Person-day derivation (allocations and exceptions for the affected dates);
  - then write the audit record.
- **Administrative correction:** one transaction with the same steps, plus invalidation of any approval affected.
- **Recalculation** (after a schedule or policy change): one transaction per Person-day, under the same Person lock.

## 3. Raw attendance evidence

### 3.1 Event types [Proposed]

| Type                        | Source        | Meaning                                                                                                                               |
| --------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOCK_IN`                  | KIOSK, MANUAL | Start of physical timed work                                                                                                          |
| `CLOCK_OUT`                 | KIOSK, MANUAL | End of physical timed work                                                                                                            |
| `BREAK_START` / `BREAK_END` | KIOSK, MANUAL | A break within a timed session                                                                                                        |
| `PRESENCE_CONFIRM`          | KIOSK, MANUAL | Confirms one published occurrence (or an unscheduled presence, flagged)                                                               |
| `CORRECTION`                | MANUAL        | Replaces the asserted time of one earlier clock or break event (`supersedes_event_id`; Batch B: time only; attributes deferred, B-11) |
| `VOID`                      | MANUAL        | Invalidates one earlier event (`supersedes_event_id`), with a reason                                                                  |
| `SESSION_ABANDONED`         | KIOSK, MANUAL | The employee chose "Start a new session" while an earlier session was open (§4.3); it marks that session UNRESOLVED                   |
| `SESSION_UNRESOLVED`        | SYSTEM        | The detection job found an open session past its maximum length (§4.3)                                                                |

**Rules:**

- A `MANUAL` event is an administrator's entry of a fact that was not captured at a kiosk: a recording method, not a mode (approved).
- **Rejected requests are not events.** A wrong PIN, a revoked device or a duplicate clock-in creates no attendance event. It is recorded in the kiosk security log (KIOSK-SECURITY §7) and, where relevant, in the audit log.
- **Captured evidence that needs review is an event plus an exception.** Examples: an unscheduled clock-in, a clock-out with no open session that the employee chose to record, or a presence outside its window.

### 3.2 Event fields [Proposed]

The full definitions are in DATA-MODEL §3. Each event stores:

- `person_id`, `type` and `source` (KIOSK, MANUAL or SYSTEM);
- `occurred_at`: the authoritative instant. For KIOSK it is the server receipt time; for MANUAL it is the asserted time. For CORRECTION and VOID it is the recording instant (`= received_at`), stamped by the database after the Person lock; the corrected instant is `corrected_occurred_at`;
- `received_at` (server), and `client_reported_at` (untrusted, may be null);
- `local_date` (America/Toronto) of `occurred_at`;
- `device_id` (KIOSK);
- `actor_user_id` (MANUAL, CORRECTION, VOID);
- `idempotency_key` with its scope (device or user);
- `occurrence_id` and `occurrence_revision` (PRESENCE_CONFIRM);
- `declared_assignment_id` (optional, when the employee chose an assignment, P4-D15);
- `supersedes_event_id`, `reason`, `policy_context` (the resolved policy revision ids at capture);
- `correlation_id`, `request_hash`.

Rows are protected against update and delete by a trigger, as for `audit_events`.

### 3.2a Canonical replay [Proposed, review F8]

Derived state is a pure function of the Person's live events, so it can be rebuilt after restore or a derivation-version change:

1. **Chains** (re-review findings 2 and 3): every `CORRECTION` or `VOID` supersedes the **current head** of its chain (the original event, or the latest correction or void appended to it), so each chain is linear and its head is unique. Superseding anything but the head is refused (`409 ALREADY_SUPERSEDED`), enforced by a unique index on `supersedes_event_id`. In Batch B a VOID `EVENT` head is terminal (`409 EVENT_VOIDED`). The effective value is obtained by replaying the chain: a `CORRECTION` replaces asserted fields; a `VOID` with `void_scope = LAST_CORRECTION` reverts to the value before the most recent effective correction; a `VOID` with `void_scope = EVENT` voids the original evidence. A later correction simply supersedes the VOID, which is now the head, so a voided correction never blocks a new one. Allocations of unscheduled time are **not** chain events; they are separate allocation decisions (§7.2, DATA-MODEL §6).
2. **Order:** each chain is replayed per root; roots are ordered by `(effective instant, received_at, id)`. Manual events asserted in the past therefore replay at their asserted instant, not at their entry time.
3. **State transitions** follow §4.3. `SESSION_ABANDONED` and `SESSION_UNRESOLVED` are replayed as the transitions to UNRESOLVED, so a replay never depends on the wall clock at replay time.
4. A replayed event that is invalid for the replayed state (for example a corrected clock-out now earlier than its clock-in) produces no transition and an exception (`INCONSISTENT_EVIDENCE`, BLOCKS_APPROVAL). Evidence is never discarded. A correction or void that would be invalid is refused at write time with nothing written (Batch B); `INCONSISTENT_EVIDENCE` applies to the 4.9 full replay.

### 3.3 Trusted and untrusted time [Proposed]

- **Trusted:** the server clock (the injected `Clock`) at receipt of a kiosk request. `occurred_at = received_at` for kiosk events. Chain events (CORRECTION, VOID) are stamped from the database clock inside the writing transaction, after the Person lock (K-T).
- **Untrusted:** `client_reported_at` from the kiosk. It is stored for diagnostics only and never drives attendance. If it differs from server time by more than a threshold (default 5 minutes, configurable), a `DEVICE_CLOCK_SKEW` health warning is raised on the device, not on the employee.
- **Manual events** carry the administrator's asserted `occurred_at`, which must lie in the past and within the assignment's dates. `received_at` records when it was entered. Both are kept, and the source is MANUAL. Batch 4.3B (4.3-Q6, 4.3B-D1): the instant must be strictly after the latest **effective instant of live** physical evidence (B-8; the `SESSION_ABANDONED`/`SESSION_UNRESOLVED` markers are not punches); a manual CLOCK_OUT may close the latest UNRESOLVED session at or before its horizon. Backdated insertions before later evidence are refused for manual entry; from Batch B they are permitted only as the result of an accepted correction request (B-18), enforced by the database.
- **Offline or delayed submission** (P4-D8):
  - **Approved (option a):** the kiosk never queues attendance. When it cannot reach the server, or the server refuses, it clearly shows "Not recorded — try again or tell your supervisor", and nothing is saved locally.
  - **Recovery:** a supervisor or administrator records the missed punch as an audited MANUAL event with a reason (§9), or the employee files a correction request.
  - Device-side queuing (option b, with a `DELAYED_SUBMISSION` exception) was **not** approved and is not built.

  A kiosk-supplied time is never used as `occurred_at` without review.

## 4. Timed sessions

### 4.1 Model

A **timed session** is one Person's continuous physical timed work, from a `CLOCK_IN` to a `CLOCK_OUT`. It is derived from events.

- **Approved single-clock-in rule:** at most one `OPEN` session per Person, whatever the location, device or number of assignments. This is enforced by a partial unique index (`UNIQUE (person_id) WHERE status = 'OPEN'`).
- **Non-overlapping sessions** (review F1): every session stores `horizon_at`, the latest instant it can cover while it has no end. It is set to start + the maximum length when opened, and, when the employee chooses "Start a new session", to `min(new clock-in instant, start + maximum)`, which must be strictly after the start (4.3-Q7; implemented in Batch 4.3A). An exclusion constraint over `tstzrange(start_at, coalesce(end_at, horizon_at))` prevents two non-void sessions of a Person from overlapping, without the database needing to read policy (DATA-MODEL §5).
- Multiple open sessions per Person are **not** supported.
- The session's attribution date is the local date of its start (S6), consistent with Phase 3.

### 4.2 State machine [Proposed, consistent with the approved TIMED machine]

```mermaid
stateDiagram-v2
  [*] --> OPEN: CLOCK_IN (no open session)
  OPEN --> OPEN: BREAK_START / BREAK_END
  OPEN --> CLOSED: CLOCK_OUT
  OPEN --> UNRESOLVED: max length exceeded<br/>(MISSING_CLOCK_OUT exception;<br/>no end time invented)
  UNRESOLVED --> CLOSED: manual or accepted MISSING_PUNCH CLOCK_OUT
  CLOSED --> VOID: corrected or voided evidence<br/>(EVIDENCE_CORRECTED with exactly one RECONSTRUCTED replacement,<br/>or EVIDENCE_VOIDED for a VOID of the CLOCK_IN)
  UNRESOLVED --> VOID: corrected or voided evidence<br/>(EVIDENCE_CORRECTED with exactly one RECONSTRUCTED replacement,<br/>or EVIDENCE_VOIDED for a VOID of the CLOCK_IN)
```

The approval states (PENDING_REVIEW → APPROVED) belong to the **approval** record, not to the session (§10). This keeps evidence-derived state separate from the review decision.

**Mapping from the approved state machines** (HRMS-SPEC; review F17). The approved machines are split across records here. Every proposed record state maps back to an approved state, and no approved state is dropped:

| Approved state                             | Proposed representation                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------- |
| TIMED: open / closed                       | `timed_sessions.status` OPEN / CLOSED                                        |
| TIMED: missing clock-out                   | Session UNRESOLVED + `MISSING_CLOCK_OUT` exception                           |
| TIMED: PENDING_REVIEW                      | Assignment-day approval PENDING                                              |
| TIMED: disputed                            | An open correction request or a BLOCKS_APPROVAL exception on the day         |
| TIMED: approved / rejected                 | Approval APPROVED / REJECTED                                                 |
| PRESENCE: EXPECTED                         | A published PRESENCE segment with no live confirmation (derived, not stored) |
| PRESENCE: RECORDED                         | `presence_confirmations` CONFIRMED                                           |
| PRESENCE: confirmation later rejected      | `presence_confirmations` REJECTED (reviewer decision, with reason)           |
| PRESENCE: confirmation replaced            | `presence_confirmations` SUPERSEDED (by a correction or re-link)             |
| PRESENCE: FLAGGED                          | `presence_confirmations` FLAGGED + exception                                 |
| Fulfilment EXPECTED → EVIDENCED            | Segment with no allocation or confirmation → with one                        |
| Fulfilment APPROVED / EXCEPTION / REJECTED | Approval APPROVED / open exception on the segment / approval REJECTED        |

### 4.3 Transitions

| Request                                  | Current state                                                             | Outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clock-in                                 | No open session                                                           | `CLOCK_IN` event; session `OPEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Clock-in                                 | Open session, started today, within the maximum length                    | **Refused** `409 ALREADY_CLOCKED_IN` with the current state ("Clocked in since 08:31"). No event. The kiosk offers clock-out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Clock-in                                 | Open session older than the maximum length, or started on an earlier date | P4-D12 (approved): the kiosk shows "You are still clocked in since Tue 08:30" with two choices. **Clock out now** records a `CLOCK_OUT` at the current time, but only when within the maximum length; otherwise it is not offered. **Start a new session** appends `SESSION_ABANDONED`, marks the old session `UNRESOLVED` with a `MISSING_CLOCK_OUT` exception, sets its `horizon_at` to `min(new clock-in instant, start + maximum)` (4.3-Q7: never beyond the maximum, strictly after the start), and opens a new session. No end time is ever invented; a reviewer's later end must not pass the horizon. |
| Clock-out                                | Open session                                                              | `CLOCK_OUT` event; session `CLOSED`. An open break is closed at the same instant, with a `BREAK_END_MISSING` exception.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Clock-out                                | No open session                                                           | **Refused** `409 NOT_CLOCKED_IN`. The kiosk offers "Record a clock-out anyway". That is a `CLOCK_OUT` event with no session, recorded as an orphan, with a `MISSING_CLOCK_IN` exception for review.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Duplicate request (same idempotency key) | Any                                                                       | The stored response is replayed. Nothing new is written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Two kiosks, simultaneous clock-in        | No open session                                                           | Serialized by the Person lock. The first opens the session; the second gets `409 ALREADY_CLOCKED_IN` (CONCURRENCY §4.1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### 4.4 Overnight and DST

- Durations are always `end_instant − start_instant`, so a session across a DST change is 1 h shorter (spring) or longer (autumn) than its wall-clock span. This is consistent with Phase 3 (`DST_DURATION_CHANGED`).
- A session crossing midnight belongs to its start date (S6). Its allocations are computed per segment, and each segment keeps its own `localDate`.
- The maximum session length is a **session rule** (P4-D29), with an approved default of 16 h (P4-D12). It is never longer than 24 h, the Phase 3 maximum occurrence length (S4).
- **Session rules** (review F2): a session can span assignments with different policies, so settings that apply to the session as a whole (maximum length, long-session threshold, break-required rule) cannot come from one assignment's policy. Approved (P4-D29): they come from the ORGANIZATION policy revision in force at the session start, recorded on the session. Break classification stays assignment-specific.

## 5. Breaks

- **Physical evidence:** `BREAK_START` and `BREAK_END` events inside an open session. A derived `session_breaks` row holds at most one open break per session (partial unique index).
- **Classification** as paid or unpaid is decided **per allocation** (review F2): each allocation's policy revision says whether a break inside it is paid. It is never entered at the kiosk. The kiosk's break action is a single "Start break" or "End break".
- **Person-level net unique time** subtracts a break interval when it is unpaid under **every** allocation it overlaps, and the unpaid parts of a mixed break are reported per assignment. A break inside unallocated time follows the session rules (P4-D29). This keeps the single deduction rule explicit when policies differ.
- **Unpaid break time** is subtracted **once**, at Person level, from the union of physical intervals: net unique worked time is the union of sessions minus the union of unpaid breaks (approved).
  - For assignment attribution, each allocation's attributed time is its intersection with the session minus the unpaid break intervals inside it. So a break during two simultaneous assignments reduces both attributions, which is correct because neither was being worked.
  - It reduces unique time only once, because unique time is computed separately as the union.
- **A break spanning an assignment boundary** is split by the same interval arithmetic. Nothing is double-subtracted, because all arithmetic is interval set operations, never sums of durations.
- **A break with no end:**
  - at clock-out, it closes at the clock-out instant, with a `BREAK_END_MISSING` exception;
  - at the maximum length, the session is UNRESOLVED.
- **A presence confirmation during a break** is allowed; presence is independent. It never ends the break (P4-D14, approved); the employee ends the break separately.
- **Policy-required breaks** (for example, an unpaid break expected for shifts over 5 h) produce only a `REQUIRED_BREAK_NOT_TAKEN` **exception** in Phase 4. Automatic deductions are **not** proposed as policy (P4-D14). Any future automatic deduction would be a derived, labelled adjustment that never alters evidence, and would need Owner approval.

## 6. Presence confirmations

**Implemented in Batch 4.4** (OPEN-DECISIONS §0h, BATCH-4.4-NOTES): published-only eligibility through `forPerson`, the window from the Person's own earliest eligible segment (4.4-Q4), the stored published identity and fingerprint (4.4-Q2), unscheduled presence with `occurrenceId: null` (4.4-Q6), detection with a durable watermark (4.4-Q5), and the minimal publication hook with consumer-side reconciliation for `SCHEDULE_CHANGED_AFTER_CAPTURE` (4.4-Q1). Manual presence is deferred (4.4-Q8).

- **Unit:** one Person and one **published** occurrence segment (ORIGINAL or COVERAGE) of an assignment whose policy is PRESENCE (approved).
- **Record:** a `presence_confirmations` row derived from the `PRESENCE_CONFIRM` event. It has `status` CONFIRMED, FLAGGED, REJECTED or SUPERSEDED, the `occurrence_id`, the `occurrence_revision` seen at confirmation, `segment_role`, `coverage_assignment_id` and the assignment.
- **Uniqueness:** a partial unique index allows one live (CONFIRMED or FLAGGED) confirmation per (person, occurrence).
- **Independence:** confirming presence never reads or writes `timed_sessions`. An Imam clocked into an office session who confirms Dhuhr keeps the office session open and unchanged. No second session is created and no time is added (approved; AT23). Since 2027-01-01, coverage is evaluated in the opposite direction, read-only: a TIMED session at the duty's location that spans the scheduled start satisfies the presence requirement without any event or hours (`IMAM-PRESENCE-EXCEPTION.md` §3).
- **Eligible choices at the kiosk:** the published PRESENCE segments for the Person within the confirmation window (P4-D11, approved: configurable per policy, initially from 30 minutes before the scheduled start to 60 minutes after it; the Owner changed the initial window to 30 before and 10 after on 2027-01-01, see `IMAM-PRESENCE-EXCEPTION.md`). Each choice is labelled with the occurrence label, slot series and congregation (for example "Jumu'ah — congregation 2, 13:30") and the time.
- **Multiple Jumu'ah congregations** are separate occurrences and separate choices; confirming one never confirms another (approved).
- **JOINT slots:** each Imam confirms his own occurrence. A co-Imam's confirmation never satisfies another's.
- **Substitute Imams:** a published CONFIRMED coverage creates a COVERAGE segment for the substitute, who confirms it under his own assignment. For the released interval, the original holder has no ORIGINAL segment, so he is offered nothing to confirm for it (R12.3).
- **Duplicate confirmation:** the same occurrence already confirmed gives `409 ALREADY_CONFIRMED`, with the existing confirmation time. No new event.
- **Outside the window** (P4-D11, approved): recorded as `FLAGGED` with a `PRESENCE_OUTSIDE_WINDOW` exception, so evidence is never lost.
- **Unscheduled presence** (no matching segment): always recorded as `FLAGGED` (P4-D11), with no occurrence and an `UNSCHEDULED_PRESENCE` exception. A reviewer links it to an occurrence or rejects it.
- **Cancelled duties:** never offered. If a duty is cancelled **after** confirmation, the confirmation is kept and a `SCHEDULE_CHANGED_AFTER_CAPTURE` exception is raised (PHASE-3-INTEGRATION §4).
- **Unconfirmed responsibilities:** after the window closes, the detection job (P4-D22) raises `PRESENCE_NOT_CONFIRMED`. This is a review prompt, not misconduct.
- **No duration:** presence contributes zero to worked duration (approved). Daily views show it as "confirmed".

## 7. Expected work and allocations

### 7.1 Inputs

- **Timed sessions** (minus breaks for net attribution) and **presence confirmations** of the Person.
- **Published `ExpectedWorkSegment`s** of the Person for the dates touched, from the internal `ExpectedWorkService.forPerson`. These are published-only and unaffected by drafts or EXPLORING coverage.
- **The policy revision** resolved per assignment and date, which gives the mode. Only TIMED segments receive timed allocations, and only PRESENCE segments receive confirmations.
- **Overlap authorizations, as of each instant:** read by a separate attendance query over `overlap_authorizations` of any status, using their approval and revocation instants and validity dates (re-review finding 1). The `overlapAuthorizationIds` on segments are used only as a hint: Phase 3 returns only currently ACTIVE authorizations, one per pair.

### 7.2 Allocation algorithm [Proposed]

For one Person and one attribution date window:

1. `S` = the physical session intervals (half-open); `B` = the unpaid break intervals inside `S`.
2. `T` = the TIMED segments (ORIGINAL or COVERAGE) of the Person. UNCOVERED segments belong to nobody and are never allocated (approved).
3. For each segment `t` in `T`, the **allocation** is `t ∩ S`, with net attributed time `(t ∩ S) − B`, if non-empty. It records `segment_role`, `occurrence_id`, `occurrence_revision`, `coverage_assignment_id`, `assignment_id` and `policy_revision_id`.
4. **Authorization status of overlapping allocations:** if two allocations of the same Person overlap, the overlap is `AUTHORIZED` when both segments carry a common overlap authorization id that was **in force at the overlapping instant** (approved and not yet revoked at that time, review F3). It is not classified from the authorization's live status, which Phase 3 uses for its own warnings (`overlap-detection.ts`). Otherwise it is `UNAUTHORIZED`, with an exception. A later revocation is a recompute trigger (§7.4) that affects only overlapping instants at or after the revocation instant, and the reviewer sees a preview. The evidence and both allocations are kept; nothing is silently attributed (approved).
5. **Unallocated time:** `S − ⋃T` (and time matched only by NONE or PRESENCE assignments) is an **unscheduled interval**. It gets an `UNSCHEDULED_ATTENDANCE` exception and no assignment until a reviewer allocates it (P4-D15).
   - The employee's optional kiosk declaration is stored on the event as `declared_assignment_id`. It pre-fills the reviewer's choice but is never applied automatically (P4-D15).
   - A reviewer's allocation of an unscheduled interval is an append-only **allocation decision** (session, interval, assignment, reason, decider), not a correction event. A later decision for the same interval supersedes it. Decisions are derivation inputs and part of the hash (re-review finding 2). Implemented in Phase 4.6C PR-1 (OPEN-DECISIONS §0ac): a decision applies only where its target is eligible throughout its interval, never to scheduled time, and its break time follows the target's policy (C4).
   - **Ambiguity** (review F20): an unscheduled interval is `AMBIGUOUS_ALLOCATION` instead of `UNSCHEDULED_ATTENDANCE` when the Person has two or more active TIMED assignments that could receive it on that date. The derivation never picks one.
6. **Durations** (minutes, computed from instants):

| Measure                                    | Formula                                                                                                                   | Notes                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Physical                                   | `measure(⋃S)`                                                                                                             | Person level                                        |
| Net unique worked                          | `measure(⋃S − ⋃B)`                                                                                                        | Person level; never summed across assignments       |
| Attributed per assignment                  | `measure(⋃(t ∩ S) − B)` over that assignment's segments                                                                   | Can sum to more than unique time across assignments |
| Unique scheduled (SA24)                    | `measure(⋃T_all)` over the published **TIMED** segments only (P4-D33); PRESENCE duties are reported separately as a count | Labelled "scheduled, not worked"                    |
| Attributed scheduled per assignment (SA24) | `measure(⋃ TIMED segments of the assignment)`                                                                             | Labelled "scheduled, not worked"                    |

**Worked example (approved):**

- School 08:30–15:30 and Hifdh 11:00–13:00 (authorized), one session 08:30–15:30 with no break (HRMS-SPEC test case 1).
- Physical 7 h, net unique 7 h, attributed School 7 h, Hifdh 2 h.
- Unique scheduled 7 h, attributed scheduled 9 h.
- With an unpaid break 12:00–12:30 under both policies: net unique 6.5 h, School 6.5 h, Hifdh 1.5 h. The break is subtracted once from unique time, and from each attribution it overlaps (§5).

### 7.3 Partial matches, adjacency, and paid versus unpaid

- **Partial matches:**
  - **Early arrival** (session starts before the segment): the extra time is unscheduled, flagged, and handled by policy as early attendance (P4-D13).
  - **Late arrival:** the segment is partly unmatched, giving a `LATE_START` exception (classification only, P4-D13).
  - **Early departure:** `EARLY_DEPARTURE`.
- **Adjacent duties** (one ends when the next starts): half-open intervals give no overlap and no exception. One session spanning both allocates to each.
- **Paid versus unpaid assignments:** the allocation records the assignment only. Whether time is paid is Phase 6; the coverage `pay_arrangement` category travels with COVERAGE segments for Phase 6 (Phase 3 §15).

### 7.4 Derivation storage and recalculation

**Batch 4.5A (implemented, BATCH-4.5A-NOTES):** the derivation, allocations, assignment-day rows, hashes (`IOK-ATT-DERIV-1`, revision numbers stored but not hashed: R-4.4-1), the four day states (Q11) and the completed consumer. The allocation-decision input is versioned and empty (Q3); approvals bind to these hashes in 4.6. Overlap authorizations are applied as of each instant (Q2): approved ≤ T < revoked.

- **Storage:** allocations and per-day summaries are stored as rows, recomputed per Person-day whenever their inputs change: a new event, a correction, a schedule publication affecting the Person, or an approved policy recalculation. Each row records:
  - a `derivation_hash` over the `derivation_version`, its inputs and its **canonical outputs** (review F9): the effective event ids, each segment's **fingerprint** (below), the policy revision ids, the overlap authorization states used, and the sorted allocation intervals and minutes;
  - the derivation version.
- **Segment fingerprint** (review F4): `occurrenceRevision` alone does not change when a coverage or a release request changes the segment. The allocation therefore stores the segment's own interval, role and coverage assignment, and a fingerprint of them. Phase 4 additively extends the internal segment with the coverage and request revisions it was derived from (an internal, additive change to `ExpectedWorkService`, not to its HTTP contract). The exact expectation is reconstructable from the stored interval plus those revisions, not from the occurrence revision alone.
- **Recompute queue** (review F5): every transaction that can change derivation inputs (an attendance event, a schedule publication, an overlap revocation, an assignment change, an approved recalculation) inserts `attendance_recompute_requests (person_id, local_date, reason, source_ref)` rows in the **same transaction**. The job (P4-D22) drains them idempotently. (Batch 4.5A: recomputation is asynchronous — attendance writes do not drain their own Person-day; the request is durable and the day is derived by the next consumer run. The earlier "drain synchronously" wording is superseded by the approved 4.3B consumer.) A Person-day with a pending request cannot be approved (`409 ATTENDANCE_RECOMPUTE_PENDING`). Consistency after publication is therefore **eventual but durable**: no change is lost if the process stops after commit.
- **Overnight closure** (review F20): a session crossing midnight touches two attribution dates. Recomputing either date recomputes the session's start date and every date its allocations reach.
- **Approved days:** an approval stores the hash of what it approved, **per assignment-day** (review F6). The assignment-day hash covers that assignment's allocations and confirmations **and** the Person-level inputs they depend on (the session and break intervals they intersect). A recomputation that changes the hash invalidates the approval (§10).
- **Schedule changes after capture** follow [`PHASE-3-INTEGRATION.md`](PHASE-3-INTEGRATION.md) §4.

## 8. Attendance exceptions

**Model** (DATA-MODEL §7): `type`, `severity`, `status`, `person_id`, `local_date`, the subject references (event, session, confirmation, allocation, occurrence), `owner_program_id` (the program whose reviewers own it, or null for organization), a `dedupe_key` (unique across OPEN, RESOLVED and DISMISSED, AI9), and the resolution fields (actor, reason, time).

| Type                                               | Raised when                                                                 | Default severity (P4-D16)                                            |
| -------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `MISSING_CLOCK_IN`                                 | Orphan clock-out recorded                                                   | REVIEW                                                               |
| `MISSING_CLOCK_OUT`                                | Session UNRESOLVED (maximum length exceeded, or a new session started)      | BLOCKS_APPROVAL                                                      |
| `DUPLICATE_ATTEMPT`                                | Repeated non-idempotent attempts (informational aggregate)                  | INFO                                                                 |
| `UNSCHEDULED_ATTENDANCE`                           | Unallocated timed interval                                                  | BLOCKS_APPROVAL (of that interval)                                   |
| `LATE_START` / `EARLY_DEPARTURE`                   | Beyond the policy grace (P4-D13)                                            | INFO                                                                 |
| `LONG_SESSION`                                     | Over the policy threshold but under the maximum length                      | REVIEW                                                               |
| `REQUIRED_BREAK_NOT_TAKEN`                         | Policy break rule not met                                                   | REVIEW                                                               |
| `BREAK_END_MISSING`                                | Break closed at clock-out                                                   | REVIEW                                                               |
| `PRESENCE_NOT_CONFIRMED`                           | PRESENCE segment window ended without confirmation                          | REVIEW                                                               |
| `PRESENCE_OUTSIDE_WINDOW` / `UNSCHEDULED_PRESENCE` | Flagged confirmation                                                        | BLOCKS_APPROVAL (of that confirmation)                               |
| `AMBIGUOUS_ALLOCATION`                             | More than one candidate assignment and no rule decides it                   | BLOCKS_APPROVAL                                                      |
| `UNAUTHORIZED_OVERLAP`                             | Overlapping allocations without a common authorization                      | BLOCKS_APPROVAL                                                      |
| `SCHEDULE_CHANGED_AFTER_CAPTURE`                   | Published change to a segment with evidence                                 | REVIEW (BLOCKS if the day was approved: the approval is invalidated) |
| `DELAYED_SUBMISSION`                               | Not used: offline queuing was not approved (P4-D8). Reserved, never raised  | BLOCKS_APPROVAL                                                      |
| `LOCATION_MISMATCH`                                | Device location differs from the assignment's work location (P4-D27)        | INFO                                                                 |
| `NETWORK_UNEXPECTED`                               | Event accepted from an unregistered network in flag mode (P4-D7, review F7) | BLOCKS_APPROVAL                                                      |
| `INCONSISTENT_EVIDENCE`                            | Replay found an event invalid for its state (§3.2a)                         | BLOCKS_APPROVAL                                                      |

**General device and security incidents are not attendance exceptions:** `DEVICE_REVOKED_ATTEMPT`, `DEVICE_CLOCK_SKEW` and `PIN_LOCKOUT` are device or security events, shown in kiosk management and the security log, never on an employee's record (P4-D16, approved). The only exception is an **event-specific** attendance exception about a captured event, such as `NETWORK_UNEXPECTED` (P4-D7), which is worded neutrally and concerns that evidence, not the employee.

**Deduplication** (review F10): the `dedupe_key` is the cause plus a fingerprint of its inputs (for example the session id and its horizon for `MISSING_CLOCK_OUT`). It is unique across OPEN, RESOLVED and DISMISSED rows, so a re-derivation with the same inputs never re-raises a dismissed exception; a changed fingerprint raises a new one. Batch B (B-21, D-6, D-18 ii): exceptions re-raised after a correction or void get new keys. Session-keyed keys are new because the replacement has a new id (`MISSING_CLOCK_OUT:<replacementId>:<horizonISO>`, `LONG_SESSION:<replacementId>`, `BREAK_END_MISSING:<replacementBreakId>`); event-keyed keys carry the chain head (`MISSING_CLOCK_IN:<rootId>:<headId>`), so a `LAST_CORRECTION` revert also re-flags.

**Lifecycle:**

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> RESOLVED: correction / allocation / confirmation link (reason)
  OPEN --> DISMISSED: reviewer accepts as-is (reason)
  OPEN --> SUPERSEDED: re-derivation removes the cause
  OPEN --> SUPERSEDED: the evidence was corrected or voided<br/>(EVIDENCE_CORRECTED / EVIDENCE_VOIDED)
  RESOLVED --> OPEN: reopen (attendance.reopen),<br/>except when the exception's session is VOID
```

**Exceptions are review items.** They never imply misconduct, never deduct anything, and their wording is neutral ("Clock-out not recorded"). Rejected requests (wrong PIN, revoked device) are **not** exceptions on a Person's record.

## 9. Corrections

- **Administrative correction or entry:** users with `attendance.manage` covering the assignment (program-scoped) append `MANUAL`, `CORRECTION` or `VOID` events with a required reason.
  - **Person-level evidence** (review F6): a clock-in, clock-out or break belongs to the Person, not to one program. Correcting or voiding it, or resolving a Person-level exception, needs `attendance.manage` covering **every** assignment whose allocations it changes, or ORGANIZATION scope. A program manager without that coverage files a correction request instead. The derivation is recomputed; affected approvals are invalidated; everything is audited.
  - The original event is never changed or deleted, and the history shows both.
- **Employee correction requests** (P4-D19, only for Persons with linked web accounts):
  - the employee submits a request (for example "I forgot to clock out at 15:30 on 12 Dec") with a reason;
  - a reviewer accepts it, which appends, as the reviewer, a CORRECTION (WRONG_TIME) or a new MANUAL clock or break event (MISSING_PUNCH), bound to the request, or rejects it with a reason;
  - states: SUBMITTED → ACCEPTED, REJECTED or WITHDRAWN.
  - A request never changes evidence by itself.
- **Separation of duties:**
  - a reviewer cannot accept a correction request for his own attendance;
  - a correction's author cannot approve the resulting day (P4-D28);
  - the **only** override is of the author-versus-approver rule (P4-D28): an approver holding `attendance.approve` at ORGANIZATION scope may approve a day containing their own correction by setting an explicit override with a documented reason, audited. Self-approval of one's own attendance and self-acceptance of one's own correction request have **no** override.

## 10. Attendance approvals

- **Unit** (P4-D17, approved): one Person, one assignment, one attribution date. That is the assignment's allocations and confirmations for the day, plus the Person-level unique time shown as context.
  - Multi-program Persons are approved per program. Each program approves only its own assignment's attribution, so no reviewer sees another program's details beyond the Person-level totals P4-D17 allows.
- **States:**

```mermaid
stateDiagram-v2
  [*] --> PENDING: derivation exists
  PENDING --> APPROVED: approver (not self, not correction author), no blocking exceptions
  PENDING --> REJECTED: approver, reason
  APPROVED --> INVALIDATED: derivation hash changed (correction, schedule change, recalculation)
  INVALIDATED --> PENDING: automatically
  APPROVED --> REOPENED: attendance.reopen + reason
  REOPENED --> PENDING
```

- **Approval binding:** an approval stores the assignment-day `derivation_hash` (§7.4) and the row version. Approving checks the hash against the current derivation and that no recompute request is pending, under the Person lock (CONCURRENCY §4.6).
- **Partial approval** (review F18): a Person-day is "fully approved" only when every assignment-day with allocations or confirmations is APPROVED. Phase 6 reads per assignment-day; it never infers a full day from a partial set.
- **Approvers:** `attendance.approve` covering the assignment's program, or ASSIGNED_PEOPLE for supervisors. Never one's own record (approved), and never the author of a correction in the same derivation (P4-D28).
  - Which supervisor applies, the one current on the duty's date or the one current now, is decided by P4-D17: the relationship **in force on the duty date** (approved; review F16). Phase 3 left this "to be confirmed in Phase 4".
- **Independent of payroll:** this machine is separate from Phase 6 payroll-run states. Phase 6 consumes APPROVED attendance and may lock it with its own run snapshots later.

## 11. Daily attendance and timesheets (read models)

**Daily Person view, one date:**

- Expected duties: published segments with role, mode and program.
- Timed sessions with breaks; presence confirmations.
- Durations: unique scheduled and attributed scheduled ("scheduled, not worked", SA24, TIMED only), the number of PRESENCE responsibilities (expected and confirmed), and physical, net unique worked and attributed worked.
- Unscheduled intervals; exceptions; correction history; approval status per assignment.

**Timesheet, Person × period:**

- One row per date, with totals and per-assignment columns.
- The period is a Monday–Sunday week, or a custom range up to 31 days (P4-D23, approved). Pay periods are Phase 6.

**Administrative daily view:** a program and date, listing the Persons covered by the caller's scope, with their status (expected, clocked in, on break, clocked out, unresolved), exceptions and approval state. Bulk actions are limited to approvals and exception dismissals, each item checked individually.

**My Attendance** (P4-D19): the same daily and timesheet views, restricted to SELF. It includes correction requests (P4-D19).

**Rules:**

- **No double counting:** every total is computed with interval unions as in §7.2. Scheduled and worked figures are labelled and visually distinct.
- **Computation:** read models are computed on request from the stored derivations, with no extra materialization in Phase 4. Period projections are deferred unless the performance targets require them.

## 12. Permissions, privacy and safeguarding

See [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md).

- **Program scope:** a manager of one program sees only that program's attribution of a multi-program Person. PROGRAM and ASSIGNED_PEOPLE readers always receive the CLIPPED day view and never Person-level totals (Q10 and OD-3 supersede the earlier P4-D17 wording; OPEN-DECISIONS §0j, §0k). On completed days of non-protected Persons with fully reliable attribution, they see one `otherAssignmentsMs` figure without intervals, programs or identities (Q11). Session and break times are **clipped** to the reader's covered allocations (review F6), so a reader does not learn when the Person worked for another program. **Condition of P4-D17:** cross-program aggregates never expose protected Persons or permit whereabouts inference (PERMISSIONS-AND-SCOPES §3).
- **Protected Persons:** attendance about an age-protected Person is visible only with `workforce.read_minors` (existing pattern).
- **Kiosk privacy:** the kiosk shows no directory, schedule details beyond the Person's own eligible actions, history, or protected data, and it clears itself after each interaction (KIOSK-SECURITY §5).

## 13. Phase boundaries

- **Phase 5, volunteers:**
  - the evidence and timeline layers are Person-based, so a volunteer engagement's assignment can use the same kiosk flow when its policy is TIMED;
  - Phase 5 adds `volunteer_service_records` referencing `attendance_events` and sessions (`attendanceRef`, HRMS-SPEC), with its own supervisor approval and certification;
  - Phase 4 reserves the source value `VOLUNTEER_MANUAL` and keeps allocations assignment-agnostic.
  - **One approval path** (P4-D32, approved; review F18): a volunteer engagement's time is approved **only** through the Phase 5 volunteer service record; Phase 4 attendance approvals are not created for volunteer assignments, so the same time is never approved twice, and Phase 6 never receives a duplicate payroll attribution for it. Walk-in volunteers with no assignment are Phase 5 records, not unscheduled attendance.
  - No volunteer approval or certification is built in Phase 4.
- **Phase 6, compensation:**
  - consumes APPROVED attendance through a read contract (`ApprovedAttendanceDay`, per assignment-day): Person, assignment, date, net attributed minutes, presence confirmations, segments with coverage pay category, and the approval id and hash;
  - unique Person minutes are a separate `AttendancePersonDay` object (review F18), with a `fullyApproved` flag, so per-assignment rows are never summed into unique time;
  - never reads raw events directly.
  - No pay, overtime, deductions or exports in Phase 4.
- **Phase 8, leave:** approved leave will appear as a reason that suppresses `PRESENCE_NOT_CONFIRMED` and missing-attendance prompts and annotates timesheets. Phase 4 reserves a nullable `absence_ref` on exceptions. No leave workflow is built.

## 14. Security architecture (summary)

The full threat model is in KIOSK-SECURITY §6.

- **Kiosk trust:** an enrolled device credential (P4-D6), a network allowlist in flag mode (P4-D7; refuse mode needs separate authorization), and the employee's number and PIN (P4-D3). This yields an interaction token: 60 seconds, bound to the device and Person, attendance actions only.
- **Database-enforced invariants:** append-only evidence, one open session per Person, one open break per session, one live confirmation per occurrence and Person, unique idempotency keys, approval and derivation binding, and audit append-only (CONCURRENCY §2).
- **API-enforced rules:** scope, self-approval, correction and approval separation, policy windows, published-only matching.
- **Monitoring:** PIN failure rates per device and Person, revoked-device attempts, device last-seen, exception backlog.

**Batch 4.2 module:** `apps/api/src/kiosk/` (KioskModule) holds device authentication (`KioskDeviceAuth`), device flows (enroll, rotate, nonce, heartbeat), device administration, identity and PIN administration, identification and interaction tokens, eligibility, and security events. It depends on Access, Auth (step-up) and Idempotency, and writes notices into the Phase 3.5 notification tables. Kiosk routes take the raw body (captured before JSON parsing) for signature checks. Exported primitives for 4.3/4.4: `KioskDeviceAuth.authenticate`/`lockDevice`, `KioskIdentifyService.validateInteraction`/`consumeInteractionAction` (BATCH-4.2-NOTES §9).

## 15. Operations

- **Background processing** (P4-D22): a minimal in-process scheduler runs on one instance, chosen with a `pg_try_advisory_lock` leader lock (P4-D22 option a). **Implemented in Batch 4.3B** (BATCH-4.3B-NOTES §3–§7): a session advisory lock on a dedicated connection, a 15-minute non-overlapping tick, detection, the physical-only consumer (4.3-Q5, monotonic physical generation, 4.3B-D7) and short-lived cleanup; aggregate status at `GET /attendance/jobs/status`. It drains the recompute queue (§7.4) and detects missing clock-outs and unconfirmed presence every 15 minutes, and is idempotent through `dedupe_key`. No Redis.
- **Lock isolation** (review F19): attendance capture and recomputation never take program, timetable or access-control locks. They read published state under ordinary snapshot isolation. A capture can wait only on the Person row a publication in progress has locked, bounded by that publication and measured (AT80; CONCURRENCY §3).
- **Device outage:** an offline kiosk records nothing (P4-D8). Administrators enter missed punches as MANUAL events, with reasons. The kiosk management page shows last-seen times so that outages are noticed.
- **Network interruption mid-request:** the kiosk retries with the same idempotency key. The server replays the stored result, and success is shown only after the server confirms persistence (FRONTEND §4).
- **Backup and restore:** the existing rehearsal is extended with attendance invariants: one open session per Person, append-only counts, and derivation hashes recomputable after restore.
- **Retention** (P4-D24): short-lived data has approved periods (kiosk authentication attempts 90 days, nonces 5 minutes, request keys 24 h, interaction tokens until expiry) and is purged by the job. **Attendance evidence and its audit are never deleted automatically**; their retention follows a documented IOK records and privacy policy that must be approved before production (ROADMAP §3, P4-R1). Indefinite retention is not declared as final policy.
- **Monitoring:** device health (last seen, credential age, skew), lockouts, exception backlog per program, job last-run.
