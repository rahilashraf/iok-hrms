# Batch 4.6-min — Design checkpoint (Owner decisions required before implementation)

- **Status:** design only. No application code, no migration and no pull request were produced.
- **Baseline:** `main` `8b9c4a5` (rahilashraf/iok-hrms#49 merged), verified 2026-12-06.
- **Authorization:** the Owner's 4.6-min authorization of 2026-12-06. It requires this checkpoint, and a stop for separate approval where a decision adds permissions or changes approved security semantics. It also requires a stop at any unresolved mandatory product or security decision.
- **Sources:**
  - API-CONTRACTS §5, §7, §8;
  - PERMISSIONS-AND-SCOPES §2–§4;
  - ARCHITECTURE §3, §8, §9;
  - DATA-MODEL §3, §7;
  - OPEN-DECISIONS P4-D16–D19, D28, D31, 4.3B-D1/D2/D4, §0k, §0m;
  - TEST-AND-ACCEPTANCE-PLAN;
  - the code and migrations on `main`.

## 0. Summary

| #   | Item                                                                                                                               | Outcome                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | **Event correction and void have no physical-layer support.** Implementing them changes approved capture-path database invariants. | **Blocker.** It needs an Owner design decision (§2). It also blocks correction-request **acceptance**, because accepting appends correction events. |
| D1  | Person-level exception ownership for resolution                                                                                    | Proposal in §3. **No new permission.** It is stricter than the documented wording, so the Owner must confirm it.                                    |
| D2  | Exception list visibility for scoped readers                                                                                       | Proposal in §3.4. It follows OD-4 and is evaluated with the 4.5B-2 coverage rule.                                                                   |
| D3  | Self-review of one's own exceptions                                                                                                | It is not covered by any SoD rule today. The proposal refuses it (a **new separation-of-duties rule**), so the Owner must approve it.               |
| D4  | Contract gaps (detail endpoint, `proposed` schema, error codes, audit actions)                                                     | Proposed additions in §5. Owner approval is needed because they extend approved contracts.                                                          |
| D5  | Correction-request kinds that 4.6-min cannot apply (`WRONG_ASSIGNMENT`, `OTHER`)                                                   | Proposal in §4. These kinds can be submitted and rejected; acceptance is deferred.                                                                  |

**Recommendation:** decide B1 first, because it determines most of the batch. D1–D5 can be decided together with it.

**What can be built once D1–D5 are approved, independent of B1:**

- the exception list, detail, resolve and dismiss without `linkOccurrenceId` or `allocateToAssignmentId`, reopen and bulk dismiss;
- the correction-request table, with create, withdraw, list and reject;
- separation of duties for all of these.

## 1. Verified current state (`main` `8b9c4a5`)

- **Not yet built:**
  - no exception, correction, correction-request or approval endpoints;
  - no `attendance_correction_requests` table.
- **Already in place:**
  - the `attendance_events` columns `supersedes_event_id`, `corrected_occurred_at` and `void_scope`;
  - the event check constraints, and the unique chain-head index (AI12).
- **Nothing reads correction or void events.** No code path interprets CORRECTION or VOID:
  - capture;
  - manual entry;
  - detection;
  - the physical day;
  - derivation inputs;
  - presence reconciliation;
  - the day reads.

  Each of them reads `timed_sessions` and `session_breaks`, or raw event instants, directly.

- **`timed_session_guard` (4.3A)** keeps sessions fixed to their raw evidence:
  - "a session's start and rules never change";
  - a session starts at a `CLOCK_IN` event whose `occurred_at = start_at`;
  - it closes at a `CLOCK_OUT` event whose `occurred_at = end_at`;
  - a CLOSED session changes only to VOID.
- **The chronology checks use raw instants.** Capture and manual entry compute "latest physical evidence" as `max(occurred_at)` of raw clock and break events. A voided event would still count.
- **`attendance_exception_guard`:**
  - allows OPEN → RESOLVED/DISMISSED/SUPERSEDED and RESOLVED/DISMISSED → OPEN;
  - only the derivation supersedes, and only for its own types or PRESENCE_NOT_CONFIRMED;
  - the resolution columns must be set exactly when the status is RESOLVED or DISMISSED, so a reopen must clear them.
- **Ownership on `main`.** `owner_program_id` is NULL for every physical exception: MISSING_CLOCK_IN, MISSING_CLOCK_OUT, BREAK_END_MISSING, LONG_SESSION and NETWORK_UNEXPECTED. It is also NULL for:
  - UNSCHEDULED_ATTENDANCE and REQUIRED_BREAK_NOT_TAKEN (derive.ts:510, :562);
  - presence exceptions with unknown attribution.

  Assignment-related derivation and presence exceptions carry the program.

- **The precedent rule is already approved and implemented.** Manual entry (`authorizeDates`, 4.3B) requires `attendance.manage` covering **every assignment in effect on every affected date**, using the historical PROGRAM or supervision-on-date rule, or ORGANIZATION scope.
  - A date with no assignment needs ORGANIZATION scope.
  - No coverage at all gives 404; partial coverage gives 403.
  - PIN administration (4.2) uses the same "every assignment" rule.

## 2. B1 — Event correction and void (blocker)

**Problem.** API-CONTRACTS §5 and ARCHITECTURE §3.2a define corrections as append-only chain events whose effect comes from a canonical replay. That replay was never built. Sessions and breaks are stateful rows that the database fixes to raw events. For a correction or void to change attendance, sessions and breaks must be rebuilt from the effective chain. That requires:

1. **Changing the 4.3A guards.** A session must be able to start or end at a chain-head CORRECTION. A replacement session must be able to take the place of a VOID one. These are approved database invariants (AI3, the session guard).
2. **Effective-time chronology** in capture and manual entry. This is the kiosk capture path under the Person lock, so §0n requires a paired performance report.
3. **A supersession reason** for exceptions tied to the replaced session, for example `MISSING_CLOCK_OUT` keyed by session and horizon. This is a CHECK-constraint and guard change, because only the derivation may supersede today.
4. **New Owner rules** for cases the documents do not settle:
   - correcting a live OPEN session;
   - voiding a CLOCK_OUT, which leaves the session end unknown;
   - voiding a CLOCK_IN that has a later CLOCK_OUT, which becomes an orphan;
   - a correction that would overlap another session, or move evidence across a local date or out of an assignment's dates;
   - the horizon of a session whose start moves.

Choosing these rules is a decision about attendance and payroll evidence. It must not be invented during implementation (CLAUDE.md).

**Options**

| Option                                                        | What it is                                                                                                                                                                                                                                      | Cost and risk                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **(a) Full canonical replay** (ARCHITECTURE §3.2a as written) | Rebuild all of the Person's sessions and breaks from effective chains whenever a correction is made.                                                                                                                                            | The largest change. It touches capture, manual entry, detection, derivation inputs, presence and reads, and needs the performance comparison. Most faithful to the architecture.                                                |
| **(b) Bounded session supersession** (recommended)            | See the rules listed below this table.                                                                                                                                                                                                          | It changes the 4.3A guards narrowly, through a migration. Chronology in capture and manual entry moves to effective instants, which needs a paired performance report (§0n). Several new 409 codes. Medium size, and contained. |
| **(c) Defer**                                                 | Move correct and void, and correction-request acceptance, to 4.6B. 4.6-min ships exceptions plus correction-request submit, withdraw, list and reject. Missed punches keep using 4.3B manual entry, which works only after the latest evidence. | No change to the capture path. Employees can submit requests, but none can be applied until 4.6B.                                                                                                                               |

Option (b) works as follows:

- **Targets:** only physical chain heads (`CLOCK_IN`, `CLOCK_OUT`, `BREAK_START`, `BREAK_END`) of a **CLOSED or UNRESOLVED** session.
- **An OPEN session is not correctable.** The response is `409 ATTENDANCE_SESSION_OPEN`.
- **The replacement session:**
  - the affected session becomes VOID;
  - one replacement session, with its breaks, is inserted from the effective chain;
  - it keeps the original session rules, and its horizon is recomputed from them.
- **Refused with a 409 and nothing written:** a result that would overlap another session, change the session's local date, or fall outside the assignment's dates.
- **Voids:**
  - voiding a CLOCK_IN voids the whole session; its CLOCK_OUT then raises `MISSING_CLOCK_IN`;
  - voiding a CLOCK_OUT makes the replacement UNRESOLVED, with a SYSTEM marker, and raises `MISSING_CLOCK_OUT`. **Superseded by B-3** (BATCH-4.6MIN-B-DESIGN.md, design branch): refused in Batch B (`409 VOID_NOT_SUPPORTED`); revisit in 4.6B.
- **Exceptions of the replaced session** are SUPERSEDED with a new reason, `EVIDENCE_CORRECTED`.
- **Recompute** runs for every old and new date.
- **Corrections of PRESENCE_CONFIRM** and `linkOccurrenceId` are deferred.

**Recommendation:** (b), with the Owner approving its listed rules. If the January timeline cannot absorb a change to the capture path, choose (c).

**Dependency report (as instructed).** Correction-request **accept** appends the correction events as the decider (API-CONTRACTS §8). A missing punch before later evidence is also a correction (4.3B-D4). Accept is therefore blocked by B1 under any option. I have not implemented any part of B1.

## 3. D1/D2 — Person-level exception ownership and authorization (mandatory checkpoint)

### 3.1 Definitions

- **Exception dates `D(x)`:**
  - the exception's `local_date`;
  - plus every organization-local date spanned by its subject session, from `start_at` to `coalesce(end_at, horizon_at)`;
  - for an event or break subject, the event's own date.
- **Affected assignments `A(x)`:**
  - **assignment-owned exception** (`owner_program_id` set): the Person's assignments in effect on `local_date` whose historical program on that date is `owner_program_id`;
  - **Person-level exception** (`owner_program_id` NULL): **every** assignment of the Person (any engagement type or attendance mode) in effect on **any** date in `D(x)`.
- **Coverage of a pair `(a, d)`, using current grants with historical facts:**
  - ORGANIZATION scope;
  - or PROGRAM scope through the assignment's program **on `d`** from context history. A transfer day or unknown legacy context is never covered (Batch 4.1A S4);
  - or ASSIGNED_PEOPLE through supervision **in force on `d`** (P4-D17, OD-2).

  An ASSIGNMENT-level policy binding never widens access.

### 3.2 Proposed rules

| Operation                                            | Rule                                                                                                                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Resolve or dismiss an assignment-owned exception     | `attendance.manage` covering every `(a, d)` with `a ∈ A(x)`, `d = local_date`, or ORGANIZATION scope                                                                                 |
| Resolve or dismiss a Person-level exception (**D1**) | `attendance.manage` covering **every** `(a, d)` for `a ∈ A(x)` and `d ∈ D(x)`, or ORGANIZATION scope. If any `d ∈ D(x)` has no assignment in effect, ORGANIZATION scope is required. |
| Reopen                                               | `attendance.reopen` at ORGANIZATION scope (P4-D18; the catalogue restricts it to ORG)                                                                                                |
| Bulk dismiss                                         | The single-item rule, applied to each item independently; ≤ 100 ids; per-item results                                                                                                |
| All operations                                       | The protected-Person rule (§3.5), the self rule (§3.6) and the refusal rule (§3.7)                                                                                                   |

**Why this is the narrowest consistent model**

- It is the **same rule already approved and implemented for Person-level manual entry** (4.3B `authorizeDates`) and for PIN administration (4.2). An actor may resolve exactly when they could also correct the underlying evidence.
- It is **stricter than the wording** in PERMISSIONS-AND-SCOPES §3, "every program in which the Person has a TIMED assignment that day".
  - Under D1, a School manager cannot resolve a dual-program teacher's `MISSING_CLOCK_OUT` if the teacher also holds a PRESENCE-only Imam assignment that day. ORGANIZATION scope is needed instead.
  - Anyone authorized under D1 is also authorized under the documented wording. The reverse does not hold.
- It adds no permission and no scope, and never widens access.

**Owner confirmation requested:** D1 (all assignments in effect), or the documented alternative "every **TIMED** assignment that day". The alternative is wider: managers of non-TIMED assignments are no longer required.

### 3.3 Cross-program and Person-level cases

| Case                                                         | Outcome under D1                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Person in School only; School PROGRAM manager                | May resolve the Person-level exception                                                                                       |
| Person in School and Hifdh, overlapping; School-only manager | 403 for a Person-level exception (it is visible, but coverage is incomplete). May resolve School-owned exceptions. **AT77.** |
| Same Person; manager with PROGRAM grants for both programs   | May resolve                                                                                                                  |
| Transfer during the day, or unknown legacy context on `d`    | Not covered by any PROGRAM grant; needs ORGANIZATION scope (fail closed)                                                     |
| Overnight session spanning two dates                         | Coverage is needed on both dates                                                                                             |
| Assignment ended after the date                              | Still covered on `d` (finding 12)                                                                                            |
| Supervisor appointed after `d`, or ended before `d`          | Not covered (OD-2)                                                                                                           |
| No assignment in effect on `d` (orphan or unscheduled time)  | ORGANIZATION scope only                                                                                                      |
| Volunteer assignment among `A(x)`                            | It counts like any other assignment. P4-D32 governs approvals, not exception resolution.                                     |

### 3.4 D2 — Reads: list and detail

- **ORGANIZATION readers** (`attendance.read` ORG): every exception, with full details.
- **SCOPED readers** (PROGRAM or ASSIGNED_PEOPLE, all of them CLIPPED, OD-3):
  - **Assignment-owned exceptions:** visible with details when every `a ∈ A(x)` on `local_date` is covered. Times are clipped as in the 4.5B-2 day view.
  - **Person-level exceptions:**
    - OD-4 types (NETWORK_UNEXPECTED, UNSCHEDULED_PRESENCE, UNSCHEDULED_ATTENDANCE, AMBIGUOUS_ALLOCATION) are **never** shown;
    - other session-linked types are shown **minimally** (type, severity, status, date, Person and version; no times, no `details`). The condition is that the subject session intersects an allocation of an assignment the reader covers. This reuses the 4.5B-2 `loadPairs` and allocation predicate.
  - **Requests for a hidden exception** (detail, resolve or reopen by id) return 404, the same as a missing id.
- **Approval-safety (§0m):** any future check uses the complete internal state, never this view. No approval code is in 4.6-min.
- **List bounds:** `from` and `to` are required, ≤ 31 days. SCOPED readers must give `programId`. Results are paged.

### 3.5 Protected Persons

- Every exception and correction-request read or write about an age-protected Person needs `workforce.read_minors` **in the same scope** as the attendance permission used (existing `minorOkSql`).
- Otherwise the response is 404, the same as a missing or unreachable Person.
- **List queries filter out these rows inside SQL.** Neither counts nor paging may reveal them.
- **Correction requests from a protected Person:** deciders also need `workforce.read_minors`.

### 3.6 D3 — Self-review (new SoD rule; Owner approval required)

- **The gap.** PERMISSIONS §4 refuses self-entry, self-approval and self-acceptance, but says nothing about **resolving, dismissing or reopening an exception on one's own attendance**. An administrator could dismiss their own `MISSING_CLOCK_OUT` or `NETWORK_UNEXPECTED`.
- **Proposal:** refuse with `403 SELF_ENTRY` (an existing code), with no override, for any actor whose linked Person is the subject. This includes ORGANIZATION scope and the Owner.
- **Status:** this is a new separation-of-duties rule, so I will not implement it without approval.

### 3.7 Refusal rule (no disclosure)

The checks run in this order:

1. no `attendance.manage` reach at all: 403, before any lookup (existing `assertReaches`);
2. the id is invalid, missing, belongs to another organization, is a hidden type, concerns a protected Person without `workforce.read_minors`, or the caller covers none of `A(x)`: an **identical** 404;
3. the exception is visible to the caller but their coverage is incomplete: 403 FORBIDDEN, audited `access.denied` (manual-entry precedent);
4. a version mismatch: `409 CONFLICT`;
5. the status does not allow the transition: `409 EXCEPTION_STATE`.

Error bodies carry no times, programs or other Persons.

### 3.8 Concurrency and audit

- **Concurrency:**
  - each write runs under `AccessMutations.run` with the shared lock, then takes the Person row (`FOR NO KEY UPDATE`), the same lock the derivation consumer and capture hold;
  - authorization is re-evaluated in that transaction;
  - the version is compared and incremented;
  - a resolution racing a derivation supersession has one winner, and the other gets 409.
- **Audit:** `attendance.exception.resolved`, `.dismissed` and `.reopened`, with the reason, the previous status and the version.
  - A reopen clears the resolution columns, as the database check requires. The audit row therefore keeps the previous resolver, reason and time, so no history is lost.
- **Resolve request fields:**
  - `linkOccurrenceId` (a presence correction, which depends on B1) and `allocateToAssignmentId` (AT85, 4.6B) are refused with `400 VALIDATION_FAILED` ("not available yet");
  - `RESOLVED` without one of them means "addressed by other evidence", with a reason.

## 4. Correction requests

- **Table:** `attendance_correction_requests`, as in DATA-MODEL §7:
  - id, person_id, requested_by_user_id, local_date, kind, proposed (jsonb, schema-validated, ≤ 2 KB), reason, status, decided_by_id, decision_reason, decided_at, result_event_id, version and timestamps.
- **Guards:**
  - **database triggers:**
    - no delete;
    - transitions only SUBMITTED → ACCEPTED, REJECTED or WITHDRAWN;
    - no change to the request's content;
    - `decided_by_id` ≠ the requester's user;
    - the decider's linked Person ≠ `person_id`;
    - WITHDRAWN only by the requester;
  - **CHECK constraints** on the decision columns;
  - **index** `(status, local_date)` and `(person_id, local_date)`.
- **Create (SELF):**
  - requires a web account linked to the Person, and the SELF `attendance.read` grant already used by `/me/attendance/day`;
  - `localDate` is in the past or today, and on a date with an assignment in effect;
  - reason 5–500 characters;
  - Idempotency-Key;
  - at most 10 SUBMITTED requests per Person (anti-abuse; **Owner to confirm the number**).
- **Proposed `kind` and `proposed` shapes (D4/D5):**
  - `MISSING_PUNCH {type: CLOCK_IN|CLOCK_OUT|BREAK_START|BREAK_END, occurredAt}` (explicit offset);
  - `WRONG_TIME {eventId (own chain head), correctedOccurredAt}`;
  - `WRONG_ASSIGNMENT {eventId?, assignmentId}` and `OTHER {}`. **D5:** these can be submitted and rejected, but accepting them is refused with `409 CORRECTION_NOT_APPLICABLE` until allocation decisions (4.6B) exist. An administrator handles the substance separately.
- **Withdraw (SELF):** the requester only, while SUBMITTED; with the version.
- **List** (`attendance.manage`):
  - ORGANIZATION scope sees all;
  - SCOPED managers see only requests where they cover **every** assignment in effect on `localDate` (the D1 rule). The employee's proposed times may describe another program's time, so a partial manager sees nothing;
  - protected Persons are filtered in SQL.
- **Reject:** the decider's Person ≠ the requester (`403 SELF_APPROVAL`; no override, including for ORGANIZATION scope and the Owner); the D1 coverage rule; a reason; the version; audit `attendance.correction_request.rejected`.
- **Accept:** blocked by B1 (§2).

## 5. Contract additions requiring approval (D4)

1. `GET /attendance/exceptions/:id`: the Owner's scope names "authorized detail access", but API-CONTRACTS has no detail route. Authorization as in §3.4.
2. Error codes:
   - `409 EXCEPTION_STATE`;
   - `409 CORRECTION_REQUEST_STATE`;
   - `409 CORRECTION_NOT_APPLICABLE`;
   - `422 CORRECTION_REQUEST_LIMIT` (or 409);
   - and, for B1(b), `409 ATTENDANCE_SESSION_OPEN` and `409 CORRECTION_CONFLICT`.
3. Audit actions:
   - `attendance.exception.{resolved,dismissed,reopened}`;
   - `attendance.correction_request.{submitted,withdrawn,rejected,accepted}`;
   - for B1, `attendance.event.corrected` and `attendance.event.voided`, which are already named in API-CONTRACTS §5.
4. Response shapes for the list, detail, resolve and bulk-dismiss results, and the correction-request resource, in `packages/contracts`.
5. `superseded_reason` `EVIDENCE_CORRECTED` (B1(b) only).

## 6. Required negative security tests (for whichever scope is approved)

- **Tenant and isolation:**
  - an id from another organization;
  - a random UUID;
  - a malformed id;
  - a hidden type;
  - a protected Person without `workforce.read_minors`.

  All give an identical 404 body and status, and write nothing.

- **Coverage:**
  - AT77 (single-program manager versus a shared Person-level exception: 403, nothing changed);
  - ended assignment, still covered;
  - transfer day;
  - unknown legacy context;
  - supervisor appointed after `d`;
  - supervision ended before `d`;
  - an overnight session needing both dates;
  - an unassigned date needing ORGANIZATION scope;
  - a grant revoked between listing and resolving (re-checked under the lock).
- **Self:**
  - SELF_ENTRY on resolve, dismiss and reopen of one's own exception (if D3 is approved);
  - a correction-request decision by the requester's own user or Person: 403 with no override, for ORGANIZATION scope and the Owner;
  - withdrawal by anyone other than the requester: 404.
- **Database guard tests:**
  - updating the content of an exception or correction request;
  - a forbidden transition;
  - a self-decision inserted directly;
  - a delete or truncate.
- **Concurrency (barrier, both orders):**
  - resolve versus derivation supersession;
  - resolve versus resolve;
  - resolve versus reopen;
  - withdraw versus reject;
  - bulk dismiss versus single resolve.

  Each has exactly one winner, and the loser gets 409.

- **Audit integrity:**
  - one audit row per successful write, with the actor, the reason, and the previous and new status;
  - no audit row and no change on refusal (only `access.denied` where specified);
  - reopen keeps the previous resolution in the audit row.
- **Reads and disclosure:**
  - OD-4 types never listed for SCOPED readers;
  - minimal Person-level rows contain no times or `details`;
  - list counts and paging do not reveal filtered rows.
- **Validation:**
  - reason length;
  - `linkOccurrenceId` and `allocateToAssignmentId` refused;
  - bulk dismiss over 100 ids;
  - a duplicate id within the bulk request.
- **AT55 and AT78:** dismissed exceptions are not re-raised on re-derivation with the same inputs, and a changed input raises a new one.

## 7. Acceptance mapping for 4.6-min

| Row                                   | Status after the decisions                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| AT55 exception lifecycle, AT78 dedupe | Deliverable once D1–D4 are approved                                                                   |
| AT77 Person-level correction scope    | The exception part is deliverable. The event-correction part depends on B1.                           |
| AT34 manual correction                | B1                                                                                                    |
| AT35 correction request               | Submit, withdraw, reject and self-decision refusal are deliverable. Accept depends on B1.             |
| AT38                                  | SELF_ENTRY parts are deliverable. Self-approval and the D28 part are approvals (4.6B).                |
| AT86 separation override              | Approvals (4.6B). Not deliverable in 4.6-min.                                                         |
| AT42 (API)                            | The protected-Person rules in §3.5                                                                    |
| AT56 and AT58                         | Already satisfied by 4.5A (exception-only; grace affects classification only). Regression tests only. |

**Separation-of-duties acceptance gate.** The 4.6-min tests can be made green: no self-decision on correction requests; SELF_ENTRY on correct and void and, if D3 is approved, on exception review; the database guards.

**AT38 and AT86 cannot pass without approvals,** which the Owner deferred. I will report them as deferred, not as passed.

## 8. Decisions requested

1. **B1:** option (a), (b) with its listed rules, or (c).
2. **D1:** every assignment in effect (recommended), or every TIMED assignment.
3. **D2:** the read rules in §3.4.
4. **D3:** refuse self-review of exceptions (`403 SELF_ENTRY`, no override).
5. **D4:** the contract additions in §5.
6. **D5:** `WRONG_ASSIGNMENT` and `OTHER` can be submitted and rejected only; plus the SUBMITTED-request limit.
7. **Delivery:** approve the independent part (exceptions and correction requests without accept) as a first PR while B1 is decided, or wait and ship 4.6-min as one PR.
