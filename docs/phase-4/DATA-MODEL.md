# Phase 4 — Proposed Data Model (PostgreSQL / Prisma)

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).** Table and column names remain candidates, finalized in each batch's migration review; no migration is created. **Batch 4.2 (2026-11-21) implements the kiosk device and PIN authentication parts; the implemented contract, deviations and residuals are in [BATCH-4.2-NOTES.md](BATCH-4.2-NOTES.md).**

**Conventions** (existing):

- `uuid` primary keys generated as uuid7;
- `timestamptz` for instants, `date` for organization-local dates, America/Toronto;
- `version` int for optimistic concurrency;
- `created_by_id` and `updated_by_id`;
- append-only tables are protected by triggers, as `audit_events` is;
- half-open intervals (`tstzrange '[)'`);
- `btree_gist` is already installed (Phase 3).

## 1. Entity overview

```mermaid
erDiagram
  persons ||--o{ attendance_events : "subject"
  persons ||--o| attendance_identities : "number + PIN"
  work_locations ||--o{ kiosk_devices : "located at"
  kiosk_devices ||--o{ attendance_events : "captured by"
  attendance_policies ||--o{ attendance_policy_revisions : versions
  attendance_policies ||--o{ attendance_policy_bindings : "bound to targets"
  attendance_events ||--o| timed_sessions : "opens/closes"
  timed_sessions ||--o{ session_breaks : contains
  attendance_events ||--o| presence_confirmations : "confirms"
  shift_occurrences ||--o{ presence_confirmations : "occurrence (published rev)"
  timed_sessions ||--o{ attendance_allocations : "allocated to"
  assignments ||--o{ attendance_allocations : "attributed to"
  shift_occurrences ||--o{ attendance_allocations : "segment occurrence"
  persons ||--o{ attendance_days : "per date"
  attendance_days ||--o{ attendance_exceptions : raises
  attendance_days ||--o{ attendance_approvals : "per assignment"
  persons ||--o{ attendance_correction_requests : requests
```

## 2. Policy

**Implemented in Batch 4.1** (migrations `20261125120000_attendance_enums`, `20261125130000_attendance_policy_foundation`; BATCH-4.1-NOTES §5), with the `attendance_invariant_violations` view (AI7, AI8, AI21) and the staged DEVICE audit actor (§10). Every later table in this document is planned.

