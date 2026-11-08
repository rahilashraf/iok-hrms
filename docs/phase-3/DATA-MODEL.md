# Phase 3 Data Model Proposal

Status: **proposal; no migration exists.** This is PostgreSQL DDL-level intent. The Prisma
schema is written in each batch, following the Phase 2 conventions **[Existing]**:

- UUIDv7 ids;
- `created_by_id`, `updated_by_id`, `created_at`, `updated_at`, `version`;
- `timestamptz(3)` instants and `date` effective dates;
- named constraints;
- append-only triggers in the same style as Phase 2.

## 1. Enums

| Enum                           | Values                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `schedule_template_status`     | `DRAFT`, `ACTIVE`, `ENDED`, `CANCELLED`                                                                                         |
| `occurrence_status`            | `DRAFT`, `PUBLISHED`, `CANCELLED`                                                                                               |
| `occurrence_origin`            | `TEMPLATE`, `ONE_OFF`                                                                                                           |
| `schedule_change_reason`       | `CREATED`, `EDITED`, `TEMPLATE_CHANGED`, `EXCEPTION`, `ASSIGNMENT_IMPACT`, `CANCELLED`, `DISCARDED`, `CORRECTION`               |
| `schedule_exception_category`  | `CANCELLED_DATE`, `TIME_CHANGED`, `LOCATION_CHANGED`, `ADDED_DATE`                                                              |
| `coverage_reason_category`     | `UNAVAILABLE`, `ILLNESS`, `LEAVE`, `TRAINING`, `OTHER` [Decision S22]                                                           |
| `coverage_requirement_status`  | `OPEN`, `PARTIALLY_COVERED`, `COVERED`, `CANCELLED`                                                                             |
| `coverage_assignment_status`   | `DRAFT`, `CONFIRMED`, `RELEASED`, `CANCELLED`                                                                                   |
| `coverage_pay_arrangement`     | `INCLUDED_IN_SALARY`, `SEPARATELY_PAID`, `UNPAID_VOLUNTEER`, `TO_BE_DETERMINED` [Decision S15]                                  |
| `overlap_authorization_kind`   | `STANDING`, `TEMPORARY`, `ONE_TIME`                                                                                             |
| `overlap_authorization_status` | `ACTIVE`, `REVOKED`                                                                                                             |
| `notification_kind`            | `DUTY_PUBLISHED`, `DUTY_CHANGED`, `DUTY_CANCELLED`, `COVERAGE_ASSIGNED`, `COVERAGE_RELEASED`, `DUTY_COVERED`, `OVERLAP_REVOKED` |

## 2. Tables

### 2.1 `schedule_templates`

| Column                               | Type / rule                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| `id`                                 | uuid PK                                                                                 |
| `assignment_id`, `person_id`         | NOT NULL; composite FK → `assignments(id, person_id)` **[Existing key]**                |
| `program_id`                         | NOT NULL; equals the assignment's program at creation (trigger), FK `programs`          |
| `label`                              | varchar(100), e.g. "Grade 4 homeroom", "Fajr"                                           |
| `work_location_id`                   | nullable FK; defaults to the assignment's                                               |
| `weekdays`                           | `smallint[]`; CHECK non-empty, values 1–7, no duplicates                                |
| `interval_weeks`                     | smallint, CHECK 1–4                                                                     |
| `anchor_date`                        | date                                                                                    |
| `start_date`, `end_date`             | date; CHECK end ≥ start; trigger: within the assignment's dates                         |
| `local_start_time`, `local_end_time` | `time`                                                                                  |
| `end_day_offset`                     | smallint CHECK 0–1; CHECK `(end_day_offset = 1) OR (local_end_time > local_start_time)` |
| `materialized_through`               | date, nullable (horizon reached)                                                        |
| `status`                             | `schedule_template_status`                                                              |
| `version`, audit columns             |                                                                                         |

**Indexes:** `(assignment_id, status)`, `(program_id, status)`.

**`schedule_template_revisions`:** append-only snapshots (`template_id`, `revision`, snapshot
JSON, reason, actor, `recorded_at`), unique on `(template_id, revision)`.

### 2.2 `shift_occurrences`

