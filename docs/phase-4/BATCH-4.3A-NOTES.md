# Phase 4, Batch 4.3A — Attendance Capture Core: Notes

**Authorized:** 2026-11-22 ("Phase 4 Batch 4.3 Owner Decisions and Implementation Authorization"), Batch 4.3A only, with Owner decisions 4.3-Q1 to 4.3-Q9 and P4-D30 (OPEN-DECISIONS §0f).
**Baseline:** `main` `91a436b208d4e3b8fcfd126f24f8f55b8fea8a52` (tree `eae33cc5c8ac9b265e4f2cba73f244f665d53240`; rahilashraf/iok-hrms#43 merged).
**Branch:** `feature/phase-4-batch-4.3a-attendance-capture`.
**Verification:** BATCH-4.3A-LOCAL-VERIFICATION.md. **Reviews:** BATCH-4.3A-SECURITY-REVIEW.md.

## 1. Scope

**Delivered (backend only):**

- `POST /api/v1/kiosk/actions` — device-signed (IOK-KIOSK-V2) capture of `CLOCK_IN`, `CLOCK_OUT`, `BREAK_START`, `BREAK_END`, `RECORD_ORPHAN_CLOCK_OUT` and `START_NEW_AFTER_STALE`;
- append-only raw evidence (`attendance_events`), physical timed sessions (`timed_sessions`) with an exclusion constraint against overlap, breaks (`session_breaks`), the exception model with deduplication (`attendance_exceptions`), durable recompute requests (`attendance_recompute_requests`, **written only**), and stored idempotent responses (`attendance_request_keys`);
- the identify response now reports the Person's real physical state and offers the closing actions an open session needs (KIOSK-SECURITY §4.6);
- the attendance invariant view extended with T1–T5;
- deterministic barrier tests for the capture races, including P4-D30 (assignment changes racing capture).

**Not delivered (Batch 4.3B or later; restrictions unchanged):** manual attendance entry and the administrative event API; the missing clock-out detection job; job leadership and durable claiming; the attendance-day physical layer; the recompute queue consumer (requests are never drained or marked processed); short-lived data cleanup (request keys, expired tokens); `REQUIRED_BREAK_NOT_TAKEN` (4.3-Q4, deferred to 4.5); assignment-change and publication recompute triggers (4.3-Q9, 4.5); presence confirmations (`PRESENCE_CONFIRM` is refused by the request schema, 4.4); allocations and attendance-day derivation (4.5); corrections, approvals and payroll (4.6+); any kiosk or administration screen; the Next.js forwarder (4.7). **Batch 4.3B has not been started.**

## 2. Capture state machine

One physical session per Person at a time; every action is one transaction.

| Action                    | Requires                                                                                                                                | Writes                                                                                                                                                                                                                                                        | Refusals                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `CLOCK_IN`                | No open session; CLOCK eligibility (a TIMED kiosk policy permitting CLOCK); session rules                                               | `CLOCK_IN` event (with the ORGANIZATION session-rules revision), OPEN session with `horizon_at = start + max`, recompute request                                                                                                                              | `409 ALREADY_CLOCKED_IN` (with state), `403 ACTION_NOT_PERMITTED`, `409 SESSION_RULES_UNAVAILABLE` |
| `BREAK_START`             | Open session, strictly before its horizon, no open break, BREAK permitted                                                               | `BREAK_START` event, open break                                                                                                                                                                                                                               | `409 NOT_CLOCKED_IN`, `409 SESSION_MAX_EXCEEDED`, `409 BREAK_ALREADY_OPEN`, `403`                  |
| `BREAK_END`               | Open session and open break, within the maximum                                                                                         | `BREAK_END` event, break closed                                                                                                                                                                                                                               | `409 NOT_CLOCKED_IN`, `409 NO_OPEN_BREAK`, `409 SESSION_MAX_EXCEEDED`                              |
| `CLOCK_OUT`               | Open session, `start < now ≤ horizon`                                                                                                   | `CLOCK_OUT` event; an open break is auto-closed at the same instant with `BREAK_END_MISSING` (REVIEW); session CLOSED; `LONG_SESSION` (REVIEW) when longer than the recorded threshold; recompute requests for every local date the session touched           | `409 NOT_CLOCKED_IN`, `409 SESSION_MAX_EXCEEDED`                                                   |
| `RECORD_ORPHAN_CLOCK_OUT` | No open session; CLOCK eligibility                                                                                                      | `CLOCK_OUT` event with no session, `MISSING_CLOCK_IN` (REVIEW)                                                                                                                                                                                                | `409 ALREADY_CLOCKED_IN`, `403`                                                                    |
| `START_NEW_AFTER_STALE`   | An open **stale** session (started on an earlier local date, or past its maximum); CLOCK eligibility; session rules for the new session | `SESSION_ABANDONED` event; old session UNRESOLVED with `horizon_at = min(now, start + max)` (4.3-Q7, strictly after its start); `MISSING_CLOCK_OUT` (BLOCKS_APPROVAL, dedupe `MISSING_CLOCK_OUT:<session>:<horizon>`); then a new `CLOCK_IN` and OPEN session | `409 NO_STALE_SESSION`, `403`, `409 SESSION_RULES_UNAVAILABLE`                                     |

- **Closing never depends on current policy** (KIOSK-SECURITY §4.6, 4.3-Q3): `CLOCK_OUT` and `BREAK_END` of an open session need neither current eligibility nor current session rules; the session keeps the rules recorded at its start (`session_rules_revision_id`, `max_session_minutes`, `long_session_minutes`). An ineligible Person with an open session is identified successfully and offered only the closing actions.
- **No end is ever invented:** past its maximum a session cannot be clocked out; the employee starts a new session and the old one becomes UNRESOLVED for review (4.3B/4.6 resolve it).
- **Breaks:** no deduction and no paid/unpaid assumption is made here (4.3-Q4); a break never extends beyond its session's horizon (database guard).
- **Network flag mode:** every event captured with `ctx.networkUnexpected` gets an approval-blocking `NETWORK_UNEXPECTED` exception about that event (review F7); the evidence is kept.
- **Declared assignment** (P4-D15): optional, validated as one of the Person's own current assignments (`400 VALIDATION_FAILED` otherwise), stored on the primary event, never applied. For `CLOCK_OUT` and `BREAK_END` it need only be the Person's own ACTIVE (not cancelled) assignment, whatever its dates, so an ended assignment never blocks closing (review L5).
- **Evidence order (review M1):** the evidence instant is read after the Person lock (a request that waited never records an earlier instant than evidence committed meanwhile), and the first event of a request is refused with `409 CONFLICT` ("try again"; nothing written, no token action used, the same key may be retried) when it would not be strictly after the Person's latest event (same millisecond, or a clock step back).
- **Abandoned open break (review M3):** `START_NEW_AFTER_STALE` over a session with an open break raises `BREAK_END_MISSING` for that break; its end stays empty for review.
- **Server time only:** `occurred_at = received_at = server receipt`; `clientTime` is stored as `client_reported_at` for diagnostics only (database CHECK for KIOSK events).

## 3. Signed idempotency contract (4.3-Q2)

- `idempotencyKey` is a UUID **inside the signed JSON body** (the body hash is on signed line 4). An `Idempotency-Key` header on any kiosk route is refused with `400 BAD_REQUEST` before the database is touched.
- Scope: `device:<deviceId>`. Replay window: 24 h (`expires_at = created_at + 24 h`; database CHECK ≤ 24 h).
- Only successful committed responses (2xx) are stored; a refusal stores nothing, so a retried refusal is re-evaluated.
- The request fingerprint is `sha256(JSON [route, key, action, clientTime, declaredAssignmentId, sha256(interaction token)])`: the same key with any different field **or a different interaction token** is `409 CONFLICT`.
- **Check order:** signature and nonce (outside the transaction) → advisory lock (class 7411) on `device:<id>:<key>` → committed replay → device `FOR SHARE` → Person `FOR UPDATE` → token `FOR UPDATE` and validation → capture. A replay returns the stored status and body with `Idempotency-Replayed: true` and **does not consume a token action**; it is served even after the token has expired (the original request was authorized).
- A key whose stored response has expired returns `409 CONFLICT` ("expired; use a new key") rather than being reused. Expired keys are deleted only by the 4.3B cleanup job (the delete guard allows only expired rows).
- **Deviation recorded:** event uniqueness is `(idempotency_scope, idempotency_key, type)`, not `(scope, key)`, because `START_NEW_AFTER_STALE` writes two events (`SESSION_ABANDONED` and `CLOCK_IN`) under one key. The request-key table is the one-row-per-key authority.

## 4. Session rules (4.3-Q3, P4-D29)

New sessions take their rules only from the ORGANIZATION policy revision in force on the local start date (`loadPolicyFacts` + `organizationRevisionFromFacts`). If that revision is missing, conflicting or has no `session` block, the capture fails closed: `409 SESSION_RULES_UNAVAILABLE` with a non-sensitive message to the kiosk, and — after the rollback — a DEVICE audit row `attendance.capture.session_rules_unavailable` (outcome FAILURE, ids and cause only) plus a structured warning log. No default is invented. An open session is still closeable.

## 5. Invariants

Database guards (raw SQL migration `20261128120000_attendance_capture`):

- events: append-only (UPDATE, DELETE, TRUNCATE refused); KIOSK/MANUAL/SYSTEM source shapes; `local_date` must equal the organization date of the instant; a declared assignment belongs to the Person; corrections/voids supersede the same Person's event;
- sessions: insert only OPEN with `horizon = start + max` from the Person's `CLOCK_IN`; start and rules immutable; horizon never extends and changes only OPEN → UNRESOLVED; CLOSED needs the Person's `CLOCK_OUT` and no open break; UNRESOLVED needs `SESSION_ABANDONED`/`SESSION_UNRESOLVED`; never reopens; never deleted; at most one OPEN session per Person; no two non-void sessions overlap (exclusion over `tstzrange(start, coalesce(end, horizon))`);
- breaks: one open break per session; within the session and its horizon; closed once, by `BREAK_END` or (auto-closed) the `CLOCK_OUT`;
- exceptions: deduplicated across OPEN/RESOLVED/DISMISSED; subject belongs to the same Person; cause immutable; lifecycle transitions only;
- recompute requests: one pending per Person-day; can only be marked processed, once; never deleted;
- request keys: one per (scope, key); never updated; deleted only after expiry.

Invariant view `attendance_invariant_violations` adds T1 (event without a recompute request for its date), T2 (break inconsistent with its session), T3 (session rules differ from the recorded revision), T4 (orphan clock-out without `MISSING_CLOCK_IN`), T5 (UNRESOLVED session without `MISSING_CLOCK_OUT`). The view is empty after every capture and race spec.

## 6. Exceptions raised in 4.3A

| Type                 | Severity        | Raised by                                    | Dedupe key                                  |
| -------------------- | --------------- | -------------------------------------------- | ------------------------------------------- |
| `MISSING_CLOCK_IN`   | REVIEW          | `RECORD_ORPHAN_CLOCK_OUT`                    | `MISSING_CLOCK_IN:<event>`                  |
| `MISSING_CLOCK_OUT`  | BLOCKS_APPROVAL | `START_NEW_AFTER_STALE`                      | `MISSING_CLOCK_OUT:<session>:<horizon ISO>` |
| `BREAK_END_MISSING`  | REVIEW          | `CLOCK_OUT` with an open break               | `BREAK_END_MISSING:<break>`                 |
| `LONG_SESSION`       | REVIEW          | `CLOCK_OUT` past the recorded long threshold | `LONG_SESSION:<session>`                    |
| `NETWORK_UNEXPECTED` | BLOCKS_APPROVAL | any captured event in flag mode off-network  | `NETWORK_UNEXPECTED:<event>`                |

## 7. Recompute queue status (4.3-Q5, 4.3-Q9)

Every committed capture writes `attendance_recompute_requests` rows (reason `EVENT`) for every organization-local date it touches (an overnight clock-out touches both dates; an abandoned session touches its dates up to the horizon). Insertion is `ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO NOTHING`. **No consumer exists**; nothing marks a request processed. Assignment-change and publication triggers are 4.5.

## 8. Lock order (P4-D30, verified)

Actual order, recorded in CONCURRENCY-AND-INVARIANTS §3:

- **Capture:** advisory 7411 (device key) → device `FOR SHARE` → organization time zone and (opening actions) session rules, read before the Person lock to keep it short (re-read if the local date changed while waiting) → Person `FOR NO KEY UPDATE` → (evidence instant read) → token `FOR UPDATE` → open session and break `FOR UPDATE`. Capture never takes the access-control lock.
- **Phase 2 assignment and engagement mutations** (`WorkService.forAssignment → forEngagement → forPerson`): access-control lock (shared, or exclusive with a schedule resolution) → Person `FOR UPDATE` (`loadPerson(…, 'update')`) → engagement `FOR UPDATE` → assignment `FOR UPDATE`. This already held before 4.3A: **no Phase 2 code was changed**. No other `src` path writes assignments.
- **PIN reset and identity administration:** access lock → Person (`FOR NO KEY UPDATE` since this batch's re-review; was `FOR UPDATE`) → identity → tokens. **Revocation/suspension:** device `FOR UPDATE`. **Identify:** device → advisory 7402 → identity → token. **Phase 3 publication:** access lock → Persons ascending.

No cycle, including foreign-key lock modes: an identification locks the identity and then inserts rows referencing the Person (`FOR KEY SHARE`), which no Person lock now blocks (review M2 and re-review). The only lock taken before the Person by capture is the device (shared) and an advisory key lock no other path takes; no path that holds a Person waits for a device row. Barrier tests (`attendance-capture-concurrency.int-spec.ts`) force both orders for assignment transfer, PIN reset and revocation.

## 9. Performance (`attendance-capture-performance.perf-spec.ts`)

Local container, PostgreSQL 17, synthetic data. Targets: TEST-AND-ACCEPTANCE §3.

| Measurement                                | p50     | p95      | n   | Target                 |
| ------------------------------------------ | ------- | -------- | --- | ---------------------- |
| `POST /kiosk/actions` CLOCK_IN             | 14.0 ms | 22.7 ms  | 30  | ≤ 150 / 400 ms         |
| BREAK_START                                | 13.1 ms | 17.3 ms  | 30  | ≤ 150 / 400 ms         |
| BREAK_END                                  | 13.2 ms | 17.6 ms  | 30  | ≤ 150 / 400 ms         |
| CLOCK_OUT                                  | 13.2 ms | 19.9 ms  | 30  | ≤ 150 / 400 ms         |
| Replay (stored response)                   | 4.7 ms  | 5.5 ms   | 30  | —                      |
| Burst: each of 10 concurrent CLOCK_IN      | 84.7 ms | 149.8 ms | 30  | —                      |
| Burst: whole round of 10 (wall clock, max) | —       | 158 ms   | 3   | all ≤ 1.5 s, none fail |
| Person lock hold (lock → commit)           | 8.8 ms  | 13.7 ms  | 30  | ≤ 15 ms p95            |

The Person-lock hold is measured from outside: a raw connection holds the Person row, the capture queues behind it, the holder releases and immediately queues again; its wait is the capture's hold time (an upper bound, including round-trip latency). **13.7 ms is close to the 15 ms limit**; production hardware and network latency are not represented. A kiosk holds one interaction at a time (a new identification supersedes the device's earlier token), so ten simultaneous captures use ten kiosks.

## 10. Requirements recorded for 4.7 (web forwarder), in addition to BATCH-4.2-NOTES §10

- The idempotency key travels in the signed JSON body; the forwarder must **not** add, forward or synthesize an `Idempotency-Key` header on kiosk routes (the API refuses it with `400`).
- Forward the `Idempotency-Replayed` response header unchanged; keep `Cache-Control: no-store`.

## 11. Residuals

| Id       | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-4.3A-1 | Recompute requests accumulate without a consumer until 4.3B/4.5; request keys and expired tokens accumulate until the 4.3B cleanup job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| R-4.3A-2 | UNRESOLVED sessions and open exceptions have no resolution path until 4.3B (manual entry) and 4.6 (lifecycle actions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| R-4.3A-3 | A session left open with no new clock-in stays OPEN (stale) until the 4.3B detection job; the kiosk offers "Start a new session"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| R-4.3A-4 | Person-lock hold p95 13.7 ms locally, close to the 15 ms target; re-measure on production-like hardware before production                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| R-4.3A-5 | `REQUIRED_BREAK_NOT_TAKEN` is not raised (4.3-Q4, deferred to 4.5); no break deduction exists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| R-4.3A-6 | All Batch 4.2 residuals (R-4.2-1 to R-4.2-11) remain open and unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R-4.3A-7 | `409 CONFLICT` covers three cases the 4.7 kiosk client must tell apart (today only by `detail`): "try again" (retry with the same key), "key expired" and "key used for a different request" (new key). A distinct code or a `retryable` flag should be decided before 4.7 (re-review L2)                                                                                                                                                                                                                                                                                                                                                                                              |
| R-4.3A-8 | Review L2: a suspended device still receives replays of its own committed responses (no new evidence is written); kept deliberately so a retried committed action is never reported as failed. L3: orphan clock-outs (≤ 3 per identification) and session-rules diagnostics have no extra rate limit beyond the device and global limits. L4: past the maximum there is no clock-out-only record (START_NEW is the path) — Owner decision if needed. Info: replay re-parses stored bodies with the strict schema (a 4.4 schema change must stay backward compatible); a key reused after the 4.3B cleanup would hit the event unique constraint (4.3B must keep keys or map it to 409) |
| R-4.3A-9 | Open finding N09 (Low): a closing action's declaration requires an ACTIVE own assignment, but no test cancels an assignment during an open session, so that check is untested. Declarations are stored only and never read in 4.3A; Batch 4.5 must treat them as advisory and ignore cancelled assignments                                                                                                                                                                                                                                                                                                                                                                             |
