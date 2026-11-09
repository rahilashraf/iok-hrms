# IOK-HRMS — Phase 3 Planning Package: Scheduling & Supply Coverage

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.** Revision 3 is the approved baseline. Nothing is implemented.

- No migration, endpoint, page, permission activation or background process exists for
  Phase 3.
- Implementation starts only after IOK approves this design and the decisions it depends on
  ([`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)), and then separately authorizes each batch.

|                         |                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| Baseline                | `main` at `6878700c79d26cce1647bf0293c2c626ff256028` (Phase 2 accepted as code-complete) |
| Authorization           | Phase 3 planning, requirements analysis and architecture review only                     |
| Production restrictions | All Phase 2 restrictions remain in force (see [`ARCHITECTURE.md`](ARCHITECTURE.md) §0.3) |

## Start here

1. [`ARCHITECTURE.md`](ARCHITECTURE.md) §0: summary, the Phase 2 structures reused, and the
   conflicts with approved Phase 2 decisions.
2. [`ARCHITECTURE-REFINEMENTS.md`](ARCHITECTURE-REFINEMENTS.md) (Revision 2) and
   [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) (Revision 3, which governs where they differ).
   Revision 2 covers multi-person duties, database invariants, safeguarding tiers, assignment
   changes with future duties, undeliverable notifications, self-involved scheduling and Salah
   timetables. Revision 3 covers concurrency guarantees, the eligibility transition,
   exploratory coverage requests and Salah responsibility slots.
3. [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md): the decisions IOK must take, with the batch each one
   blocks.
4. [`ROADMAP.md`](ROADMAP.md): the proposed batches and their gates.

## Documents

| #   | Deliverable                                                                                                                                                                                                                                                           | File                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1   | Architecture: Phase 2 reuse, domain model, recurrence, time zones, lifecycles, publication and revisions, coverage, overlaps, eligibility, workforce-change handling, concurrency, frontend, notifications, Phase 4 and Phase 6 boundaries, performance, threat model | [`ARCHITECTURE.md`](ARCHITECTURE.md)                               |
| 1a  | Revision 2 refinements R1–R9 (owner review of PR #26)                                                                                                                                                                                                                 | [`ARCHITECTURE-REFINEMENTS.md`](ARCHITECTURE-REFINEMENTS.md)       |
| 1b  | Revision 3 clarifications R10–R14: concurrency (S11), eligibility transition (S34, S43), exploratory coverage (S42), Salah responsibility slots (S40)                                                                                                                 | [`ARCHITECTURE-CLARIFICATIONS.md`](ARCHITECTURE-CLARIFICATIONS.md) |
| 2   | Proposed PostgreSQL schema, constraints, triggers, indexes and migration strategy                                                                                                                                                                                     | [`DATA-MODEL.md`](DATA-MODEL.md)                                   |
| 3   | REST API contract proposals                                                                                                                                                                                                                                           | [`API-CONTRACTS.md`](API-CONTRACTS.md)                             |
| 4   | Permission and scope matrix, visibility projections                                                                                                                                                                                                                   | [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md)           |
| 5   | Test and acceptance plan (scenarios SA1–SA96), synthetic world, performance datasets                                                                                                                                                                                  | [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md)       |
| 6   | Batch roadmap and dependency graph                                                                                                                                                                                                                                    | [`ROADMAP.md`](ROADMAP.md)                                         |
| 7   | Decision register (S1–S43, including Revisions 2 and 3), compatibility changes C1–C7 and specification deviations                                                                                                                                                     | [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                           |
| 8   | S11 prerequisite: `btree_gist` verification on Railway PostgreSQL 17 (2026-11-09)                                                                                                                                                                                     | [`S11-VERIFICATION.md`](S11-VERIFICATION.md)                       |

## Labels

| Label             | Meaning                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| **[Confirmed]**   | Stated in `CLAUDE.md`, `HRMS-SPEC.md`, `DECISIONS.md`, `IMPLEMENTATION-PLAN.md` or an approved owner decision     |
| **[Existing]**    | Phase 1 or Phase 2 behaviour in `main`, reused unchanged                                                          |
| **[Proposal]**    | A design choice. All Phase 3 proposals were approved on 2026-11-08, with the conditions in `OPEN-DECISIONS.md` §0 |
| **[Decision Sn]** | A decision in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md); all S1–S43 were approved on 2026-11-08 (§0)               |
| **SDn**           | A proposed deviation from the conceptual entities in `HRMS-SPEC.md` §3 ("Scheduling")                             |

## Naming used consistently across the package

| Concept                              | Name                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Recurring pattern for one assignment | `ScheduleTemplate` (table `schedule_templates`)                                                            |
| One dated duty                       | `ShiftOccurrence` (`shift_occurrences`) with append-only `ShiftOccurrenceRevision`                         |
| A publication act                    | `SchedulePublication`                                                                                      |
| A need for cover                     | `CoverageRequirement`                                                                                      |
| A substitute covering an interval    | `CoverageAssignment`                                                                                       |
| Approval of overlapping duties       | `OverlapAuthorization`                                                                                     |
| In-app notice                        | `Notification`                                                                                             |
| The Phase 4 read contract            | `ExpectedWorkSegment` (a derived projection, not a table)                                                  |
| Permissions (activated)              | `schedules.read`, `schedules.manage` (reserved since Phase 1)                                              |
| Permissions (proposed new)           | `schedules.publish`, `schedules.approve_overlap`, `schedules.read_coverage_terms` [Decision S10, S15, S27] |

## What Phase 3 does not do [Confirmed]

- No attendance, presence confirmation, kiosk or clock-in (Phase 4).
- No hours, pay, rates, payable entries or payroll (Phase 6).
- No leave or self-service unavailability requests (Phase 8).
- No email, SMS or push delivery; no email provider is configured (B13-7).
- No deployment, no production migration, no Google Workspace configuration, no production
  document storage, no production linked-account recovery, no duplicate-record merging.
