# Phase 3 Roadmap (Proposal)

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.** The eight batches are **approved for planning only**; no batch has started. Each batch needs explicit owner authorization. Each ends
with:

- a pull request;
- the 15-check local verification **[Existing]**;
- an independent security review;
- **separate merge approval**.

The order is backend first, then frontend after the relevant backend is merged, then
integration and acceptance **[Confirmed]**.

## Dependency graph

```
3.1 Foundation API ──▶ 3.2 Publication & workforce impact API ──▶ 3.3 Overlaps API ──▶ 3.4 Coverage API ──▶ 3.5 Notifications & Phase 4 contract API
        │                          │                                   │                     │                          │
        └──────────────▶ 3.6 Calendar, templates & publish UI ◀────────┘                     │                          │
                                                   └──────────────▶ 3.7 Coverage, overlaps, My schedule & notifications UI ◀┘
                                                                                     │
                                                                                     ▼
                                                                3.8 Integration, performance, security & acceptance
```

## Batches

### 3.1 Scheduling foundation API

| Aspect              | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Templates (CRUD, activate, extend, end); materialization; one-off and bulk one-off occurrences; occurrence edits as revisions (draft); wall-time conversion and DST rules; attribution; read endpoints (`occurrences`, `templates`, revisions); scope predicate + age protection; activate `schedules.read` and `schedules.manage`                                                                                                                                  |
| Depends on          | Decisions S1–S6, S11, S18, S19, S23, S25, S27 (partly), S29–S31                                                                                                                                                                                                                                                                                                                                                                                                     |
| Database impact     | New enums; `schedule_templates` (+ revisions), `shift_occurrences`, `shift_occurrence_revisions`, `schedule_exceptions`; `btree_gist` + exclusion (S11); append-only and truncate guards; containment trigger; permission activation rows                                                                                                                                                                                                                           |
| Expected tests      | Unit: converter (every DST case, 2026–2030 transitions, overnight, ambiguous and nonexistent), recurrence expansion (property tests); contract tests. Integration: CRUD, materialization idempotency, exclusion, containment, scope matrix and **schedule parity test**, age protection, own-schedule refusal, route protection, catalogue. Concurrency: double materialize, concurrent edits (`409`). Performance: materialize and calendar queries at S31 volumes |
| Owner approval gate | **Separate implementation authorization** (decisions approved 2026-11-08); **`btree_gist` provider check recorded first (S11 condition, OPEN-DECISIONS §0.4)**; merge approval                                                                                                                                                                                                                                                                                      |

### 3.2 Publication, revisions and workforce impact API

| Aspect              | Content                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Publication preview and publish (all or nothing, idempotent); published versus working views; discard change; started-duty rule; **Phase 2 integration**: `SCHEDULE_IMPACT` on assignment end, cancel, start change, transfer and engagement end, with `scheduleResolution`; move future duties; program deactivation guard; `schedules.publish`                                              |
| Depends on          | 3.1 merged; S7, S8, S10 (publish part), S16, S17, S24, S26, S27                                                                                                                                                                                                                                                                                                                               |
| Database impact     | `schedule_publications`, `schedule_publication_items`; `assignments_schedule_guard` trigger; permission row                                                                                                                                                                                                                                                                                   |
| Expected tests      | Publication blocked and acknowledged paths; idempotent replay; employees see only published revisions; revision immutability; every assignment-change path (end, cancel, transfer, engagement end, position change) with and without resolution; the trigger blocks bypass; **Phase 2 suites unchanged and green**; races: publish versus edit, publish versus assignment end, double publish |
| Owner approval gate | Separate implementation authorization (decisions and C2/C3/C7 approved 2026-11-08); merge approval                                                                                                                                                                                                                                                                                            |

### 3.3 Overlap detection and authorization API