| Column                                                 | Type / rule                                                                                                            |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `id`                                                   | uuid PK (stable; Phase 4 references it)                                                                                |
| `assignment_id`, `person_id`                           | composite FK → `assignments(id, person_id)`                                                                            |
| `program_id`, `position_id`                            | frozen at creation (trigger checks they match the assignment then) [Decision S17]                                      |
| `work_location_id`                                     | nullable                                                                                                               |
| `template_id`                                          | nullable FK; NULL ⇔ `origin = ONE_OFF` (CHECK)                                                                         |
| `occurrence_date`                                      | date; = `local_date` for template occurrences; UNIQUE `(template_id, occurrence_date)` WHERE `template_id` IS NOT NULL |
| `origin`                                               | `occurrence_origin`                                                                                                    |
| `local_date`                                           | date (attribution = local date of `start_at`) [Decision S6]                                                            |
| `local_start_time`, `local_end_time`, `end_day_offset` | as entered                                                                                                             |
| `start_at`, `end_at`                                   | timestamptz; CHECK `end_at > start_at` and `end_at - start_at <= interval '24 hours'` [Decision S4]                    |
| `dst_flags`                                            | `text[]` from {`DST_SHIFTED`, `DST_AMBIGUOUS_RESOLVED`, `DST_DURATION_CHANGED`}                                        |
| `label`                                                | varchar(100)                                                                                                           |
| `detached`                                             | boolean (individually changed; template edits skip it)                                                                 |
| `status`                                               | `occurrence_status` (working)                                                                                          |
| `revision`                                             | int, bumped on every change                                                                                            |
| `published_revision`                                   | int nullable; CHECK `published_revision <= revision`                                                                   |
| `version`, audit columns                               |                                                                                                                        |

**Constraints:**

- `occurrences_assignment_no_overlap`: `EXCLUDE USING gist (assignment_id WITH =,
tstzrange(start_at, end_at, '[)') WITH &&) WHERE (status <> 'CANCELLED')` [Decision S11;
  needs `btree_gist`].
  - The alternative is a trigger under the Person lock.
- Trigger `shift_occurrences_assignment_dates`: when the row is live, `local_date` lies within
  the assignment's `[start_date, end_date]` and the assignment is `ACTIVE`.
- Trigger `assignments_schedule_guard` on `assignments` (BEFORE UPDATE of `end_date`,
  `start_date`, `status`, `program_id`):
  - refuses a change that would leave a live occurrence, or a non-cancelled coverage
    assignment, outside the dates, or in another program;
  - the service resolves duties first, in the same transaction [Decision S16, S17];
  - error code `check_violation`, mapped to `409 SCHEDULE_IMPACT`.

**Indexes:**

- `(program_id, local_date)`;
- `(person_id, local_date)`;
- `(assignment_id, start_at)`;
- GiST `(person_id, tstzrange(start_at, end_at))` WHERE status <> 'CANCELLED';
- partial `(program_id, local_date) WHERE published_revision IS DISTINCT FROM revision` (the
  pending-changes list).

### 2.3 `shift_occurrence_revisions` (append-only)

| Column                                           | Note                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| `occurrence_id`, `revision`                      | PK (composite)                                                            |
| snapshot columns                                 | All working fields above, as typed columns (not JSON). Phase 4 joins them |
| `change_reason`                                  | `schedule_change_reason`                                                  |
| `reason_note`                                    | varchar(500), redacted                                                    |
| `actor_user_id`, `recorded_at`, `correlation_id` |                                                                           |

A trigger rejects UPDATE and DELETE (Phase 2 pattern).

### 2.4 `schedule_publications` and `schedule_publication_items` (append-only)

- **`schedule_publications`:**
  - `id`, `program_id`, `range_start`, `range_end` (dates; CHECK ≤ 93 days)
    [Decision S8];
  - `published_by_id`, `published_at`;
  - `warnings_acknowledged text[]`;
  - `item_count`.
- **`schedule_publication_items`:**
  - `publication_id`;
  - `subject_type` (`OCCURRENCE`, `COVERAGE`), `subject_id`, `subject_revision`;
  - unique on `(publication_id, subject_type, subject_id)`.
- Triggers make both append-only.

### 2.5 `schedule_exceptions`

`id`, `occurrence_id`, `template_id`, `occurrence_date`, `category`, `reason_note`
(redacted), `occurrence_revision`, actor and time. Append-only.

### 2.6 `coverage_requirements`

| Column                           | Rule                                                              |
| -------------------------------- | ----------------------------------------------------------------- |
| `id`, `occurrence_id`            | FK `shift_occurrences`                                            |
| `start_at`, `end_at`             | Within the occurrence interval (trigger)                          |
| `reason_category`, `reason_note` | Note optional, ≤ 300 characters, redacted [Decision S22]          |
| `status`                         | `coverage_requirement_status`, maintained in the same transaction |
| `version`, audit columns         |                                                                   |

Constraint: at most one non-cancelled requirement per occurrence interval
(`EXCLUDE … (occurrence_id WITH =, tstzrange WITH &&) WHERE status <> 'CANCELLED'`).

