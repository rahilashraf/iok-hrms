# Phase 3, Batch 3.2 — Publication, Revisions and Workforce Impact (Backend)

Scope: the schedule **publication engine** (preview, atomic and idempotent publication,
history, working versus published views, discarding a pending change), **self-involvement**
(R6, S39), and **workforce impact** on Phase 2 changes (R4, S16, S17, S36, S37, S41).
Authorized 2026-11-10 on `main` at `072e6dd8` (the Batch 3.1B squash merge, PR #28).
**Backend only:** no overlap authorization engine (3.3), no coverage (3.4), no notifications
(3.5), no frontend (3.6). Verification:
[`BATCH-3.2-LOCAL-VERIFICATION.md`](BATCH-3.2-LOCAL-VERIFICATION.md); security review:
[`BATCH-3.2-SECURITY-REVIEW.md`](BATCH-3.2-SECURITY-REVIEW.md); performance:
[`../perf/phase-3-3.2.md`](../perf/phase-3-3.2.md).

## Precise scope

| In scope (implemented)                                                                                                                                                | Deferred (documented, not substituted)                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Preview (added, changed, cancelled; blocking problems; warnings; self-involvement), publish (all or nothing, `Idempotency-Key` required), history, empty publications | Overlap authorization and its publication block (3.3)                                                                              |
| Working versus published views; drafts never change what employees see; discard-change                                                                                | Coverage: H2, H3, S1, `ATTRIBUTE_TO_SUBSTITUTE`, `RELEASE`, `REASSIGN_COVERAGE`, `SUPERSEDED` (3.4)                                |
| `schedules.publish` (ORGANIZATION, PROGRAM; OWNER and ADMIN, S27); self-involvement; the awaiting-other-publisher queue                                               | Eligibility and safeguarding checks at publication and on REASSIGN targets (`SAFEGUARDING_REQUIREMENT_UNMET`, `NOT_ELIGIBLE`; 3.4) |
| `409 SCHEDULE_IMPACT` with an impact token on assignment end, cancel, later start, transfer, engagement end and cancel; `GET /assignments/:id/schedule-impact`        | Notifications and `UNDELIVERABLE_RECIPIENTS` (3.5); `/me/schedule` (3.5)                                                           |
| Resolutions `CANCEL`, `REASSIGN`, `MOVE_WITH_ASSIGNMENT` (+ `slotDuties`), templates ended or copied, automatic `IMPACT_RESOLUTION` publication, one transaction      | Authorized time corrections of slot duties (SM5): still refused; **owner decision outstanding**                                    |
| `move-future-duties` (S16 helper); program deactivation refused while future duties exist (C3)                                                                        | Frontend (3.6)                                                                                                                     |

## Owner decisions taken before implementation (2026-11-10)

| ID  | Question                                               | Decision (implemented)                                                                                                                                                      |
| --- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W   | Which publication warnings exist in 3.2?               | `SELF_PREPARED` (items drafted by their holder) and `STARTED_DUTY_CHANGE` (a change to a duty whose working or published start has passed). Both need `acknowledgeWarnings` |
| ST  | An END or later start that would strand a started duty | Refused `409 ASSIGNMENT_HAS_STARTED_DUTIES` (as S37 for CANCEL). Started duties are never changed by a resolution                                                           |
| TR  | Where does a transfer cut?                             | At "not yet started": unstarted duties are resolved; started duties keep the old program. I6 is relaxed **only** for started duties whose program differs                   |
| SL  | Transfer with `MOVE_WITH_ASSIGNMENT` and slot duties   | An explicit `slotDuties` choice (`CANCEL`, or `REASSIGN` within the slot's program) is required; otherwise `400`                                                            |

## Design choices made while implementing (owner confirmation requested)

These follow from the approved documents but were not spelled out there. Each is listed in
`OPEN-DECISIONS.md` §11 as **Confirmation requested**.

| ID     | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P32-1  | **Authorized set.** A publisher publishes only what they may publish: `schedules.publish` covering the duty's assignment with its frozen program, the duty visible to them (`schedules.read`), and age protection allowing the Person (`workforce.read_minors`). A unit with any member outside that set is withheld **silently** (no item, no count below organization scope; F3); naming such a duty gives `NOT_PENDING`, indistinguishable from an unknown id      |
| P32-2  | **Organization-managed slots** (and their duties) are published by organization-scope publishers only, matching SM1                                                                                                                                                                                                                                                                                                                                                   |
| P32-3  | **Units.** A slot and its pending duties, and a reassignment's predecessor and successor, publish together; naming one duty publishes its unit                                                                                                                                                                                                                                                                                                                        |
| P32-4  | **Self-involvement** (R6.3 versus API-CONTRACTS §9.4): §9.4 governs. A unit containing the publisher's own duty gives `422 PUBLICATION_BLOCKED` (`SELF_INVOLVED`) unless `excludeSelfInvolved: true`, also when it is named in `occurrenceIds`                                                                                                                                                                                                                        |
| P32-5  | **Blocking problems** in 3.2: `SELF_INVOLVED`, `PUBLISHED_OVERLAP` (I2 precheck; the deferred constraint is the backstop) and `NOT_PENDING`                                                                                                                                                                                                                                                                                                                           |
| P32-6  | **Pending** = working revision ≠ published revision, except a never-published cancelled draft (nothing to publish). Change kind: `ADDED` (never published), `CANCELLED`, otherwise `CHANGED`                                                                                                                                                                                                                                                                          |
| P32-7  | **Discard-change** writes a revision restoring the published values (reason `DISCARDED`) and a publication of the new kind **`DISCARD`** that moves the published pointer to it (employees see no change). This keeps "pending ⇔ revision ≠ published revision" and "every published revision is backed by a publication item" true everywhere. Slot duties are refused (timetable path); a started duty only as the organization-scope exception with a reason (S24) |
| P32-8  | **History** (`GET /schedules/publications?programId`) needs `schedules.read` covering the program; `itemCount` counts only items the reader may see; items of organization-managed slots count only at organization scope (F3)                                                                                                                                                                                                                                        |
| P32-9  | **Awaiting-other-publisher queue**: pending `self_prepared` duties the caller may publish, excluding the caller's own; `startsWithin72h` flagged. The preview's `selfInvolved.otherPublisherAvailable` is the R6.4 configuration warning (advisory: another active account with `schedules.publish` at organization scope or for the program, not linked to the caller's Person)                                                                                      |
| P32-10 | **Resolution authority**: `schedules.manage` (working access) over every affected assignment and duty, and over the transfer's new program, in addition to the Phase 2 requirement. The automatic `IMPACT_RESOLUTION` publication does **not** require `schedules.publish`: it is required by I6 (a published live duty outside its assignment is invalid) and authorized by the resolution itself (R4.7)                                                             |
| P32-11 | **Successor values**: a published original's successor copies its **published** revision and is published with it; an unpublished pending change on the original is not published by a resolution (it stays in the original's history). A draft's successor copies the working values and stays a draft                                                                                                                                                               |
| P32-12 | **Templates on a later start**: a draft template that starts before the new start is cancelled and copied as a draft from the new start; an **active** template that started before it has no safe automatic resolution and keeps the 3.1A refusal (`409 SCHEDULE_IMPACT`: end it and create a new one)                                                                                                                                                               |
| P32-13 | **Transfer templates**: an active template that has started is ended today and copied as a `DRAFT` from tomorrow in the new program; others are cancelled and copied. Copies have no work location unless the program is unchanged                                                                                                                                                                                                                                    |
| P32-14 | **Coverage-dependent fields are refused**, not ignored: `scheduleResolution` is a strict object, so `partlyCovered`, `fullyCovered`, `providedCoverage` and `acknowledgeWarnings` give `400` until Batch 3.4/3.5                                                                                                                                                                                                                                                      |
| P32-15 | **Program deactivation** (C3) counts future duties live in the working copy or still published, before the existing usage checks                                                                                                                                                                                                                                                                                                                                      |

## Database (forward-only, additive)

`20261120120000_schedule_publication_enums` (alone, so later statements can use the values):
`schedule_change_reason` += `PUBLISHED`; `occurrence_origin` += `SUCCESSION`.

`20261120130000_schedule_publication`:

- **`schedule_publications`** (kind `MANUAL` / `IMPACT_RESOLUTION` / `DISCARD`; program and
  range required for `MANUAL`, range ≤ 93 days; flags; acknowledged warnings; item count;
  publisher; correlation id) and **`schedule_publication_items`** (publication, subject type
  `OCCURRENCE`/`SLOT`, subject id, revision, program, change). Both **append-only** (UPDATE,
  DELETE and TRUNCATE refused by triggers): publication history is immutable.
- **`schedule_impact_resolutions`** (append-only): change(s), assignments, cut-off, token,
  resolution, counts, publication, actor, correlation id.
- **Publication backing (new, all paths):** the deferred commit checks of duties and slots
  refuse a `published_revision` that no publication item names (`schedule_publication`). The
  existing checks still require the published columns to equal that revision's snapshot, so a
  published revision is immutable history and can only come from a publication.
- **Succession:** `origin = SUCCESSION` requires `succeeds_occurrence_id`; a successor follows a
  **cancelled** predecessor (`schedule_succession`, at commit). Slot duties may be `ONE_OFF` or
  `SUCCESSION`.
- **I6 relaxed for started duties only** (owner decision TR) in the duty commit check, the
  deferred `assignments_schedule_guard` and the invariant view: a live duty's program must
  equal its assignment's unless the duty has started.
- **Cancellation category** may now accompany reason `ASSIGNMENT_IMPACT` (R4.3), not only
  `CANCELLED`.
- **Invariant view** (`schedule_invariant_violations`): I6 as relaxed; new rows **PUBI** (a
  published revision without its publication item) for duties and slots. I1, I2, I8, I9, I9P
  and the published-columns check (PUB) unchanged.
- **`schedules.publish`** permission (ACTIVE, ORGANIZATION/PROGRAM, STANDARD, delegable), with
  `role_permissions` for OWNER and ADMIN only (S27). No other role gains anything.
- Backup/restore rehearsal: the three tables and their guards are fingerprinted and
  re-verified after restore.

**Lock order** (ARCHITECTURE §10 extended): access-control lock (shared; **exclusive** for a
resolution, C7) → idempotency key → program `FOR SHARE` (publication; deactivation takes it
`FOR UPDATE`) → the program's timetable advisory lock → Persons `FOR UPDATE` ascending → slots →
duties ascending. The publication plan is recomputed under the locks; the preview is advisory.

## API

| Method and path                                                                                            | Requirement                                                                                                                                    | Notes                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/publications/preview?programId&from&to`                                                    | `schedules.publish` covering the program                                                                                                       | Added / changed / cancelled items (with units, changed fields, started, self-prepared), blocking problems, warnings, `selfInvolved {count, otherPublisherAvailable}`                                              |
| `POST /schedules/publications`                                                                             | Same; `Idempotency-Key` required                                                                                                               | `{programId, from, to, occurrenceIds?, acknowledgeWarnings?, excludeSelfInvolved?}` → `201` publication; `422 PUBLICATION_BLOCKED` (`publicationProblems`); `409 WARNINGS_UNACKNOWLEDGED` (`publicationWarnings`) |
| `GET /schedules/publications?programId`                                                                    | `schedules.read` covering the program                                                                                                          | Newest 200, visible item counts                                                                                                                                                                                   |
| `GET /schedules/publications/awaiting-other-publisher`                                                     | `schedules.publish` (any covering scope)                                                                                                       | R6.4 queue                                                                                                                                                                                                        |
| `POST /schedules/occurrences/:id/discard-change`                                                           | `schedules.manage` (write path)                                                                                                                | `{version, exception?, reason?}` → the duty (working view)                                                                                                                                                        |
| `GET /assignments/:id/schedule-impact?change&date&toProgramId`                                             | `assignments.manage` covering the assignment (counts); items need schedule access; the token needs `schedules.manage` over every affected duty | Categories H1 and T (H2, H3, S1 always empty until 3.4); `blockedByStartedDuties`                                                                                                                                 |
| `POST /schedules/assignments/:id/move-future-duties`                                                       | `schedules.manage` over both assignments (same Person); `Idempotency-Key`                                                                      | Cancels and recreates unstarted duties from `fromDate` on another assignment of the same Person; slot duties refused                                                                                              |
| `PATCH /assignments/:id`, `POST /assignments/:id/end`, `…/cancel`, `POST /engagements/:id/end`, `…/cancel` | Phase 2 requirement unchanged                                                                                                                  | New optional `scheduleResolution`; `Idempotency-Key` required with it (replay header set); without schedule data they behave exactly as before                                                                    |

New error codes: `422 PUBLICATION_BLOCKED`, `409 WARNINGS_UNACKNOWLEDGED`,
`409 SCHEDULE_IMPACT_CHANGED`, `409 ASSIGNMENT_HAS_STARTED_DUTIES`. `SCHEDULE_IMPACT` gains
`impactToken` (only for callers who may resolve) and `startedOccurrences`.

**Audit:** `schedule.published` (one event per publication with counts),
`schedule.publication.blocked` (DENIED, with problem codes), `schedule.occurrence.change_discarded`,
`schedule.impact.resolved` (one per resolution, with counts and the publication id),
`schedule.duties.moved`. Phase 2 events are unchanged.

## Workforce impact (R4)

1. The Phase 2 path locks its rows as before and calls `WorkforceImpactService.prepare` before
   any write. Nothing affected → Phase 2 behaves exactly as today (shared lock).
2. Affected: live duties after the END date, before the new start, all for CANCEL, unstarted
   ones for TRANSFER; DRAFT/ACTIVE templates past the cut. The token is an HMAC (key derived
   from the server secret) of the change and every affected item's id and version.
3. Refusals before any write: started duties stranded (ST) or a CANCEL with a published or
   started duty (S37) → `ASSIGNMENT_HAS_STARTED_DUTIES`; no resolution → `SCHEDULE_IMPACT`
   (details and token only for callers entitled to them, owner decision I1 unchanged); stale
   token → `SCHEDULE_IMPACT_CHANGED` with a fresh token; missing schedule authority or the
   actor's own Person involved (R6) → `403`, audited; incomplete resolution → `400`.
4. With a matching token the request runs under the **exclusive** access lock (C7): the Phase 2
   write, then cancellations (reason `ASSIGNMENT_IMPACT`, category `ASSIGNMENT_ENDED` or
   `PROGRAM_CHANGE`), successors (`SUCCESSION`), template ends and copies, one
   `IMPACT_RESOLUTION` publication of what employees could see, the resolution row and its
   audit event. The deferred constraints (I1, I2, I6, I8, I9, publication backing, succession)
   are checked at commit.

## Security review fixes (independent review, 2026-11-10)

Details and evidence: [`BATCH-3.2-SECURITY-REVIEW.md`](BATCH-3.2-SECURITY-REVIEW.md).

- **M1:** a resolution affecting a duty of an organization-managed slot needs organization-scope
  `schedules.manage` and organization-wide `workforce.read` (SM1 on every path).
- **M2:** the impact preview applies the Phase 2 assignment visibility, including age
  protection (`404`).
- **L1:** a published duty's cancellation by a resolution carries its published values.
- **L2:** "started" means the working **or** published start has passed, in the impact rules,
  move-future-duties and the database I6 relaxation.
- **L3:** below organization scope, history omits publications whose items are all hidden.
- **L4:** every planned row is locked and must still be at its planned revision (`409` otherwise).
- **I2:** move-future-duties locks the Person first and replays before its version check.
- Found in testing: the stored idempotent publication record omits its items (they are read
  back from the append-only item table), so large publications stay within the 64 KB limit.

## Owner acceptance review of PR #29 (2026-11-11)

- **Approved:** P32-1 to P32-9 and P32-11 to P32-15, as documented, subject to preserving the
  existing authorization and safeguarding guarantees.
- **P32-1 (silent withholding) clarified:** a publication must not appear complete when units
  were withheld. The publication response now carries:
  - `coverage: AUTHORIZED_ITEMS_ONLY`, a constant;
  - `remainingPending`, the pending changes left in the range **that the caller can see**.

  Hidden items, such as a minor's duty for a publisher without `read_minors`, are never
  counted.

- **P32-10, conditionally approved:** a resolution may publish only the changes **strictly
  necessary** to complete it, without the general `schedules.publish`, and must never act as a
  general publication bypass. Implemented after a focused independent review:
  - A resolution publishes only the **cancellations of published duties** in its affected set
    (I6 requires them). Each is written as the resolution's own revision carrying the
    published values, so no unpublished work is published (F2).
  - **Successors** (REASSIGN, MOVE, move-future-duties) are published with it only when the
    actor also holds `schedules.publish` covering them (program; organization scope for
    organization-managed slots). Otherwise they stay pending drafts for a publisher (F1).
  - The resolution record lists every change with its dates, the cancelled and created duty
    ids (with whether each successor was published), the templates and the Idempotency-Key
    (F5).
  - Without a resolution, Phase 2 requests behave exactly as before, including the
    `Idempotency-Key` header, which is now parsed only with a resolution (F4).
  - A resolution without a key is refused before any lock (F3).
  - Commit-time schedule refusals of a resolution return `409` (H1).
  - Template actions are decided from all the changes of a correction together (H3), and
    combined change kinds are recorded.
- **SM5:** direct `PATCH` of slot duties stays prohibited in Batch 3.2. An **authorized
  correction workflow for slot duties** is recorded as a future design item (not scheduled;
  to be designed and approved separately).
- **F3 and F8:** the accepted pre-production requirements are preserved and remain open.

## Residual risks tracked from Batch 3.1B (not resolved by this batch)

- **F3** — accepted for 3.1B with mitigations. 3.2 adds no new inference path: the preview,
  the publish response, problems and warnings list only items the caller may publish;
  withheld units produce no count; history counts only visible items and organization-managed
  slot items only at organization scope; the impact preview gives counts without items unless
  the caller has schedule access. **Still open (pre-production):** `unstaffed` on
  organization-managed slots for program-scoped readers of the timetable, and the
  pre-production re-review.
- **F8** — accepted for merge with mandatory deployment controls. 3.2 adds more trigger-based
  backstops (append-only history, publication backing, succession). **Still open
  (pre-production):** non-owner application role, separated migration ownership, periodic
  invariant verification (Batch 3.8, now including PUBI), and privilege/trigger verification
  before deployment.

## Changes to earlier code (necessary, documented)

- `work.service.ts`: the five Phase 2 paths call the impact service instead of the 3.1A
  refusal-only `assertNoScheduleImpact` (removed with `schedule-impact.ts`); they take the
  exclusive lock when a resolution is sent, and accept an `Idempotency-Key`. Without a
  resolution, behaviour and messages are unchanged except that a refusal now carries the token.
- `structure.service.ts`: program deactivation counts future duties (C3).
- `scheduling.service.ts`: small exported helpers (`withOccurrence`, `assertStartedRule`,
  `reviseFromPublished`, `workingView`) for discard-change.
- Tests: the direct-SQL publish helpers now write a publication and item (required by the new
  backing rule); upgrade tests that fingerprint every role permission now exclude
  `schedules.publish` (as they already excluded later batches' keys) and assert separately
  that only OWNER and ADMIN gained it; the Phase 2 acceptance pin lists the three new tables and
  the new active permission.
