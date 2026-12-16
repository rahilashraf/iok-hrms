# Phase 4 — Attendance Policy Engine

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).**

**Implementation:** Batch 4.1 implements §2–§5 and §7 (BATCH-4.1-NOTES). §6 (recalculation) is not implemented. The rules schema accepts only approved values; session rules are optional except for TIMED policies.

## 1. Approved constraints

- **Precedence:** assignment override, then position, then department, then organization. Equal-specificity conflicts need explicit resolution, never a random choice. Historical versions are preserved (CLAUDE.md; HRMS-SPEC §4).
- **Departments do not exist** (P35), so the department level is skipped until departments are introduced (HRMS-SPEC: "DEPARTMENT applies only if departments are introduced; otherwise precedence skips it").
- **The mode** (TIMED, PRESENCE or NONE) is resolved per assignment and is independent of pay type. Schedules do not store it (Phase 3 §14.1).
- **Settings still open, with no default to be invented:** break durations, overtime, late and early matching windows, holiday rules. The engine **supports** them as configuration. The values IOK chooses are configuration, not code.

## 2. Policy content [Proposed]

A **policy** is a named, versioned set of rules. Each change creates a new immutable **revision**.

| Field                                                             | Type                                                | Notes                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                                                            | TIMED, PRESENCE, NONE                               | Required                                                                                                                                                                                                             |
| `recording_methods`                                               | set of KIOSK, MANUAL                                | KIOSK means kiosk capture is allowed. MANUAL is always available to authorized administrators.                                                                                                                       |
| `kiosk_actions`                                                   | set of CLOCK, BREAK, PRESENCE                       | Derived from the mode by default; can be narrowed                                                                                                                                                                    |
| `timed.max_session_minutes`                                       | int, 60–1440                                        | Default 960 (16 h), P4-D12. A **session rule**: read from the source P4-D29 chooses, not from each assignment                                                                                                        |
| `timed.long_session_minutes`                                      | int or null                                         | `LONG_SESSION` review threshold; a session rule (P4-D29)                                                                                                                                                             |
| `timed.grace_late_minutes`, `timed.grace_early_departure_minutes` | int or null                                         | Exception classification only (P4-D13). Never changes evidence or durations.                                                                                                                                         |
| `timed.early_arrival_counts_as`                                   | UNSCHEDULED (only value)                            | P4-D13, P4-D15: early time is never attributed automatically. Any other value needs a new Owner decision                                                                                                             |
| `rounding`                                                        | NONE (only value in Phase 4)                        | Rounding is not proposed (P4-D13)                                                                                                                                                                                    |
| `breaks.kiosk_breaks_enabled`                                     | bool                                                |                                                                                                                                                                                                                      |
| `breaks.classification`                                           | PAID or UNPAID for kiosk breaks                     | Applied **per allocation** from that allocation's revision (ARCHITECTURE §5); time allocated by a decision (4.6C) uses the target assignment's revision, and stays UNCLASSIFIED without one (OPEN-DECISIONS §0ac C4) |
| `breaks.required_rules[]`                                         | e.g. `{after_minutes: 300, min_unpaid_minutes: 30}` | Produces only `REQUIRED_BREAK_NOT_TAKEN` exceptions (P4-D14); no automatic deduction; a session rule (P4-D29)                                                                                                        |
| `presence.window_before_minutes`, `presence.window_after_minutes` | int                                                 | Default 30 / 60 (P4-D11)                                                                                                                                                                                             |
| `presence.outside_window`                                         | FLAG (only value)                                   | P4-D11: record and flag. Refusal is not approved                                                                                                                                                                     |
| `presence.unscheduled_allowed`                                    | FLAG (only value)                                   | P4-D11: always recorded and flagged                                                                                                                                                                                  |
| `presence.not_confirmed_exception`                                | bool                                                | Default true                                                                                                                                                                                                         |
| `unscheduled_timed`                                               | FLAG (only value)                                   | Approved: record and flag, never discard                                                                                                                                                                             |
| `approval.required`                                               | bool                                                | Default true for TIMED and PRESENCE                                                                                                                                                                                  |
| `approval.blocking_exception_types[]`                             | list                                                | Defaults in ARCHITECTURE §8 (P4-D16)                                                                                                                                                                                 |
| `corrections.employee_requests_enabled`                           | bool                                                | P4-D19                                                                                                                                                                                                               |

**NONE** means no kiosk actions, no expected attendance and no missing-attendance exceptions. MANUAL entry is still possible if IOK wants to record something.