### 2.7 `coverage_assignments`

| Column                                             | Rule                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `id`, `requirement_id`                             |                                                                                                          |
| `substitute_assignment_id`, `substitute_person_id` | Composite FK → `assignments(id, person_id)`                                                              |
| `start_at`, `end_at`                               | Within the requirement (trigger)                                                                         |
| `pay_arrangement`                                  | `coverage_pay_arrangement`                                                                               |
| `eligibility_snapshot`                             | jsonb: rules evaluated, qualification and verification ids, result, warnings acknowledged [Decision S28] |
| `status`                                           | `coverage_assignment_status`                                                                             |
| `revision`, `published_revision`                   | As for occurrences                                                                                       |
| `released_reason`                                  | Category + note                                                                                          |
| `version`, audit columns                           |                                                                                                          |

**Constraints and triggers:**

- **No collisions:** `EXCLUDE USING gist (requirement_id WITH =, tstzrange WITH &&) WHERE
status IN ('DRAFT','CONFIRMED')`.
- **Not the original holder:** CHECK via trigger, `substitute_person_id <>` the occurrence's
  `person_id`.
- **Valid substitute assignment:** trigger checks it is current on the occurrence's
  `local_date` and in the same program [Decision S12].
- **Revisions:** `coverage_assignment_revisions`, append-only.

### 2.8 `overlap_authorizations`

| Column                                                   | Rule                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `id`, `person_id`                                        |                                                                                                      |
| `assignment_a_id`, `assignment_b_id`                     | Composite FKs with `person_id`; CHECK `assignment_a_id < assignment_b_id`                            |
| `kind`                                                   | `overlap_authorization_kind`                                                                         |
| `valid_from`, `valid_to`                                 | date; `STANDING` has `valid_to` NULL; `TEMPORARY` requires both; `ONE_TIME` uses the occurrence list |
| `compatibility_statement`                                | varchar(500), required                                                                               |
| `reason`                                                 | varchar(500), redacted                                                                               |
| `approved_by_id`, `approved_at`                          | Trigger: the approver's linked Person ≠ `person_id`                                                  |
| `status`, `revoked_by_id`, `revoked_at`, `revoke_reason` |                                                                                                      |
| `version`                                                |                                                                                                      |

- **`overlap_authorization_occurrences`** (for `ONE_TIME`): `(authorization_id,
occurrence_id)`.
- **Indexes:** `(person_id, status)`, `(assignment_a_id, assignment_b_id)`.

### 2.9 `notifications`

`id`, `recipient_user_id` (FK users), `kind`, `subject_type`, `subject_id`, `local_date`,
`summary` (built from ids at read time; no stored free text), `created_at`, `read_at`.

**Index:** `(recipient_user_id, created_at DESC)`.

Never deleted [Decision S26].

## 3. Derived views (no table)

| Projection             | Definition                                                                                                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published occurrence   | Join `shift_occurrences` to `shift_occurrence_revisions` on `published_revision`                                                                                                                                                                |
| Expected work segments | For published, non-cancelled occurrences: the original interval minus the union of confirmed coverage intervals (`tstzmultirange` arithmetic, PostgreSQL ≥ 14 **[Existing: PostgreSQL 16]**), plus confirmed coverage intervals for substitutes |
| Person day union       | `range_agg` of a Person's expected segments: "unique scheduled time"                                                                                                                                                                            |
| Overlap list           | Self-join of a Person's live intervals on `&&`, excluding the same assignment, left-joined to authorizations                                                                                                                                    |

## 4. Migration strategy

- **Additive only.** New enums and tables. Nothing existing is altered except:
  - (Batch 3.2) the `assignments_schedule_guard` trigger, and the extended program
    deactivation check in the service;
  - (Batch 3.1) permission activation rows **[Existing pattern]**.
- **Extension:** `CREATE EXTENSION IF NOT EXISTS btree_gist`, if [Decision S11] is approved.
  This is available in standard PostgreSQL and Railway's image. It must be verified on the
  production provider before deployment (DEPLOYMENT checklist addition).
- **No backfill** (no schedule data exists).
- **Rollback:**
  - each batch's migration can be reversed by dropping its new objects, while no schedule data
    exists;
  - after data exists, rollback is forward-fix only (documented per batch).
- **Backup rehearsal:** new tables added to the fingerprint list in
  `scripts/backup-restore-rehearsal.sh` **[Existing pattern]**.
- **Truncate guards:** append-only tables get the Phase 2 truncate guards (M1 pattern).
