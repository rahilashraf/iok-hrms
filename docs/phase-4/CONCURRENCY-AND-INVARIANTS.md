# Phase 4 — Concurrency, Idempotency and Invariants

**Status: PROPOSED for Owner review.**

## 1. Principles

- **One lock per Person, not per organization.** Attendance mutations serialize on the subject Person. The organization-wide access-control lock is taken (shared) only by administrative paths that change state other users rely on, matching Phase 3 scheduling writes. The kiosk capture path does not take it.
- **The same lock order everywhere,** consistent with Phase 3 publication (access lock, then idempotency, then Persons ascending, then the rest).
- **Database constraints are the final guard;** application locks give clean errors and deterministic outcomes.

## 2. Invariants

| ID   | Invariant                                                                                         | Database                                          | API                                      |
| ---- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------- |
| AI1  | Attendance evidence is never updated or deleted                                                   | Trigger                                           | Corrections are new events               |
| AI2  | At most one OPEN timed session per Person                                                         | Partial unique index                              | State machine (`409 ALREADY_CLOCKED_IN`) |
| AI3  | A Person's non-void sessions never overlap                                                        | Exclusion constraint                              | Manual entries validated before insert   |
| AI4  | At most one open break per session; breaks lie inside their session and never overlap             | Partial unique index, exclusion, trigger          |                                          |
| AI5  | At most one live presence confirmation per (Person, occurrence)                                   | Partial unique index                              | `409 ALREADY_CONFIRMED`                  |
| AI6  | An idempotency key in a scope is used once                                                        | Primary key                                       | Replay                                   |
| AI7  | At most one effective policy binding per (level, target, date)                                    | Exclusion constraint                              | `409 POLICY_BINDING_CONFLICT`            |
| AI8  | Policy revisions are immutable; ranges are contiguous                                             | Trigger and exclusion                             |                                          |
| AI9  | At most one OPEN exception per dedupe key                                                         | Partial unique index                              | Upsert                                   |
| AI10 | One current approval per (Person, date, assignment); every state change appended to history       | Unique key and append-only history                | Hash binding                             |
| AI11 | KIOSK ⇒ device_id; MANUAL, CORRECTION, VOID ⇒ actor and reason                                    | CHECK                                             | Validation                               |
| AI12 | A CORRECTION or VOID supersedes an event of the same Person, and a VOID is never superseded twice | Trigger                                           |                                          |
| AI13 | A presence confirmation references the occurrence's **published** revision at capture             | API (published-only read under the Person lock)   |                                          |
| AI14 | Allocations never target another Person's occurrence (Phase 3 R1.3), and never UNCOVERED segments | API derivation                                    |                                          |
| AI15 | Unique worked minutes ≤ physical minutes; attributed minutes per assignment ≤ physical minutes    | Derivation assertion (tests and a periodic check) |                                          |
| AI16 | An approval's stored hash equals the current derivation hash while APPROVED                       | Trigger on recomputation sets INVALIDATED         |                                          |
| AI17 | Kiosk requests are accepted only from ACTIVE devices with a valid signature and an unused nonce   | Device row `FOR SHARE`; nonce primary key         |                                          |
| AI18 | No kiosk interaction token authorizes anything except the kiosk action routes                     | API guard                                         |                                          |

**A periodic invariant view,** `attendance_invariant_violations` (as the Phase 3 F8(3) pattern), checks AI2–AI5, AI10 and AI15. It must be empty after the stress tests and after backup restore.

## 3. Lock order [Proposed]

```
(1) access-control lock          SHARED — administrative paths only (not kiosk capture)
(2) idempotency (scope, key)     advisory xact lock, as in IdempotencyService
(3) kiosk_devices row            FOR SHARE (kiosk paths; revocation takes FOR UPDATE)
(4) persons rows                 FOR UPDATE, ascending id   ← the attendance serialization point
(5) attendance_identities row    FOR UPDATE (PIN verification and lockout)
(6) timed_sessions / breaks / confirmations of the Person
(7) attendance_days / allocations / exceptions / approvals of the Person-days
```

**Why persons `FOR UPDATE`:**

- Phase 3 publication already locks the affected Persons `FOR UPDATE` in ascending order before duties.
- Using the same row lock means a presence confirmation and a publication affecting the same Person are strictly serialized:
  - either the confirmation sees the old published revision, and the publication's later recomputation raises `SCHEDULE_CHANGED_AFTER_CAPTURE`;
  - or it sees the new one.
- It also avoids an extra advisory-lock class.
- Attendance work per Person is small (milliseconds), so publication latency is unaffected beyond the existing Person lock.

**Recalculation and publication-triggered recomputation** run per Person-day after the publication commits, as a follow-up step in the same request or a job (P4-D20, P4-D22), never inside the publication's long transaction. This keeps the Phase 3 publish budget (≤ 5 s per program month) unaffected.

