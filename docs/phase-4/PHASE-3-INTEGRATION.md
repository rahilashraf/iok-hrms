# Phase 4 — Integration with the Accepted Phase 3 Scheduling Contract

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).**

**The accepted contract** is Phase 3 ARCHITECTURE §14, CLARIFICATIONS R12.3, and the implementation in `apps/api/src/scheduling/expected-work.ts` and `expected-work.service.ts` (Batch 3.5). It was accepted with Phase 3 on 2026-11-18.

## 1. What Phase 4 consumes [Existing]

**Source:** `ExpectedWorkService.forPerson(reader, personId, from, to)`.

- Internal, with no access filter (Phase 4 applies its own).
- Accepts a transaction client.
- **Published state only.** Used instead of the HTTP endpoint (which filters by the caller's visibility and limits ids).

**Each segment carries:**

- `personId`, `assignmentId`, `programId`, `positionId`, `workLocationId?`;
- `occurrenceId` and `occurrenceRevision` (the published revision);
- `role`: ORIGINAL, COVERAGE or UNCOVERED;
- `coverageAssignmentId?`, `slotId?`, `dutyGroupId` (always null);
- `coverSought` (informational);
- `startAt` and `endAt` (half-open);
- `localDate` (attribution date);
- `label?`;
- `overlapAuthorizationIds[]` (the internal service keeps every id).

**Derivation rules relied on:**

- **ORIGINAL:** the holder's published interval minus published RELEASED request intervals. EXPLORING never releases the holder.
- **COVERAGE:** each published CONFIRMED coverage, attributed to the substitute's assignment, with the substitute's position (P35-15).
- **UNCOVERED:** released and not covered. It has no Person or assignment, and Phase 4 **never allocates** it.
- **Cancelled duties** produce no segments.
- Drafts, PROPOSED, WITHDRAWN and unpublished changes never appear.

### 1.1 Batch 4.1A: one transition instant

A position or program change (`PATCH /assignments/:id`) captures one authoritative instant. The Phase 3 workforce-impact "not yet started" cut (rule TR), the workforce revision's `recorded_at` and the new assignment-context interval all use it (Owner decision H1). The TR boundary itself is unchanged (no future-dated or retroactive transfer). Phase 3 suites (transfer matrix, Option B, template copy, schedules impact, Move Future Duties, publication, overlap, coverage, notifications) pass unchanged (BATCH-4.1A-LOCAL-VERIFICATION).

## 2. Mapping to attendance

| Phase 3 fact                                    | Phase 4 use                                                                                                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Published duty (ORIGINAL) of a TIMED assignment | Allocation target for the holder's session                                                                                                                                                                   |
| Published confirmed coverage (COVERAGE)         | Allocation target or presence choice for the **substitute**, under the substitute's assignment                                                                                                               |
| Released holder interval                        | Not expected from the holder, so no allocation and no `PRESENCE_NOT_CONFIRMED` for that interval                                                                                                             |
| EXPLORING request (`coverSought`)               | Ignored for expectation: the holder remains responsible (approved)                                                                                                                                           |
| Responsibility slot occurrence (Salah)          | One presence choice per Imam's own occurrence. Slot series and congregation are used for labels only. JOINT holders confirm separately.                                                                      |
| Overlap authorization ids                       | Overlapping allocations are AUTHORIZED only by an authorization **in force at the overlapping instant**, read by Phase 4's own as-of query; the segment ids (ACTIVE only) are a hint (ARCHITECTURE §7.1–7.2) |
| Assignment effective dates                      | Capture eligibility (KIOSK-SECURITY §4.6) and manual-entry validation                                                                                                                                        |
| Attribution date (S6), half-open instants, DST  | Used unchanged: sessions take the start date; durations are instant differences                                                                                                                              |

**Notes:**

- **Draft isolation:** attendance reads never see draft or working-state changes. A draft edit to a duty changes nothing in attendance until it is published (AT27).
- **Uncovered intervals** are never attributed to anyone. A Person physically present during someone else's UNCOVERED interval has unscheduled time unless they have their own segment (AT28).

## 3. Expected-work snapshot or audited recalculation? [Proposed]

- **Snapshot by reference, not by copy.**
  - Allocations and confirmations store `(occurrence_id, occurrence_revision)` **and** the segment's own interval, role, coverage assignment, and the coverage and request revisions it was derived from, with a fingerprint (review F4).
  - **Why not the occurrence revision alone:** confirming, withdrawing or releasing coverage changes a segment without creating a new occurrence revision. The earlier claim that the occurrence revision alone makes "the exact expectation always readable" was wrong and is corrected here.
  - **Additive Phase 3 change:** the internal `ExpectedWorkSegment` gains the coverage and request revisions it was built from. The HTTP endpoint and its contract are unchanged.
  - The `derivation_hash` includes the segment fingerprints.
- **Recalculation on publication.**
  - When a later publication changes a segment for a Person-day that already has evidence, the publication transaction **inserts a recompute request** for that Person-day (review F5). The day is recomputed against the new published state after the commit, by the follow-up step or the job (CONCURRENCY §3). The request is durable, and the day cannot be approved until it is processed.
  - The same applies to overlap-authorization revocations (review F3) and assignment changes.
  - The old allocation set is replaced. The previous hash, and the events and revisions it referenced, stay in history.
  - If the day was APPROVED, the approval becomes INVALIDATED and a `SCHEDULE_CHANGED_AFTER_CAPTURE` exception records both revisions.
  - Attendance never rewrites Phase 3 history, and Phase 3 never edits attendance evidence.

## 4. Schedule changes after capture (P4-D20: option B approved)

**Batch 4.4 (implemented, 4.4-Q1):** for presence confirmations only, `writePublication` (the single writer used by publication, discard, workforce-impact resolutions and Move Future Duties) inserts or advances the recompute request of each Person-day with a live confirmation of anything it publishes; the 4.3B consumer reconciles the confirmation's stored expectation (fingerprint version 1) with the new published state and raises `SCHEDULE_CHANGED_AFTER_CAPTURE`. The internal `ExpectedWorkSegment` gains `coverageRevision` and `releaseRequests` (4.4-Q2); the HTTP contract is unchanged. The preview warning `ATTENDANCE_EVIDENCE_AFFECTED`, timed recomputation and approval invalidation remain Batch 4.5.

**Batch 4.5B-1 (implemented, §0j):** the presence-only hook is generalized (BATCH-4.5B1-NOTES §4). `writePublication` compares the material published facts of every touched occurrence before and after it writes and requests the evidence-or-projection-bearing Person-days of the old and new holders and substitutes of each materially changed occurrence (timed evidence and projections), plus the 4.4 presence Person-days. **Correction:** a discard enqueues nothing (the 4.4 hook already skipped it; a discard restores the published values, so no fingerprint changes). Manual publication shows `ATTENDANCE_EVIDENCE_AFFECTED` (occurrence subjects) and requires its acknowledgement; evidence recorded after the preview gives `409 WARNINGS_UNACKNOWLEDGED` (W2). Every publisher locks the superset of affected Persons before duty and coverage rows (Q1); workforce impact no longer locks a Person after duty rows (Q2).

**Batch 4.5A (implemented):** the derivation consumes `ExpectedWorkService.forPerson` (internal; `overlaps: false` and `coverSought: false` skip enrichment it does not use — the HTTP read is unchanged) and classifies overlaps itself, as of each instant (Q2). The publication warning, the impact counts and the Phase 2/3 recompute triggers are Batch 4.5B.

Phase 3 §14.1 says Phase 4 "will add, not change: an occurrence lock once evidence exists". The options:

| Option                                      | Behaviour                                                                                                                                                                                                                                                           | Trade-off                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Hard lock                                | Publishing a change, cancellation or coverage that alters a segment with attendance evidence is **refused** until the evidence is voided or corrected                                                                                                               | Strong consistency, but it blocks legitimate corrections, for example a duty recorded at the wrong time. Needs a new attendance-aware unlock workflow.             |
| **B. Acknowledge and reconcile (approved)** | The publication preview lists `ATTENDANCE_EVIDENCE_AFFECTED` as a **warning** (a new code in the existing warnings mechanism) that requires acknowledgement. After publication, the affected Person-days are recomputed and flagged; approved days are invalidated. | Keeps Phase 3 flows working; history is preserved on both sides; reviewers see the change. Needs only an additive warning code, consistent with "add, not change". |
| C. Silent recompute                         | No warning                                                                                                                                                                                                                                                          | Not proposed: the person publishing would not know attendance was affected                                                                                         |

**Further effects:**

- **SM5:** slot-duty time corrections are still refused in Phase 3. That remains acceptable; corrections use cancel-and-create, and B handles them (P4-D25).
- **Assignment changes** (end, transfer, cancel) with attendance evidence:
  - the Phase 3 impact preview **adds** an informational count of affected attendance Person-days;
  - started duties are already protected (S37 and the transfer cut at "not yet started"), so evidence normally attaches to started duties that do not move.

## 5. SA24: scheduled totals (deferred from Phase 3, D-1)

- Computed in Phase 4 read models from the same segments:
  - **unique scheduled time** = the union of the Person's published **TIMED** segments for the date (P4-D33; UNCOVERED never counts);
  - **attributed scheduled time** = the union per assignment of its TIMED segments;
  - **PRESENCE responsibilities** are reported separately, as counts expected and confirmed, never as hours.
- **Labels:** both are "scheduled, not worked", shown next to the worked totals and visibly distinct (ARCHITECTURE §11).
- **Acceptance:** SA24's original scenario (7 h unique and 9 h attributed, with the authorization ids) becomes Phase 4 acceptance scenario AT21b. The Phase 3 matrix classification of SA24 is not changed retroactively. It remains "PARTIAL: deferred residual (D-1)" in the Phase 3 record, with its completion evidenced in Phase 4.

## 6. Performance interaction

- **Expected segments per Person and day** are within the S31 target (≤ 30/80 ms; measured 5/7 ms at S31 volume). Attendance capture calls `forPerson` for at most two dates (today and an overnight start date).
- **Recomputation after publication** is per affected Person-day, outside the publication transaction; inside it, only recompute-request rows are inserted. The publish ≤ 5 s target is unchanged and is re-measured in 4.5.
- **Locks:** attendance never takes program, timetable or access-control locks. A kiosk capture can wait on a Person row that a publication has locked; AT80 measures that wait.
- **No Phase 3 threshold is modified.**