| Table                         | Key columns                                                                                                                                                                                                                                                      | Constraints                                                                                                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attendance_policies`         | id, name (unique, citext), status ACTIVE/ARCHIVED, version                                                                                                                                                                                                       |                                                                                                                                                                                                                                                      |
| `attendance_policy_revisions` | id, policy_id, revision int, `effective_from` date, `effective_to` date null, `mode` enum, `rules` jsonb (validated by the contract schema), `created_by_id`, reason                                                                                             | UNIQUE (policy_id, revision). Exclusion: no overlapping `daterange` per policy. **Immutable** (trigger allows only closing `effective_to` once, when the next revision is created).                                                                  |
| `attendance_policy_bindings`  | id, binding_key (stable across changes), policy_id, `level` enum (ASSIGNMENT, POSITION, DEPARTMENT, PROGRAM, ORGANIZATION), `target_id` uuid NOT NULL (the organization id for ORGANIZATION, review F11), `effective_from`, `effective_to` null, version, reason | Exclusion `(level WITH =, target_id WITH =, daterange WITH &&)` (no two bindings for one target and date). CHECK: DEPARTMENT is refused (inactive). Target foreign keys are enforced by a trigger per level (as the Phase 2 scope-ref trigger does). |
| `attendance_recalculations`   | id, revision_id, from_date, to_date, status, counts jsonb, preview_token_hash, actor, reason                                                                                                                                                                     |                                                                                                                                                                                                                                                      |

## 3. Evidence

`attendance_events` (**append-only**; UPDATE, DELETE and TRUNCATE are refused by a trigger):

| Column                             | Type                                                                                                                        | Notes                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| id                                 | uuid                                                                                                                        |                                                                        |
| person_id                          | uuid FK persons                                                                                                             |                                                                        |
| type                               | enum CLOCK_IN, CLOCK_OUT, BREAK_START, BREAK_END, PRESENCE_CONFIRM, CORRECTION, VOID, SESSION_ABANDONED, SESSION_UNRESOLVED |                                                                        |
| source                             | enum KIOSK, MANUAL, SYSTEM (reserved: VOLUNTEER_MANUAL for Phase 5)                                                         |                                                                        |
| occurred_at                        | timestamptz                                                                                                                 | Authoritative: server receipt time for KIOSK, asserted time for MANUAL |
| received_at                        | timestamptz default now()                                                                                                   |                                                                        |
| client_reported_at                 | timestamptz null                                                                                                            | Untrusted                                                              |
| local_date                         | date                                                                                                                        | Of occurred_at, America/Toronto                                        |
| device_id                          | uuid FK kiosk_devices null                                                                                                  | NOT NULL when source = KIOSK (CHECK)                                   |
| actor_user_id                      | uuid FK users null                                                                                                          | NOT NULL when source = MANUAL (CHECK)                                  |
| idempotency_scope                  | text                                                                                                                        | `device:<id>` or `user:<id>`                                           |
| idempotency_key                    | uuid                                                                                                                        |                                                                        |
| request_hash                       | bytea                                                                                                                       |                                                                        |
| occurrence_id, occurrence_revision | uuid, int null                                                                                                              | PRESENCE_CONFIRM                                                       |
| declared_assignment_id             | uuid null                                                                                                                   | Employee's declaration (P4-D15); never auto-applied                    |
| supersedes_event_id                | uuid FK attendance_events null                                                                                              | NOT NULL for CORRECTION and VOID                                       |
| corrected_occurred_at              | timestamptz null                                                                                                            | For CORRECTION                                                         |
| reason                             | text null                                                                                                                   | NOT NULL for MANUAL, CORRECTION and VOID                               |
| correlation_id                     | text                                                                                                                        |                                                                        |

Constraints and indexes:

- UNIQUE (idempotency_scope, idempotency_key, type) — **as implemented in Batch 4.3A** (the design said `(scope, key)`): `START_NEW_AFTER_STALE` writes two events (`SESSION_ABANDONED`, `CLOCK_IN`) under one key. Responses are replayed from the `attendance_request_keys` table below, which holds exactly one row per key; a KIOSK event's scope must be `'device:' || device_id` (CHECK);
- INDEX (person_id, occurred_at);
- INDEX (local_date, person_id);
- INDEX (occurrence_id);
- UNIQUE (supersedes_event_id) WHERE type IN ('CORRECTION','VOID'): a new correction or void always supersedes the chain head, so chains never branch (ARCHITECTURE §3.2a);
- `void_scope` enum EVENT/LAST_CORRECTION, NOT NULL for VOID.

`attendance_request_keys` (device-scoped idempotency; the existing per-user `idempotency_keys` is reused for MANUAL):

- columns: scope, key, device_id, request_hash (32 bytes), response_status (2xx only), response_body jsonb (≤ 4096 bytes), created_at, expires_at (≤ 24 h after creation);
- PRIMARY KEY (scope, key); CHECK scope = `'device:' || device_id`;
- never updated; deleted only after expiry (trigger), by the 4.3B cleanup job (Batch 4.3A implements the table, 4.3-Q2).

`attendance_recompute_requests` (Batch 4.3B additions, 4.3B-D7): `physical_generation` (≥ 1; every new input for a pending Person-day increments it), `physical_processed_generation` (0..generation; only advances, with `physical_processed_at`), `physical_attempts`, `physical_next_attempt_at`, `physical_claimed_until` (lease), `physical_last_error` (non-sensitive code). `processed_at` remains reserved for full derivation (Batch 4.5) and is never set by physical processing; a processed request never changes. Partial index on pending physical work.

`attendance_job_runs` (Batch 4.3B, P4-D22): one row per job (`MISSING_CLOCK_OUT_DETECTION`, `PHYSICAL_RECOMPUTE`, `SHORT_LIVED_CLEANUP`): instance id, last start/success/failure, last error code, consecutive failures, last and total processed/failed, aggregate counters (≤ 1 KiB). No Person data.

## 4. Kiosk and identity

| Table                       | Key columns                                                                                                                                                                                                                                                                                                                                                                                   | Constraints                                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `kiosk_devices`             | id, name (unique), work_location_id FK, status PENDING_ENROLLMENT/ACTIVE/SUSPENDED/REVOKED, permitted_actions text[], credential_version int, public_key (SPKI bytes) null, enrollment_code_hash null, enrollment_expires_at, enrollment_attempts, last_seen_at, app_version, last_skew_ms, network_mode FLAG/REFUSE (FLAG only until the Owner separately authorizes REFUSE, P4-D7), version | Status transitions by trigger. REVOKED is terminal.                                                                     |
| `kiosk_device_networks`     | device_id or work_location_id, cidr                                                                                                                                                                                                                                                                                                                                                           | P4-D7 allowlist                                                                                                         |
| `kiosk_nonces`              | device_id, nonce, expires_at                                                                                                                                                                                                                                                                                                                                                                  | PRIMARY KEY (device_id, nonce). Purged after 5 minutes.                                                                 |
| `attendance_identities`     | person_id PK FK persons, attendance_number (unique), pin_hash null, pin_pepper_version, pin_version int, pin_set_at, pin_set_by_id, failed_count (across devices), locked_until, lock_level, version                                                                                                                                                                                          | **Hash only**                                                                                                           |
| `kiosk_person_device_locks` | person_id, device_id (PK together), failed_count, locked_until, lock_level, updated_at                                                                                                                                                                                                                                                                                                        | Per-(device, Person) lockout (P4-D5; re-review finding 11). Attempts while locked count only toward the device throttle |
| `kiosk_interaction_tokens`  | token_hash PK, device_id, person_id, pin_version, credential_version, expires_at, actions_remaining                                                                                                                                                                                                                                                                                           | Purged on expiry                                                                                                        |
| `kiosk_auth_attempts`       | id, device_id null, number_hmac null, outcome enum, at                                                                                                                                                                                                                                                                                                                                        | INDEX (device_id, at); (number_hash, at). Retention per P4-D24.                                                         |

**As implemented in Batch 4.2** (migrations `20261127120000_kiosk_enums`, `20261127130000_kiosk_authentication`):

| Table                            | Notes                                                                                                                                                                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiosk_devices`                  | As above, plus rotation code hash/expiry, `enrolled_at`, `revoked_at`, `suspended_at`; state CHECK per status; key 91 bytes; partial unique indexes on live code hashes and public keys; lifecycle trigger (REVOKED terminal; key and version change together, version + 1); no delete |
| `kiosk_device_health`            | **Separate** row: `last_seen_at` (throttled to once a minute), app version, skew, last source IP                                                                                                                                                                                       |
| `kiosk_location_networks`        | Replaces `kiosk_device_networks`: per WorkLocation, `cidr inet` with a host-bits CHECK                                                                                                                                                                                                 |
| `kiosk_nonces`                   | `nonce_hash` (SHA-256), `credential_version`, `expires_at`                                                                                                                                                                                                                             |
| `attendance_number_reservations` | Permanent: a number is never reused; only `retired_at` may be set, once; one live reservation per Person                                                                                                                                                                               |
| `attendance_identities`          | Composite FK to its live reservation; `pin_set_method`, `suspended_at`, `failure_epoch_at`, `lock_level`; guard: PIN version never decreases, a new hash needs version + 1                                                                                                             |
| `kiosk_person_device_locks`      | `consecutive_failures`, `locked_until`                                                                                                                                                                                                                                                 |
| `kiosk_interaction_tokens`       | Update guard: only a decrement of `actions_remaining` by 1                                                                                                                                                                                                                             |
| `kiosk_auth_attempts`            | Append-only; `person_id` for known numbers; outcome enum includes enrollment, rotation, throttle and device refusals; deletion only of rows older than 90 days                                                                                                                         |
| `kiosk_security_events`          | Append-only (4.2-Q2)                                                                                                                                                                                                                                                                   |