## 4. Deterministic race handling

| #    | Race                                                          | Outcome                                                                                                                                                                                                                                                                                                                                                        | Deterministic test                                                                                                                       |
| ---- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 4.1  | Two kiosks submit clock-in for one Person simultaneously      | Serialized at (4). The first commits OPEN; the second sees OPEN and gets `409 ALREADY_CLOCKED_IN` with the session. AI2 backs this.                                                                                                                                                                                                                            | Barrier: hold the Person row lock from a test connection, release both, assert one event and one session (as Phase 3 lock-barrier tests) |
| 4.2  | Clock-out races break-start                                   | Serialized at (4). Either the break starts and the clock-out then closes it (`BREAK_END_MISSING`), or the clock-out closes the session and the break gets `409 NOT_CLOCKED_IN`.                                                                                                                                                                                | Barrier, both orders                                                                                                                     |
| 4.3  | Duplicate network submission (same key)                       | The second waits on (2), then replays the stored response with `Idempotency-Replayed: true`. The same key with a different body gives `409 CONFLICT`.                                                                                                                                                                                                          | Concurrent identical requests: one event                                                                                                 |
| 4.4  | Session creation races an assignment change (end or transfer) | Assignment changes take the Person lock through Phase 2/3 paths (to be added in 4.3: Phase 2 assignment mutations lock the Person row). Capture validates eligibility under (4). Either the clock-in precedes the change, so its allocation is recomputed and the change's impact preview lists the attendance evidence, or it follows and sees the new state. | Barrier on Person lock                                                                                                                   |
| 4.5  | Presence confirmation races publication of the occurrence     | Serialized at (4) (§3)                                                                                                                                                                                                                                                                                                                                         | Barrier test with the publication holding the Person lock                                                                                |
| 4.6  | Approval races a correction                                   | Both take (4). The approval checks the hash: if the correction committed first, the approval gets `409 ATTENDANCE_CHANGED` with the new hash; if the approval was first, the correction's recomputation INVALIDATES it.                                                                                                                                        | Barrier, both orders                                                                                                                     |
| 4.7  | Kiosk revocation during capture                               | Capture holds the device row `FOR SHARE` from the start; revocation needs `FOR UPDATE`. If capture is first, revocation waits and the capture's event stands (captured before revocation). Otherwise capture gets `401 DEVICE_NOT_REGISTERED`.                                                                                                                 | Barrier                                                                                                                                  |
| 4.8  | PIN reset during verification                                 | Both lock the identity row (5). The verification either uses the old PIN and the token is bound to the old `pin_version`, so an action after the reset is refused, or it fails against the new hash.                                                                                                                                                           | Barrier                                                                                                                                  |
| 4.9  | Recalculation races a new event                               | Both take (4) per Person-day. Recalculation computes the hash after acquiring the lock, so it includes the new event or runs after it.                                                                                                                                                                                                                         | Barrier                                                                                                                                  |
| 4.10 | Two administrators correct the same event                     | Both take (4). The second's `supersedes_event_id` is validated against the current chain: the target must be the latest live event in the chain, otherwise `409 CONFLICT` with the current chain.                                                                                                                                                              | Barrier                                                                                                                                  |
| 4.11 | Detection job versus clock-out                                | Both take (4). The job re-checks OPEN and age under the lock before marking UNRESOLVED.                                                                                                                                                                                                                                                                        | Barrier                                                                                                                                  |
| 4.12 | Two jobs on two instances                                     | The leader advisory lock (P4-D22); dedupe keys make repeated runs idempotent                                                                                                                                                                                                                                                                                   | Two concurrent runs, one set of exceptions                                                                                               |

## 5. Idempotency and replay

- **Kiosk:** the `Idempotency-Key` header is required on every action. The scope is `device:<id>`; replay lasts 24 h, stored in `attendance_request_keys`.
  - A successful response is stored and replayed.
  - **Failures are not stored** (existing rule), so a retry after a transient failure re-executes. This is safe because the state machine refuses true duplicates.
- **Administrative writes:** the existing `IdempotencyService` (scope `user:<id>`), unchanged.
- **The interaction token is consumed** with the action in the same transaction. A replay of a committed request returns the stored response without consuming another token action.

## 6. Impact on scheduling

- **Attendance never locks scheduling rows for writing.** It reads published revisions and overlap authorizations.
- **The shared rows are Persons,** as in §3.
- **Measured budget to verify in 4.9:**
  - kiosk capture holds the Person lock for 15 ms or less, at p95 under the peak load in TEST-AND-ACCEPTANCE §3;
  - the publication of a program month with 400 Persons is still ≤ 5 s;
  - the S31 targets are unchanged.