## 3. Bindings and precedence [Approved: P4-D1 option b]

A **binding** attaches one policy to a **target**, for an effective date range. The policy's content on a date is the **revision effective on that date** (§5), not its latest revision (review F12):

| Target level | Target                                                                   | Status                                                                                           |
| ------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| ASSIGNMENT   | one assignment                                                           | Approved (override)                                                                              |
| POSITION     | one position                                                             | Approved                                                                                         |
| DEPARTMENT   | —                                                                        | Approved but **inactive**: no departments exist (P35). Reserved enum value; resolution skips it. |
| PROGRAM      | one program                                                              | **Approved** (P4-D1 option b), below POSITION                                                    |
| ORGANIZATION | the organization (stored as the organization id, never null, review F11) | Approved (default)                                                                               |

**Resolution order for an assignment on a date.** The Owner approved option (b) on 2026-11-18; (a) and (c) are kept as the record of the alternatives:

- **(a) No program level** (strict approved chain): ASSIGNMENT → POSITION → ORGANIZATION.
- **(b) Approved:** ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION (DEPARTMENT is skipped while inactive; where it would sit relative to PROGRAM, if departments are introduced, is a future Owner decision). "Teacher" or "Imam" decides the mode wherever they work, and a program supplies defaults (for example Weekend School windows) for positions without their own binding. This keeps the approved order (position before the broader default) and adds program only as a broader default below position.
- **(c)** ASSIGNMENT → PROGRAM → POSITION → ORGANIZATION. Program rules would override position rules, so an "Imam" policy would be overridden by a "Masjid" program policy. More surprising, and it contradicts "position before department" by analogy.

**A consequence of whole-policy resolution for option (b)** (review F12): because the most specific binding wins entirely (§4), a POSITION binding hides every PROGRAM default for that position, including program-specific windows. For example, if "Teacher" has a POSITION binding, a Weekend School PROGRAM binding never applies to a Weekend School teacher; a different Weekend School rule needs an ASSIGNMENT override or a dedicated position. The Owner approved (b) with this consequence: program-specific exceptions use ASSIGNMENT overrides, and no field-level merging is implemented (P4-D1).

**Combined position-and-program targets** (for example "Teacher in Weekend School") are **not** proposed. Use assignment overrides, or a dedicated position.

**Equal-specificity conflicts** are prevented structurally:

- at most one binding per (level, target) can be effective on a date, enforced by a database exclusion constraint on `(level, target_id, daterange)`;
- binding changes are **append-only revisions** of a stable `binding_key`, with a contiguity trigger (DATA-MODEL §9);
- overlapping bindings for the same target are refused with `409 POLICY_BINDING_CONFLICT`.

So "two position policies for one assignment" cannot happen, because an assignment has exactly one position, one program and one organization. Nothing is resolved at random.

**There must always be an ORGANIZATION binding.** It is created in the first configuration step, and resolution refuses with `POLICY_UNRESOLVED` if none exists. Batch 4.1 does not invent its values: IOK chooses the default mode in an onboarding step.

## 4. Field-level merge or whole policy? [Proposed]

**Whole-policy resolution:** the most specific effective binding wins entirely. Fields are not merged across levels.

- **Rationale:** merged fields make the effective rule hard to explain and to reproduce.
- **Convenience:** an administrator creates a policy by **copying** another and editing it, and the UI shows the effective resolution with its source level (FRONTEND-AND-UX §2, item 7).

## 5. Revisions, history and reproducibility

- `attendance_policy_revisions` rows are immutable (trigger). Editing a policy creates revision n+1 with an `effective_from` date. The previous revision's effective range closes at the day before. The revision chain is gap-free.
- **The policy in force** for an assignment on date D is the revision of the winning binding's policy whose effective range contains D.
- **Snapshots:** every derived record (sessions for their date, confirmations, allocations, exceptions, day summaries) stores the `policy_revision_id` used. An approval stores the derivation hash, which includes these ids. Historical attendance is therefore reproducible: re-running the derivation with the stored revisions yields the same hash (AT33).
- **No retroactive application:** a new revision's or binding's `effective_from` must be **after today** (organization-local, review F11), because today may already have evidence. A change effective today or earlier goes through **recalculation** (§6), the only way to create a revision effective on or before recorded attendance (enforced by the database from Batch 4.6B PR-2).
- **Session rules** (P4-D29): the settings marked as session rules in §2 apply to a whole physical session, which may span assignments with different policies. They come from one source per session, recorded on the session: the ORGANIZATION policy revision in force at the session start (approved).

