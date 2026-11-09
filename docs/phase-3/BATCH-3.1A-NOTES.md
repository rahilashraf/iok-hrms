# Phase 3, Batch 3.1A — Core Scheduling (Backend)

Scope: the backend for weekly schedule templates, their materialized duties, one-off and bulk
duties, draft edits and cancellations as revisions, wall-time and DST conversion, reads, the
schedule scope predicate, the `btree_gist` database guarantees (S11 Option A) and refusal-only
Phase 2 lifecycle guards. Authorized 2026-11-09 on `main` at `5cf5a63`. **Backend only:** no
3.1A frontend, no Batch 3.1B, no publication (3.2). Verification:
[`BATCH-3.1A-LOCAL-VERIFICATION.md`](BATCH-3.1A-LOCAL-VERIFICATION.md); security review:
[`BATCH-3.1A-SECURITY-REVIEW.md`](BATCH-3.1A-SECURITY-REVIEW.md); performance:
[`../perf/phase-3-3.1a.md`](../perf/phase-3-3.1a.md).

| Status                         | Answer                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Implemented and tested locally | **Yes**, on a disposable local PostgreSQL **17.11** with a non-superuser migration owner (synthetic data only)                     |
| Deployed                       | **No.** No Railway, production or CI change                                                                                        |
| Employees see schedules        | **No.** Nothing is published before Batch 3.2; readers without working access see published revisions only (none exist yet)        |
| Lifecycle resolutions (C2)     | **Refusal only.** Phase 2 changes that would strand duties or templates answer `409 SCHEDULE_IMPACT`; resolutions are Batch 3.2    |
| S11 provider check             | `btree_gist` verified on Railway PostgreSQL 17.11 (branch `docs/phase-3-s11-verification`, not merged); used here as evidence only |

## Decisions applied

S1 (one assignment per duty, SD1/C4), S2/SD3 (structured weekly rule: weekdays, every 1–4 weeks,
anchor week), S3 (26-week horizon = 182 days, explicit idempotent extend, 28-day horizon
warning, no worker), S4 (≤ 24 h, `endDayOffset` 0/1), S5 (organization time zone, SD2/C5; gap
→ shifted forward and `DST_SHIFTED`; fold → first instant and `DST_AMBIGUOUS_RESOLVED`; real
length differs from wall length → `DST_DURATION_CHANGED`), S6 (attribution = local date of the
start), S7/SD5 (append-only exception records plus revisions), S8 (≤ 93-day list range), S11
(Option A: deferrable `btree_gist` exclusions, invariant view, R10.6 suite), S17 (a duty's
program and position are frozen at creation), S19/P22 (ended assignments organization-wide
only), S23 (bulk ≤ 200), S24 (started duties: exception by organization-scope managers only),
S25 (Payroll has no schedule access), S29/S39/R6 (one's own duties: draft only, marked
`self_prepared`), S31 (performance volumes), C1, P3 (refusal-only guards in 3.1A).

## What was built

### Database (six forward-only migrations)

