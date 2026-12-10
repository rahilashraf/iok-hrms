# Phase 4, Batch 4.3B — Administration, Physical-Day Processing and Background Jobs: Notes

**Authorized:** 2026-11-23 ("Batch 4.3B Owner Decisions and Implementation Authorization"), Batch 4.3B only, with Owner decisions 4.3B-D1 to D7 (OPEN-DECISIONS §0g) and the earlier 4.3-Q5, Q6, Q8, Q9.
**Baseline:** `main` `37f57242d867c51b0d3adb2ba46dc491bf04ab06` (tree `dd227bdb53c0e3aaea3398a854665ca600b3afab`; rahilashraf/iok-hrms#44 merged).
**Branch:** `feature/phase-4-batch-4.3b-attendance-administration-jobs`.
**Verification:** BATCH-4.3B-LOCAL-VERIFICATION.md. **Reviews:** BATCH-4.3B-SECURITY-REVIEW.md.

## 1. Scope

**Delivered (backend only):**

- `POST /api/v1/attendance/events` — administrative MANUAL entry of `CLOCK_IN`, `CLOCK_OUT`, `BREAK_START`, `BREAK_END` (4.3-Q6; 4.3B-D1, D2, D4, D6);
- the in-process scheduler with a PostgreSQL session advisory leader lock (P4-D22 option a), durable aggregate job status (`attendance_job_runs`);
- missing clock-out detection (AT13; 4.3B-D3);
- the physical recompute consumer with a monotonic physical generation (4.3B-D7) and the physical-only `attendance_days` projection (4.3-Q5);
- short-lived security-data cleanup (4.3-Q8, P4-D24) and the refusal of a key reused after its stored response was cleaned up;
- `GET /api/v1/attendance/jobs/status` (aggregate only, 4.3B-D5).

**Not delivered (restrictions unchanged):** corrections, voids and the exception lifecycle (4.6); approvals and approved-day locking (4.6); allocation, net, paid/unpaid, scheduled and presence measures and the full derivation hash (4.5); recompute triggers from Phase 2 assignment changes and Phase 3 publication (4.5, 4.3-Q9); presence confirmations (4.4); any frontend (4.7, 4.8); security-event deletion (retention not approved). **Batch 4.4 has not been started.**

## 2. Manual entry

**Request:** `{personId, type, occurredAt, reason, assignmentId?}` with `Idempotency-Key` (user scope; the existing `IdempotencyService`). `occurredAt` is an ISO 8601 instant with an explicit offset (`Z` or `±hh:mm`); a local time without an offset is `400` (4.3B-D4). The reason is mandatory (5–500 characters). Response `201 {result, eventId, type, occurredAt, receivedAt, localDate, sessionId, sessionStatus}`.

**Transaction order (4.3-Q6):** access-control lock (shared) and session re-check, including the MFA rule for sensitive grants → user-scoped idempotency → Person row `FOR NO KEY UPDATE` → authorization at the historical date → eligibility → current physical state → evidence and its session/break transition → exceptions → recompute requests (generation) → USER audit row with the reason → commit.

**Authorization:** never one's own attendance (`403 SELF_ENTRY`). `attendance.manage` covering **every** assignment of the Person in effect on **every affected local date** (the event's date, and for a closing or break event every date from the session's start date), or ORGANIZATION scope. PROGRAM scope counts through the program recorded on that date in the 4.1A context history (exactly one reliable program; reconstructed or ambiguous history fails closed, as S4); ASSIGNED_PEOPLE through supervision on that date. No assignment in effect on **any** affected date: ORGANIZATION only (review M1: checked per date, not only in total). Nothing covered: `404` (nothing revealed); partly covered: `403`. An age-protected Person also needs `workforce.read_minors`. The event's own date is authorized before anything about the Person's attendance is read, and a state-dependent refusal that would reveal evidence on another date (`ALREADY_CLOCKED_IN`, the clock-in overlap, `ATTENDANCE_CHRONOLOGY` against later evidence) is preceded by authorization over that date (review L1); a caller without it receives `404`/`403` instead. `NOT_CLOCKED_IN` reveals only the absence of a session.

**Eligibility:** `CLOCK_IN` and `BREAK_START` need an assignment in effect on the date whose policy (resolved with the assignment's context at the instant) is TIMED and lists MANUAL (`403 ACTION_NOT_PERMITTED` otherwise). A manual `CLOCK_IN` takes the ORGANIZATION session rules of its date (P4-D29; `409 SESSION_RULES_UNAVAILABLE` when missing). Closing events (`CLOCK_OUT`, `BREAK_END`) need no current policy (as KIOSK-SECURITY §4.6).

**Chronology (4.3-Q6, 4.3B-D1):**

- the instant must be in the past (`400 ATTENDANCE_TIME_INVALID`);
- strictly after the latest **effective instant of live** physical evidence (B-8, Batch 4.6-min B; `CLOCK_IN`, `CLOCK_OUT`, `BREAK_START`, `BREAK_END`, any source) — the `SESSION_ABANDONED` and `SESSION_UNRESOLVED` markers are state markers, not punches — otherwise `409 ATTENDANCE_CHRONOLOGY` (a correction is Batch 4.6);
- a `CLOCK_IN` must not fall inside any earlier non-void session's extent (`[start, coalesce(end, horizon))`; `409 ATTENDANCE_CHRONOLOGY`) and the Person must have no OPEN session (`409 ALREADY_CLOCKED_IN`);
- a `CLOCK_OUT` closes the OPEN session, or failing one the **latest** UNRESOLVED session, strictly after its start and at or before its recorded horizon (`409 SESSION_MAX_EXCEEDED`); nothing to close is `409 NOT_CLOCKED_IN`;
- a `BREAK_START` needs an OPEN session, no open break and an instant strictly before the horizon; a `BREAK_END` needs the open break and an instant at or before the horizon.

Consequences: an abandoned session followed by a later physical clock-in can never be closed here (its horizon is at or before that clock-in), so it stays UNRESOLVED for 4.6. A whole past session is entered as two requests (4.3B-D6); if detection marks it UNRESOLVED between them, the second request applies D1.

**Closing an UNRESOLVED session (4.3B-D1, D2):** the session becomes CLOSED at the asserted instant (its `unresolved_event_id` and horizon are kept); an open break is closed at the same instant with `BREAK_END_MISSING`; its `MISSING_CLOCK_OUT` stays **OPEN**. The exception's cause and details are immutable (4.3A guard), so the reference to the resolving evidence is recorded in the manual event's audit row (`details.closedUnresolved`, `details.openExceptionIds`, `details.timedSpanId`). Audit detail keys avoid the word "session" because the audit redaction treats it as a secret-bearing key.

## 3. Missing clock-out detection (P4-D22, AT13, 4.3B-D3)

Every run selects OPEN sessions with `horizon_at < now` (the horizon recorded at the start: start + the maximum of the ORGANIZATION revision then in force; never current policy), oldest first, bounded. For each, in its own transaction (a session that cannot be resolved in this run — later evidence, or a failure — is skipped for the rest of the run, so it never blocks the sessions behind it; at most 20 batches; review L4): Person `FOR NO KEY UPDATE` → session `FOR UPDATE`, re-checked OPEN and overdue → a SYSTEM `SESSION_UNRESOLVED` event at the detection instant, written only if no evidence of the Person is at or after that instant (the 4.3A ordering rule; otherwise retried at the next run) → session UNRESOLVED (horizon unchanged) → `MISSING_CLOCK_OUT` (BLOCKS_APPROVAL; dedupe `MISSING_CLOCK_OUT:<session>:<horizon>`, the same key START_NEW uses, so the two paths never duplicate) and, for an open break, `BREAK_END_MISSING` → recompute requests for every date the session touched and the event's date → SYSTEM audit (`attendance-jobs`). No CLOCK_OUT and no end is ever written. After detection the Person has no OPEN session: a normal kiosk `CLOCK_IN` follows, and START_NEW returns `NO_STALE_SESSION` (D3). Before detection the 4.3A stale-session choices remain.

## 4. Scheduler and leadership (P4-D22 option a)

- One dedicated `pg` connection per instance (outside the Prisma pool) tries `pg_try_advisory_lock(7420, 1)` at each tick. The leader keeps the connection and the session lock; a non-leader closes its connection. The lock is released by PostgreSQL when the connection ends (process exit, crash, network loss), so another instance takes over at its next tick; shutdown unlocks explicitly. The lock connection has bounded waits (connect, query and statement timeouts of 10 s) and TCP keepalives on both ends (client keepalive; server `tcp_keepalives_idle/interval/count` 30/10/3), so a half-open connection neither hangs a tick nor keeps the lock on an orphaned backend for hours (review M2). Leadership is re-checked between jobs; a run that loses its connection stops after the current job (the jobs are safe under overlap regardless; review L5).
- **Deployment requirement:** a session advisory lock needs a direct (or session-mode pooled) PostgreSQL connection. A transaction-mode pooler (for example PgBouncer in transaction mode) must not sit in front of `DATABASE_URL` for the leader.
- The first tick runs one interval after start-up (15 minutes by default), not at start-up.
- Every `ATTENDANCE_JOBS_INTERVAL_MS` (default 900 000 = 15 minutes) the leader runs detection, the physical consumer and cleanup, in that order. The next tick is scheduled only after the current one ends (no overlap); a tick already running is not started again.
- Each job runs in bounded batches (`ATTENDANCE_JOBS_BATCH_SIZE`, default 100) of short per-item transactions. The leader lock is never held inside an attendance transaction and blocks no capture.
- A failure is logged (event name and a non-sensitive code only) and recorded in `attendance_job_runs`; it never stops the API or the other jobs. A database outage makes the tick return without leadership; nothing is acknowledged.
- `ATTENDANCE_JOBS_ENABLED` defaults to true except under `NODE_ENV=test` (tests drive the jobs directly).

## 5. Physical generation and the consumer (4.3B-D7)

**Request columns (additive):** `physical_generation` (≥ 1), `physical_processed_generation` (0..generation), `physical_processed_at`, `physical_attempts`, `physical_next_attempt_at`, `physical_claimed_until`, `physical_last_error` (`^[A-Z0-9_]{1,64}$`). The guard was replaced: the subject never changes; a request whose `processed_at` is set never changes; generations never decrease; `physical_processed_at` changes only with the processed generation; the attempt counter only grows, except that acknowledging a generation resets it; one update raises the generation by at most one; `physical_processed_at` is never before the request's creation (review L3). `processed_at` keeps its reserved meaning (full derivation, Batch 4.5) and is **never** set here; existing 4.3A requests became pending physical work at generation 1.

**Producer:** every evidence write (kiosk capture, manual entry, detection) runs `INSERT … ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE SET physical_generation = physical_generation + 1, physical_next_attempt_at = NULL` while holding the Person lock (4.3A's `DO NOTHING` replaced, as approved).

**Consumer:** (1) claim — one short transaction, no Person lock: due requests (`generation > processed`, backoff elapsed, lease free), oldest first, `FOR UPDATE SKIP LOCKED`, lease 5 minutes; (2) process each in its own transaction, in the capture lock order: Person `FOR NO KEY UPDATE` → request row `FOR UPDATE` → read the generation → recompute the day from the evidence → set `physical_processed_generation` to exactly that generation (`WHERE physical_processed_generation < it`) in the same transaction; (3) failure — nothing acknowledged, attempts + 1, backoff 1, 2, 4 … minutes (at most 1 hour), lease released, error code stored. Because producers hold the Person lock, a generation is never acknowledged without its evidence; a newer generation stays pending; a crashed worker's lease expires and the request is reclaimed; two workers serialize on the Person and the second finds nothing to acknowledge.

## 6. Physical-only attendance days (4.3-Q5)

`attendance_days (person_id, local_date)`, `physical_version` 1, `derivation_state` `PHYSICAL_ONLY` (the only value until 4.5). Per Person and organization-local date, over the non-void sessions **started** that date (S6):

| Column                                             | Meaning                                                                                                                                                                                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_count`, `closed_session_count`            | sessions started that date; those CLOSED                                                                                                                                                                                         |
| `physical_minutes`                                 | elapsed time of the CLOSED sessions from actual instants (DST-correct), floored; breaks **not** subtracted                                                                                                                       |
| `break_count`, `break_minutes`                     | all breaks of those sessions; elapsed time of the closed **breaks** (including closed breaks of an OPEN or UNRESOLVED session, so `break_minutes` may exceed `physical_minutes` on such a day); unclassified (never paid/unpaid) |
| `open_session`, `unresolved_session`, `open_break` | flags; no end is assumed                                                                                                                                                                                                         |
| `computed_at`                                      | when the projection was written                                                                                                                                                                                                  |

Not columns (never computed, never zero): assignment allocation and attributed minutes, unique net worked minutes, paid/unpaid break attribution, scheduled minutes, presence totals, the derivation hash, approval and payroll measures. A `PHYSICAL_ONLY` day is never fully derived, approvable or payable. The projection is repeatable from the evidence and the session rows; it is recomputed in place and never deleted. The `timed_sessions` and `session_breaks` rows remain the source for every date a session touched (4.5 reconstructs intervals from them).

**Handoff to Batch 4.5:** add `FULL` to the derivation state and the allocation-dependent columns; consume the same requests for full derivation and set `processed_at` only when the full derivation of that Person-day is done; add the Phase 2 assignment-change and Phase 3 publication producers (with the generation bump); compute `REQUIRED_BREAK_NOT_TAKEN` (4.3-Q4).

## 7. Cleanup (4.3-Q8, P4-D24)

Each run, per category, at most 20 batches of `batchSize` rows, each batch one short transaction with `FOR UPDATE SKIP LOCKED` (never waiting for a request using a row):

| Category                      | Removed when                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| Kiosk nonces                  | `expires_at ≤ now` (5 minutes)                                                            |
| Kiosk interaction tokens      | `expires_at ≤ now` (60 seconds)                                                           |
| Kiosk request keys            | `expires_at ≤ now` and `≤ database now()` (24 hours; the guard checks the database clock) |
| Kiosk authentication attempts | `occurred_at ≤ now − 90 days` and `≤ database now() − 90 days` (guarded)                  |

Never: attendance events, sessions, breaks, exceptions, recompute requests, days, audit rows, kiosk security events (the proposed 365-day retention is not approved and authorizes nothing), devices, identities, unexpired credentials or tokens. Counts per category are recorded in `attendance_job_runs.last_details`. **Backups and incident holds:** cleanup does not reach backups (they keep the rows until the backup itself expires, per the operations runbook); there is no preservation-hold mechanism for these short-lived categories yet — an incident that needs them must stop the scheduler (`ATTENDANCE_JOBS_ENABLED=false`) and export first (residual R-4.3B-4).

**Key reuse after cleanup:** a kiosk request whose stored response is gone but whose key appears on immutable evidence (`attendance_events (idempotency_scope, idempotency_key)`) is `409 CONFLICT` "expired; use a new key" — the existing 4.3A contract; never a duplicate event or a database error.

## 8. Job status (4.3B-D5)

`GET /api/v1/attendance/jobs/status`: ORGANIZATION `attendance.policies.manage` (RESTRICTED, MFA), re-checked at read time; `Cache-Control: no-store`. Returns leadership (`leaderPresent` from `pg_locks`, `thisInstance`, `schedulerEnabled`), per job the last start/success/failure, last error code, consecutive failures, last and total processed/failed and aggregate counters, the physical backlog (pending count, oldest pending timestamp, retrying count) and the overdue OPEN-session count. No Person identifiers, events, assignments or secrets. No job-control API exists.

## 9. Lock order (additions; CONCURRENCY §3)

- **Manual entry:** access lock (shared) → idempotency (user, key) → Person `FOR NO KEY UPDATE` → open session `FOR UPDATE` → open break `FOR UPDATE` → inserts.
- **Detection:** Person `FOR NO KEY UPDATE` → session `FOR UPDATE` → inserts.
- **Consumer:** claim transaction: request rows `FOR UPDATE SKIP LOCKED` only; process transaction: Person `FOR NO KEY UPDATE` → request row `FOR UPDATE` → `attendance_days` upsert.
- **Cleanup:** one table's rows `FOR UPDATE SKIP LOCKED`, nothing else.
- **Leader:** a session advisory lock (7420, 1) on its own connection, never inside a transaction.

No cycle: every Person-locking path takes the Person before any attendance row; the only path that locks request rows without the Person (the claim) holds nothing else and never waits (SKIP LOCKED); capture and manual entry bump the request row after the Person, as the consumer does.

## 10. Performance (`attendance-jobs-performance.perf-spec.ts`)

See BATCH-4.3B-LOCAL-VERIFICATION §2 for the final figures. Targets (TEST-AND-ACCEPTANCE §3, unchanged): detection over 400 Persons ≤ 5 s per run; recalculation ≥ 50 Person-days/s; kiosk actions while jobs run within 150/400 ms.

## 11. Residuals

| Id       | Item                                                                                                                                                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R-4.3B-1 | Abandoned sessions (START_NEW) and sessions whose recovery would precede later evidence stay UNRESOLVED until the 4.6 correction workflow; their `MISSING_CLOCK_OUT` stays OPEN                                                                                                                                                                              |
| R-4.3B-2 | Recompute requests stay pending (`processed_at` NULL) until Batch 4.5's full derivation; the physical generation is acknowledged separately. Assignment-change and publication triggers are 4.5                                                                                                                                                              |
| R-4.3B-3 | The `(scope, key, type)` event uniqueness means a key is refused once its stored response is gone (409 expired) — by design; the three meanings of `409 CONFLICT` (R-4.3A-7) remain for the 4.7 client contract                                                                                                                                              |
| R-4.3B-4 | No preservation-hold mechanism for short-lived security data; incident handling must disable the scheduler and export before the next run                                                                                                                                                                                                                    |
| R-4.3B-5 | Leadership is per database: multiple environments sharing one database would share one leader (not a supported deployment)                                                                                                                                                                                                                                   |
| R-4.3B-6 | All Batch 4.3A residuals (R-4.3A-1 to R-4.3A-11, including N09, the session-rules prefetch race, the `409 CONFLICT` meanings and the pre-existing audit UUID redaction) and all earlier residuals remain open; R-4.3A-1 (accumulating requests, keys and tokens) is resolved for keys and tokens by the cleanup, and for requests only at the physical layer |
| R-4.3B-7 | Partial coverage returns `403` ("affects assignments outside your authority"), which confirms another assignment exists (review L2; per 4.3-Q6 as approved). Owner may choose `404` instead                                                                                                                                                                  |
| R-4.3B-8 | `physical_claimed_until` is not bounded by the database (the application clock may legitimately differ from the database clock); only the job code writes it (review L3, partly)                                                                                                                                                                             |
| R-4.3B-9 | Age protection uses today's age, not the age at the event date (conservative: a Person protected today stays protected for historical entry)                                                                                                                                                                                                                 |