`notifications` gained the kiosk notice kinds and subject type (three schedule columns nullable for kiosk notices only, CHECK and insert guard); `audit_events` gained the DEVICE actor foreign key. The invariant view gained K1–K5.

## 5. Timeline (derived)

| Table                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Key columns                                                                                                                                                                                                                                              | Constraints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timed_sessions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | id, person_id, `local_date` (of start), start_event_id, end_event_id null, `start_at`, `end_at` null, `horizon_at` (review F1), `session_rules_revision_id` (P4-D29), status OPEN/CLOSED/UNRESOLVED/VOID, policy_revision_ids uuid[], version            | **UNIQUE (person_id) WHERE status = 'OPEN'** (single clock-in). CHECK end_at > start_at. **Exclusion: `(person_id WITH =, tstzrange(start_at, coalesce(end_at, horizon_at)) WITH &&) WHERE status <> 'VOID'`** (no overlapping sessions; the horizon makes an open session's extent explicit without reading policy, review F1). CHECK horizon_at > start_at; CHECK end_at ≤ horizon_at. Batch 4.3A also stores `max_session_minutes` and `long_session_minutes` copied from the session-rules revision (CHECK horizon ≤ start + max), and a guard trigger enforces the transitions in BATCH-4.3A-NOTES §5. |
| `session_breaks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | id, session_id, person_id, start_event_id, end_event_id null, start_at, end_at null, (paid or unpaid is classified per allocation, not stored on the break, review F2), auto_closed bool                                                                 | UNIQUE (session_id) WHERE end_at IS NULL. Exclusion: no overlapping breaks per session. CHECK: inside the session (trigger).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `presence_confirmations` **(implemented in Batch 4.4, migration `20261201120000_presence_confirmations`; BATCH-4.4-NOTES §4, §11: adds confirmed_at, occurrence_local_date, coverage_revision, segment_start_at/segment_end_at, segment_context, segment_fingerprint and fingerprint_version 1, window_opens_at/window_closes_at, within_window, owner_program_id, policy_revision_ids for unscheduled; guard: own event, own published occurrence, review-only status moves)** | id, person_id, event_id, occurrence_id null, occurrence_revision null, segment_role ORIGINAL/COVERAGE null, coverage_assignment_id null, assignment_id null, status CONFIRMED/FLAGGED/REJECTED/SUPERSEDED, flag_reason null, policy_revision_id, version | **UNIQUE (person_id, occurrence_id) WHERE status IN ('CONFIRMED','FLAGGED') AND occurrence_id IS NOT NULL**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 6. Allocation and day summaries (derived)

| Table                        | Key columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Constraints                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `attendance_days`            | person_id, local_date (PK); **Batch 4.3B (physical-only, 4.3-Q5):** physical_version, derivation_state (`PHYSICAL_ONLY`), session_count, closed_session_count, physical_minutes (closed sessions, actual instants, breaks not subtracted), break_count, break_minutes (unclassified), open_session, unresolved_session, open_break, computed_at. **Batch 4.5A (implemented, migration `20261202130000_attendance_derivation`):** states FULL, PROVISIONAL, UNDERIVABLE (Q11); derivation_version, derivation_hash, derived_at, underivable_code; integer-millisecond measures physical_ms, net_unique_ms, unique_scheduled_ms (TIMED only, P4-D33), unscheduled_ms, ambiguous_ms, break_paid_ms, break_unpaid_ms, break_mixed_ms, break_unclassified_ms; presence_expected_count, presence_confirmed_count (CONFIRMED only), presence_flagged_count (Q10) — all null unless FULL or PROVISIONAL (CHECK), never a zero standing in for an uncomputed value | One row per Person-day with any evidence or expected work; never deleted (trigger)                                                                                                   |
| `attendance_allocations`     | **Batch 4.5A (implemented):** id, person_id, owner_date (the session's date), local_date (the segment's), session_id, role ORIGINAL/COVERAGE/UNSCHEDULED, assignment_id, program_id (frozen published), occurrence_id/revision, coverage_assignment_id/revision, release_requests, segment_start_at/end_at, segment_fingerprint (4.4 v1), policy_revision_id, start_at/end_at, net_ms, paid/unpaid/unclassified_break_ms, overlap_status, overlap_authorization_ids, ambiguous, declared_assignment_id (hint only), derivation_version; no FK to Phase 2/3 rows (lock order), ownership by guard and invariant D1; no `resolved_by_id` (decisions: 4.6, Q3). *Proposed earlier:* id, person_id, local_date, session_id, assignment_id null, occurrence_id null, occurrence_revision null, segment_interval tstzrange, segment_fingerprint bytea, coverage_revision null, request_revision null (review F4), segment_role ORIGINAL/COVERAGE/UNSCHEDULED, coverage_assignment_id null, interval tstzrange, net_minutes, overlap_status NONE/AUTHORIZED/UNAUTHORIZED, policy_revision_id, resolved_by_id null (manual allocation of unscheduled time), derivation_version                                                                              | INDEX (person_id, local_date); (assignment_id, local_date). Replaced as a set per Person-day (delete and insert in the derivation transaction; history is in the hashes and events). |
| `attendance_day_assignments` | **Batch 4.5A (implemented):** state, derivation_version and hash, underivable_code, attributed_ms, attributed_scheduled_ms, paid/unpaid_break_ms, presence expected/confirmed/flagged counts, derived_at; written only by the derivation, never deleted. *Proposed earlier:* person_id, local_date, assignment_id, attributed_minutes, attributed_scheduled_minutes, confirmations int, derivation_hash (per assignment-day, includes the Person-level inputs it depends on, review F6), break_paid_minutes, break_unpaid_minutes                                                                                                                                                                                                                                                                                                               | PRIMARY KEY (person_id, local_date, assignment_id)                                                                                                                                   |

**`attendance_recompute_requests`** (review F5): id, person_id, local_date, reason enum (EVENT, PUBLICATION, OVERLAP_REVOKED, ASSIGNMENT_CHANGED, RECALCULATION), source_ref, created_at, processed_at null. Inserted in the transaction that changes an input; drained idempotently by the job. INDEX (processed_at) WHERE processed_at IS NULL. A pending row blocks approval of that Person-day.

Allocations are **derived**: they may be rewritten wholesale on recomputation, because every input is preserved (events, published revisions, policy revisions). Manual allocations of unscheduled intervals are themselves **inputs**, stored in **`attendance_allocation_decisions`** (append-only): id, person_id, session_id, interval tstzrange, assignment_id, reason, decided_by_id, decided_at, supersedes_decision_id null. UNIQUE (supersedes_decision_id); the current decision for an interval is the chain head. Recomputation applies the current decisions, and they are part of the derivation hash (re-review finding 2).

## 7. Review

| Table                            | Key columns                                                                                                                                                                                                                                                                                                                                                                                                          | Constraints                                                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attendance_exceptions`          | id, person_id, local_date, type enum (adds NETWORK_UNEXPECTED, INCONSISTENT_EVIDENCE), severity INFO/REVIEW/BLOCKS_APPROVAL, status OPEN/RESOLVED/DISMISSED/SUPERSEDED, owner_program_id null, subject refs (event_id, session_id, confirmation_id, allocation interval, occurrence_id), dedupe_key, details jsonb (no secrets), absence_ref null (Phase 8), resolved_by_id, resolution_reason, resolved_at, version | **UNIQUE (dedupe_key) WHERE status IN ('OPEN','RESOLVED','DISMISSED')** (AI9; cause + input fingerprint). INDEX (owner_program_id, status, local_date). |
| `attendance_correction_requests` | id, person_id, requested_by_user_id, local_date, kind (MISSING_PUNCH, WRONG_TIME, WRONG_ASSIGNMENT, OTHER), proposed jsonb, reason, status SUBMITTED/ACCEPTED/REJECTED/WITHDRAWN, decided_by_id, decision_reason, result_event_id null, version                                                                                                                                                                      | The decider ≠ the requester's Person (trigger plus API)                                                                                                 |
| `attendance_approvals`           | id, person_id, local_date, assignment_id, status PENDING/APPROVED/REJECTED/INVALIDATED/REOPENED, derivation_hash, approved_by_id, approved_at, reason, version                                                                                                                                                                                                                                                       | UNIQUE (person_id, local_date, assignment_id) for the current row; history in `attendance_approval_revisions` (append-only)                             |

## 8. State diagrams

The state diagrams for sessions, exceptions and approvals are in [`ARCHITECTURE.md`](ARCHITECTURE.md) §4, §8 and §10. The device lifecycle:

```mermaid
stateDiagram-v2
  [*] --> PENDING_ENROLLMENT
  PENDING_ENROLLMENT --> ACTIVE: enroll (code ok)
  PENDING_ENROLLMENT --> REVOKED: 5 failures / expiry / admin
  ACTIVE --> SUSPENDED
  SUSPENDED --> ACTIVE
  ACTIVE --> REVOKED
  SUSPENDED --> REVOKED
```

## 9. Immutability and historical consistency

- **Append-only** (triggers): `attendance_events`, `attendance_policy_revisions` (except the one-time close of `effective_to`), `attendance_approval_revisions`, `audit_events` (existing).
- **Phase 3 references:** a presence confirmation and an allocation store `(occurrence_id, occurrence_revision)` **and** the segment's own interval, role, coverage assignment, coverage and request revisions and fingerprint (review F4). The occurrence revision alone does not capture coverage or release changes, so the exact expectation is reconstructed from the stored segment fields, not from the occurrence revision alone.
- **Derived tables** are reproducible from their inputs. `derivation_hash` = SHA-256 over the `derivation_version`, the sorted inputs (effective event ids, segment fingerprints, overlap authorization ids with their as-of states, policy revision ids, manual allocations) and the canonical outputs (sorted allocation intervals and minutes), review F9. It is computed per assignment-day for approvals (review F6) and per Person-day for the day summary.
- **Policy bindings** are append-only by revision (review F11): changing a binding closes the current row's `effective_to` and inserts a new row with the same `binding_key`; a contiguity trigger refuses gaps and overlaps per target; `effective_from` must be after today unless the change is applied through a recalculation (ATTENDANCE-POLICY-ENGINE §5).

## 10. Changes to existing tables (minimal)

| Change                                                                                                                                                                                        | Why                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `audit_events.actor_type` adds `DEVICE`, plus an `actor_device_id` column                                                                                                                     | Kiosk lifecycle and security events without a user (KIOSK-SECURITY §7)                                    |
| Permission catalogue: activate `attendance.read`, `attendance.manage`, `attendance.approve`, `kiosks.manage`; add `attendance.manage_pins`, `attendance.reopen`, `attendance.policies.manage` | PERMISSIONS-AND-SCOPES                                                                                    |
| `schedule_publication_items` / publication preview gains a warning code `ATTENDANCE_EVIDENCE_AFFECTED`                                                                                        | P4-D20 (acknowledge-and-reconcile option)                                                                 |
| Phase 3 publication, overlap revocation and Phase 2 assignment transactions insert `attendance_recompute_requests` rows (an additive write, no lock change)                                   | Review F5                                                                                                 |
| Internal `ExpectedWorkSegment` gains coverage and request revisions (additive; HTTP contract unchanged)                                                                                       | Review F4                                                                                                 |
| Phase 2 assignment mutations take the Person row lock (`FOR UPDATE`)                                                                                                                          | P4-D30 (approved for 4.3, subject to lock analysis and tests; review F13)                                 |
| None to `assignments`, `positions` or `programs`                                                                                                                                              | Policy bindings reference them; no mode column (approved: mode is not stored on schedules or assignments) |

## 11. Proposed migration sequence

Each step is applied only in its authorized batch.

1. **4.1:**
   - permission catalogue changes;
   - policy tables and triggers;
   - `audit_events` DEVICE actor.
2. **4.2:** kiosk devices, networks, nonces, identities, tokens, auth attempts.
3. **4.3:**
   - `attendance_events` with the append-only trigger and `attendance_request_keys`;
   - `timed_sessions` and `session_breaks` with their partial unique and exclusion constraints;
   - `attendance_exceptions` (model and dedupe) and `attendance_days`, because 4.3 already raises `MISSING_CLOCK_OUT` (review F13);
   - `attendance_recompute_requests`.
4. **4.4 (implemented):** `presence_confirmations`, `attendance_exceptions.confirmation_id`, `attendance_job_watermarks`, the presence rules in the replaced event and exception guards, invariant view P1/P2 (BATCH-4.4-NOTES §11).
5. **4.5A (implemented):** `20261202120000_attendance_derivation_enums`, `20261202130000_attendance_derivation` (BATCH-4.5A-NOTES §8). **4.5B:** the publication warning code; the recompute-request writes in Phase 3 and Phase 2 transactions.
6. **4.6:** exception lifecycle actions, correction requests, approvals and their revisions; recalculations.

Every migration is additive. Rollback before production is a down-migration; after production it is forward-fix only (existing DEPLOYMENT rule).

### 11.1 Batch 4.1A: `assignment_context_history`

Migration `20261126120000_assignment_context_history` (BATCH-4.1A-ARCHITECTURE §5):

- **table** `assignment_context_history`: `assignment_id`/`person_id` (composite FK), `position_id`, `program_id`, `valid_from`/`valid_to` (`timestamptz(3)`, half-open; NULL = since creation / current), `reliable`, `provenance` (`CREATED`, `TRANSITION`, `DIRECT`, `RECONSTRUCTED`, `MIGRATION_BASELINE`, `UNKNOWN_LEGACY`), `source_revision_id`, `recorded_at`;
- **constraints:** GiST exclusion (no overlap per assignment), partial unique index (one current interval), CHECKs (reliable ⇔ both ids and not UNKNOWN_LEGACY; `valid_to > valid_from`);
- **guards:** no delete or truncate; writer-only inserts; immutable except the one-time close; deferred commit check (contiguous chain, current interval = assignment);
- **triggers on `assignments`:** creation interval; transition at `iok.assignment_transition_at` (API) or `transaction_timestamp()` (direct SQL); deferred commit check; **`assignments_position_revision_guard`** (H3: a position change needs its revision in the same transaction);
- **invariant view:** `attendance_invariant_violations` gains `ACX` (missing, broken or mismatched context history);
- **legacy reconstruction:** complete revision chains become `RECONSTRUCTED` intervals; every other assignment is `UNKNOWN_LEGACY` until the migration instant, then `MIGRATION_BASELINE`. No existing row changes.

## 12. Invariants that need database enforcement

The full list, with API complements, is in [`CONCURRENCY-AND-INVARIANTS.md`](CONCURRENCY-AND-INVARIANTS.md) §2:

- **AI1:** evidence is append-only.
- **AI2:** at most one OPEN session per Person.
- **AI3:** no overlapping sessions per Person (using `horizon_at` for sessions without an end).
- **AI4:** one open break per session, with breaks inside their session.
- **AI5:** one live confirmation per (Person, occurrence).
- **AI6:** unique idempotency per scope.
- **AI7:** no overlapping policy bindings per target.
- **AI8:** immutable policy revisions.
- **AI9:** one exception per dedupe key across OPEN, RESOLVED and DISMISSED (review F10).
- **AI10:** one current approval per (Person, date, assignment), with an append-only history.
- **AI11:** a KIOSK event has a device; a MANUAL event has an actor and a reason.
- **AI12:** a correction or void supersedes the head of an existing chain of the same Person, and no event is superseded twice.
- **AI21:** bindings are contiguous per target and the ORGANIZATION target is the organization id. (Renumbered from AI13 in Batch 4.1: AI13 in CONCURRENCY-AND-INVARIANTS §2 is the presence-revision invariant.)