| Migration                                       | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261116120000_btree_gist`                     | `CREATE EXTENSION IF NOT EXISTS btree_gist` (trusted extension: the non-superuser database owner may create it on PostgreSQL ≥ 13)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `20261116130000_scheduling_core`                | Enums; `schedule_templates` (+ `schedule_template_revisions`, JSONB snapshot per revision), `shift_occurrences` (+ typed `shift_occurrence_revisions`), `schedule_exceptions` (FK to the exact revision); `UNIQUE (assignments.id, person_id)` for the composite FK; CHECKs (interval ≤ 24 h, origin, flags, publication pointer); **I1** `shift_occurrences_assignment_no_overlap` and **I2** `shift_occurrences_published_no_overlap` (`EXCLUDE USING gist … DEFERRABLE INITIALLY DEFERRED`, half-open ranges); append-only/no-delete/no-TRUNCATE triggers; BEFORE guards (immutability, creation consistency); deferred commit checks (I6 containment with the assignment `FOR SHARE`; working copy = its revision snapshot; published columns = the published revision) |
| `20261116140000_schedule_lifecycle_guards`      | Deferred `assignments_schedule_guard`: an assignment's dates, status or program cannot change so that a live duty or a draft/active template falls outside it (the database backstop of the service guards)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `20261116150000_schedule_invariant_view`        | `schedule_invariant_violations(invariant, entity_type, entity_id, detail)`: I1, I2, I6 (duties), I6T (templates), REV, PUB, TPL. Always empty; the R10.6 suite and the restore rehearsal (T9) check it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `20261116160000_activate_schedules`             | `schedules.read` and `schedules.manage`: `RESERVED` → `ACTIVE`; the `schedules.manage` description no longer mentions publication or overlap authorization (S10 moved those to separate keys). Role memberships unchanged (OWNER and ADMIN hold both; EMPLOYEE holds `schedules.read` at SELF, which does not reach `/schedules`)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `20261116170000_schedule_cancellation_category` | Owner decision D2: enum `schedule_cancellation_category`; nullable `cancellation_category` on `shift_occurrence_revisions` (only on a `CANCELLED` revision with change reason `CANCELLED`) and `schedule_exceptions` (only on `CANCELLED_DATE`), each guarded by a CHECK. No existing row changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

All six apply as the non-superuser owner; `prisma migrate diff` reports no drift. The Option B
fallback (deferred triggers + advisory locks) is **not** implemented (S11; T7 excluded).

### API (`apps/api/src/scheduling/`, routes under `/api/v1/schedules`)

| Area      | Routes                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Templates | `GET /templates`, `GET /templates/:id` (with revisions), `POST /templates` (idempotent; returns an 8-week preview, writes no duty), `PATCH /templates/:id`, `POST …/activate`, `…/extend`, `…/end`, `…/cancel`                                                |
| Duties    | `GET /occurrences?from&to&…&cursor&limit`, `GET /occurrences/:id`, `GET /occurrences/:id/revisions`, `POST /occurrences` (idempotent), `POST /occurrences/bulk` (idempotent, ≤ 200, all or nothing), `PATCH /occurrences/:id`, `POST /occurrences/:id/cancel` |

- **Writes** declare `schedules.manage` for a resource; inside the transaction (shared
  access-control lock, grants re-read) the service requires `schedules.manage` to cover the
  assignment **and** `workforce.read` to cover its Person, with age protection. Hidden → `404`;
  visible but not manageable → `403` (audited `access.denied`). `schedules.manage` without its
  dependencies confers nothing (B13-4, fail closed).
- **Lock order** (ARCHITECTURE §10): access lock (shared) → Person `FOR UPDATE` → assignment
  `FOR SHARE` → template `FOR UPDATE` → duties (ascending id) `FOR UPDATE`. Every schedule write
  of one Person is serialized, so the service's own overlap and containment checks are exact;
  the deferred constraints are the backstop. Commit-time `23P01` and deadlock (`40P01`) map to
  `409 CONFLICT`.
- **Template lifecycle:** `DRAFT → ACTIVE → ENDED`, or `CANCELLED` (entered in error; refused
  once a duty started or was published). Activation and extension materialize up to 26 weeks;
  invalid dates (for example a DST-impossible overnight) are skipped and reported. Editing an
  `ACTIVE` template regenerates future, not-started, not-detached duties from `effectiveFrom`
  (revisions), cancels dates the new rule drops (`TEMPLATE_CHANGED`), materializes added
  dates, and reports detached duties as `conflicts` (never overwritten).
- **Duty edits** create the next revision. Editing or cancelling a template duty detaches it
  and records a `TIME_CHANGED`/`LOCATION_CHANGED`/`CANCELLED_DATE` exception; a one-off with
  `templateId` records `ADDED_DATE`. A started duty (start ≤ now) is refused with
  `409 OCCURRENCE_STARTED` unless `exception: true` **and** organization-scope
  `schedules.manage` (else `403`, audited).
- **Reads:** one SQL predicate for lists and single reads (parity test). Managers (working
  access) see the working copy; other readers see published revisions only. Templates need
  working access ("templates (managers)", PERMISSIONS-AND-SCOPES §1). Cursor pagination is
  keyset on `(local_date, start_at, id)`.
- **Audit:** `schedule.template.created|changed|activated|ended|cancelled`,
  `schedule.occurrences.materialized`, `schedule.occurrence.created|changed|cancelled`,
  `schedule.exception.recorded`, with reasons; revision notes are redacted at rest.

### Refusal-only lifecycle guards (P3; resolutions are C2, Batch 3.2)

`assertNoScheduleImpact` (`scheduling/schedule-impact.ts`) runs inside the existing Phase 2
transactions, after their row locks, and answers `409 SCHEDULE_IMPACT` with
`scheduleImpact {change, occurrences, templates, earliestDate}`:

| Phase 2 operation                              | Change                | Stranded                                                      |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------- |
| End an assignment                              | `END`                 | live duties after the end date; open-ended or later templates |
| End an engagement (its assignments end)        | `END`                 | as above, per assignment                                      |
| Cancel an assignment / an upcoming engagement  | `CANCEL`              | every live duty and draft/active template                     |
| Change an assignment's program                 | `TRANSFER`            | every live duty and template (program frozen, S17)            |
| Move an assignment's start later / end earlier | `START_LATER` / `END` | duties and templates outside the new dates                    |

With no schedules nothing changes (Phase 2 suites unchanged and green). Program deactivation
was already refused while active assignments exist, which covers C3 for 3.1A.

## Owner decisions (review of PR #27, 2026-11-09)

| #           | Decision                                                                                                                                                                             | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1          | **Approved.** Template-date uniqueness ignores cancelled duties; regeneration cancellations may be recreated; individually cancelled or detached duties are never silently recreated | `shift_occurrences_template_date_key`: `EXCLUDE USING btree (template_id WITH =, occurrence_date WITH =) WHERE status <> 'CANCELLED'` (equality only, so equivalent to a partial unique index; Prisma reports a partial index as drift). Materialization skips dates with a live or detached duty. Tested: drop/re-add a weekday recreates only regeneration-cancelled dates; a second live duty is refused immediately; 50 concurrent races commit exactly one                                                                                                                                            |
| D2          | **Revised:** structured cancellation category plus the mandatory free-text reason                                                                                                    | `reasonCategory` (ILLNESS, ABSENCE, SCHEDULE_CHANGE, PROGRAM_CHANGE, ASSIGNMENT_ENDED, ENTERED_IN_ERROR, OTHER) required on `POST /occurrences/:id/cancel`; stored on the cancelling revision and the `CANCELLED_DATE` exception (migration `20261116170000_schedule_cancellation_category`, CHECKs: only on cancellations), returned in revisions, in the audit details. Template-driven cancellations (template change, end, cancel) keep their own change reason and no category                                                                                                                        |
| D3          | **Approved, then refined (2026-11-09):** an `ADDED_DATE` is a date **outside** the template's recurrence rule                                                                        | Template locked and checked to belong to the same assignment (else `404`), draft or active, date within its dates. A date with a non-cancelled duty of the template (materialized or added) is `409 OCCURRENCE_ALREADY_SCHEDULED`; a date the rule includes is `400` even before materialization; an individually cancelled or detached date is `409 CONFLICT` (never silently restored). A date the rule no longer produces (cancelled by a rule change, not detached) may be added. All ordinary checks (authorization, assignment, location, overlap, backfill) apply; `ADDED_DATE` exception and audit |
| D4          | **Approved for 3.1A.** Program transfer refused while live duties exist                                                                                                              | Unchanged (`409 SCHEDULE_IMPACT`, `TRANSFER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D5          | **Revised:** historical one-offs rejected by default; explicit audited backfill by an organization-wide manager; never one's own duty; no attendance, hours or payroll               | A duty whose start ≤ now is refused (`409 OCCURRENCE_STARTED`) unless `backfill: true`; then organization-scope `schedules.manage` (else `403`, audited `schedule:backfill`) and not the holder (`403`, `schedule:own_backfill`). Recorded as a `CORRECTION` revision, audited with `backfill: true` and the mandatory reason. Materialization and template regeneration never create or move a duty into the past (skipped and reported). Nothing outside the schedule tables is written                                                                                                                  |
| I1          | **Revised:** no schedule-derived details for callers without `schedules.read`                                                                                                        | `assertNoScheduleImpact` takes the caller; counts and the earliest date are returned only when `schedules.read` (the read predicate, age protection included) covers every affected assignment. Otherwise `409 SCHEDULE_IMPACT` with a generic message and no extension                                                                                                                                                                                                                                                                                                                                    |
| Performance | **Conditional:** more S31 measurements, p50/p95, inexpensive optimizations; the 300 ms target stays                                                                                  | Duties and their revision snapshots are now inserted by one set-based SQL statement (UUIDv7 ids). Daily 26-week materialization on S31 data: **p50 139 ms / p95 150 ms over 20 runs** (was 305–325 ms). See the performance report                                                                                                                                                                                                                                                                                                                                                                         |

Review follow-up I4 (work-location consistency) is fixed: every way a duty gets a location
(explicit, defaulted from the template or the assignment, materialized, regenerated, edited)
requires an ACTIVE location linked to the program on the duty's date. One-off and bulk requests
answer `400`; materialization and regeneration skip and report the date.

Other recorded items: D6 (readers without working access see published revisions only;
templates need working access) and D7 (a concurrent exclusion loser may be reported as `40P01`
instead of `23P01`; exactly one commits; services map both to `409`).

## Not in this batch

Frontend (3.1A UI), 3.1B (responsibility slots I8/I9, timetable API), publication and
`/me/schedule` (3.2/3.5), coverage (I3–I5, T6 coverage races; 3.3), overlap authorization
across assignments (3.3), lifecycle resolutions and the exclusive lock (C2, C7; 3.2).