| Aspect              | Content                                                                                                                                                                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Overlap detection (draft flags, publication block); authorizations (standing, temporary, one-time); revoke with affected list; cross-program minimal "busy" view; `schedules.approve_overlap`                                                              |
| Depends on          | 3.2 merged; S9, S10                                                                                                                                                                                                                                        |
| Database impact     | `overlap_authorizations`, `overlap_authorization_occurrences`; GiST person index                                                                                                                                                                           |
| Expected tests      | Scenario A end to end; adjacency is not an overlap; DST-night overlaps; self-approval and holder approval refused; approvals need both programs; revocation blocks the next publish; cross-program leak tests; races: approve versus revoke versus publish |
| Owner approval gate | Separate implementation authorization (decisions approved 2026-11-08); merge approval                                                                                                                                                                      |

### 3.4 Coverage API

| Aspect              | Content                                                                                                                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Requirements (full or partial), candidates, coverage assignments (draft, publish-confirm, release, cancel), derived requirement status, eligibility rules and snapshots, pay-arrangement category, unscheduled coverage (Scenario F); `schedules.read_coverage_terms`                                       |
| Depends on          | 3.3 merged; S12–S15, S20, S22, S28                                                                                                                                                                                                                                                                          |
| Database impact     | `coverage_requirements`, `coverage_assignments` (+ revisions); exclusions; containment and not-original-holder triggers                                                                                                                                                                                     |
| Expected tests      | Scenarios B, C and F; multiple substitutes; release and re-open; eligibility blocks and warnings; snapshot immutability; volunteer-for-paid refused; substitute in another program (S12 path); visibility projections; races: two managers covering one interval, coverage versus substitute assignment end |
| Owner approval gate | Separate implementation authorization (decisions approved 2026-11-08); merge approval                                                                                                                                                                                                                       |

### 3.5 Notifications and Phase 4 contract API

| Aspect              | Content                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope               | In-app notifications (transactional, `NotificationChannel` seam); `/me/schedule`; `/me/notifications`; `ExpectedWorkSegment` service and endpoint                                                            |
| Depends on          | 3.4 merged; S20, S21                                                                                                                                                                                         |
| Database impact     | `notifications`                                                                                                                                                                                              |
| Expected tests      | Recipients per event; no protected content; unlinked Persons; rollback writes no notification; segment derivation (Scenarios A–D), half-open intervals, authorized overlaps listed, published revisions only |
| Owner approval gate | Separate implementation authorization (decisions approved 2026-11-08); merge approval                                                                                                                        |

### 3.6 Calendar, templates and publication UI

| Aspect              | Content                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Navigation; calendar (week, day, month, agenda below 768 px); duty drawer and history; template editor with previews (DST); exceptions; publish centre; person profile Schedule section |
| Depends on          | 3.1–3.2 merged (3.3 for overlap badges)                                                                                                                                                 |
| Database impact     | None                                                                                                                                                                                    |
| Expected tests      | Unit (formatting, DST labels); browser: create template → publish → employee view; pending change diff; blocked publication; axe and reflow on every page and dialog; screenshots       |
| Owner approval gate | UX review; merge approval                                                                                                                                                               |

### 3.7 Coverage, overlaps, My schedule and notifications UI

| Aspect              | Content                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| Scope               | Coverage board and substitute picker; overlap list and approval dialog; My schedule; notification bell |
| Depends on          | 3.3–3.5 merged                                                                                         |
| Database impact     | None                                                                                                   |
| Expected tests      | Browser: Scenarios A–F; acknowledgement flows; employee views; accessibility; mobile                   |
| Owner approval gate | UX review; merge approval                                                                              |

### 3.8 Integration, performance, security and acceptance

| Aspect              | Content                                                                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope               | Acceptance matrix SA1–SA60 with evidence; cross-module lifecycle browser test; Phase 3 performance smoke (S31 volumes); backup rehearsal coverage; independent security review; Phase 3 acceptance report |
| Depends on          | 3.1–3.7 merged                                                                                                                                                                                            |
| Database impact     | None expected (fixes only)                                                                                                                                                                                |
| Expected tests      | Full 15 checks; doubled browser run (rerun safety); performance report in `docs/perf/`                                                                                                                    |
| Owner approval gate | Final Phase 3 acceptance (separate from merge). Phase 4 needs separate authorization                                                                                                                      |

## Notes