## 6. Recalculation procedure (for past dates) [Implemented: Batch 4.6B PR-2, D-1]

Only with `attendance.policies.manage` at ORGANIZATION scope (MFA), plus a reason. Contract: API-CONTRACTS §10.1; record: BATCH-4.6B-PR2-NOTES.

**Constraints (D-1):** the next revision of an ACTIVE policy that has no later revision; effective at most 62 days back and no later than today; after the latest revision's start; the same attendance mode (Owner decision, OPEN-DECISIONS §0ac: a retroactive recalculation cannot change TIMED, PRESENCE or NONE); session rules unchanged (sessions keep the ORGANIZATION session rules they started with, P4-D29); at most 500 affected Person-days (provisional); evidence untouched; bindings stay prospective.

1. **Preview:** a dry-run derivation of every affected Person-day with the proposed revision, inserted inside a savepoint that is rolled back. Returns counts: Person-days requested and changed, assignment-days changed, approvals that would be invalidated, exceptions raised and superseded. Issues a 15-minute token bound to the actor, the proposal, the organization date, the counts and a fingerprint of everything they depend on.
2. **Commit:** the token is re-verified against a fresh fingerprint under the policy row lock and the exclusive policy fence; any difference refuses the whole commit (`RECALCULATION_PREVIEW_STALE`). Then, in **one transaction**: the revision, the recompute requests for the affected Person-days (the existing policy producer, which must request exactly the fingerprinted set), the immutable recalculation record and its Person-days, the policy version and the audit rows. Idempotent per `Idempotency-Key`; a second commit of the same preview is a version conflict.
3. **Re-derivation:** the existing consumer re-derives each day. A changed assignment-day hash invalidates its APPROVED or REJECTED decision (AI16; never silently re-approved). The record reports how many requested Person-days are still pending.

**Database backstop:** a revision effective on or before any recorded attendance event needs a recalculation record created in the same transaction (deferred check); the record must belong to the latest revision, created in its transaction, with unchanged session rules; records are immutable. The 62-day bound against the real date, ORGANIZATION authority and the token are API-only (B13-5).

## 7. Resolution API (internal)

```
resolvePolicy(assignmentId, localDate) -> { revisionId, policyId, level, targetId }
resolveForPerson(personId, dateRange) -> Map<(assignmentId, date), resolution>
```

- Pure SQL over bindings, revisions and the assignment's position and program. It uses the cached organization time zone and is stable inside one transaction.
- Results are cacheable per request only, never across requests, so a new revision applies immediately.

### 7.1 Historical assignment context (Batch 4.1A; Owner decisions H1–H3)

- The POSITION and PROGRAM levels use the assignment's position and program **on the requested date**, read from `assignment_context_history` (effective instant intervals written at the authoritative transition instant), never the current values.
- A date touched by **two contexts** (a transition during the day) is ambiguous for date-only resolution: `409 POLICY_CONTEXT_UNRELIABLE`, cause `ASSIGNMENT_CONTEXT_CHANGED` (H2). A transition exactly at local midnight leaves both days unambiguous.
- A date with any **unknown** (legacy, unprovable) interval: `POLICY_CONTEXT_UNRELIABLE`, cause `ASSIGNMENT_CONTEXT_UNRECORDED`.
- An ASSIGNMENT binding still resolves without context; authorization is checked first and is never bypassed by it.
- Internal instant contract for later batches: `contextAt(assignmentId, instant)` → `KNOWN {positionId, programId, provenance}` or `UNKNOWN`.

Design: BATCH-4.1A-ARCHITECTURE.md §5.4.

## 8. Examples

| Assignment                                                      | Bindings in force                                                               | Result                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Teacher, Islamic School                                         | ORG: TIMED (default); POSITION Teacher: TIMED, breaks UNPAID                    | Teacher policy                                        |
| Imam, Masjid                                                    | POSITION Imam: PRESENCE, window 30/60                                           | Imam policy                                           |
| Imam's second assignment: Administrator, Administration program | POSITION Administrator: TIMED                                                   | TIMED: office session and Salah confirmations coexist |
| Teacher with a special arrangement                              | ASSIGNMENT override: TIMED with a different late grace and break classification | Override                                              |
| Volunteer helper, Weekend School (Phase 5)                      | PROGRAM Weekend School: TIMED (P4-D1 b)                                         | Program default                                       |