- **No batch introduces** attendance, presence confirmation, kiosks, hours, pay, leave, email
  delivery or deployment **[Confirmed]**.
- **Fallback if the owner prefers fewer batches:** 3.2 and 3.3 can merge into one batch, and
  so can 3.6 and 3.7. The order is unchanged.
- **Phase 2 regression is a gate for every batch.** Only Batch 3.2 changes Phase 2 behaviour,
  and only when schedule data exists.

## Revision 2 changes to batch scope

| Batch | Added by Revision 2                                                                                                                                                                                                                                                        | Decisions                         |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 3.1   | Invariants I1, I2, I6 with deferrable constraints (Option A, `btree_gist`; if unavailable, Batch 3.1 stops pending a separate owner decision); published-interval columns; duty groups and group templates; series keys and timetable upsert API                           | S1, S11, S33, S40, S23            |
| 3.2   | Schedule-impact preview, token and resolutions (`ATTRIBUTE_TO_SUBSTITUTE`, `REASSIGN`, `MOVE_WITH_ASSIGNMENT`, …); `SUCCESSION` origin; exclusive lock for impact (C7); cancellation rule; self-involvement rules, "awaiting other publisher" queue, configuration warning | S16, S17, S29, S36, S37, S39, S41 |
| 3.4   | `eligibility_requirements.enforcement` (C6, Phase 2 table and API); three-tier checks; holders checked at publication; I3–I5; holder released by requirement, `UNCOVERED` gaps; `SUPERSEDED` statuses                                                                      | S13, S34, S35, S42                |
| 3.5   | Person-addressed notifications; undeliverable flags and acknowledgement; `UNCOVERED` segments and `dutyGroupId` in the Phase 4 contract                                                                                                                                    | S21, S38, S42                     |
| 3.6   | Timetable grid (fill tools, paste parsing, diff preview); duty-group display                                                                                                                                                                                               | S23, S33, S40                     |
| 3.7   | Impact-resolution dialog (from the Phase 2 assignment pages); undeliverable warnings; "awaiting other publisher" queue                                                                                                                                                     | S36, S38, S39                     |

**Pre-3.1 checklist item (documentation, no prototype; S11, `OPEN-DECISIONS.md` §0.4):**

- **Option A (`btree_gist` exclusion constraints) is the approved, preferred approach.**
- **Before Batch 3.1:** confirm that the intended PostgreSQL provider supports `btree_gist`
  and that the designated migration role has permission to install it. Record the result in
  `DEPLOYMENT.md` and in the Batch 3.1 notes.
- **If Option A is unavailable, implementation stops** pending a separate owner decision. The
  provider limitation, the technical alternatives and the fallback's limitations (R10.3–R10.4)
  are presented for that decision.
- **Option B (the trigger-based fallback) is not automatically approved.** It may be used
  only after explicit owner approval, and only with the R10.6 concurrency, invariant and
  mutation tests.

## Revision 3 changes to batch scope

| Batch | Added by Revision 3                                                                                                                                                                                                                                                                    | Decisions     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 3.1   | Concurrency test suite R10.6 (T1–T10; Option B-specific items only if Option B is separately approved); `schedule_invariant_violations` view; trigger rules (VOLATILE, lock-then-search, isolation guard for Option B); responsibility slots (I8, I9) and the slot-keyed timetable API | S11, S40      |
| 3.4   | Three-state enforcement, classification report, classification endpoint, one-way activation (C6 refined); `organization.manage_safeguarding`; `EXPLORING`/`RELEASED` requests, `PROPOSED` coverage                                                                                     | S34, S42, S43 |
| 3.5   | `coverSought` flag; expected work from published `RELEASED` only                                                                                                                                                                                                                       | S42           |
| 3.6   | Timetable grid with congregation columns and joint holders; slot reassignment versus coverage choice                                                                                                                                                                                   | S40           |
| 3.7   | Classification report and activation pages (Owner); "explore cover" versus "release holder" UI                                                                                                                                                                                         | S34, S42, S43 |

**Pre-enforcement operator procedure (R11.3):** this is a deployment checklist item for any
environment with real data. Activation is never automatic.
