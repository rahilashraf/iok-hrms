# Phase 4, Batch 4.4 — Generic Responsibility Check-ins: Notes

**Authorized:** 2026-11-24 ("Batch 4.4 Owner Decisions and Implementation Authorization"), Batch 4.4 only, with Owner decisions 4.4-Q1 to Q8 (OPEN-DECISIONS §0h) and P4-D11, P4-D25.
**Baseline:** `main` `6c6e23b638ba5356432fe3affa127f3bfe695603` (tree `f5af328897ea690178709955fee16aadbd447de7`; rahilashraf/iok-hrms#45 merged).
**Branch:** `feature/phase-4-batch-4.4-responsibility-checkins`.
**Verification:** BATCH-4.4-LOCAL-VERIFICATION.md. **Review:** BATCH-4.4-SECURITY-REVIEW.md.

## 1. Scope

A presence confirmation is **evidence that one Person acknowledged one responsibility occurrence**. It is not a physical timed session, has no duration, and never changes, opens, closes or shortens a timed session or break.

**Delivered (backend only):**

- the `presence_confirmations` model and its database invariants (AI5, AI13; §5);
- published-only presence responsibilities derived through `ExpectedWorkService`'s internal `forPerson` (§3);
- presence choices in `POST /kiosk/identify` (`presenceChoices[]`, 4.4-Q3, Q7);
- `PRESENCE_CONFIRM` in `POST /kiosk/actions` (IOK-KIOSK-V2 unchanged), scheduled and unscheduled (4.4-Q6, Q7);
- configurable windows from the historical PRESENCE policy, measured from the Person's own segment (P4-D11, 4.4-Q4);
- `PRESENCE_OUTSIDE_WINDOW`, `UNSCHEDULED_PRESENCE`, `PRESENCE_NOT_CONFIRMED` and `SCHEDULE_CHANGED_AFTER_CAPTURE` exceptions (§6);
- missing-confirmation detection with a durable watermark in the 4.3B job framework (4.4-Q5; §7);
- the minimal publication hook and the consumer-side reconciliation (4.4-Q1; §8);
- durable recompute requests for every committed confirmation (§9).

**Not delivered (boundaries, unchanged restrictions):**

- **Batch 4.5:** the allocation engine, scheduled and attributed totals, net or payable time, the full derivation hash and `FULL` day state, the publication preview warning `ATTENDANCE_EVIDENCE_AFFECTED` and its acknowledgement, impact-preview counts, recompute requests for timed evidence on publication and for Phase 2 assignment changes, approval invalidation.
- **Batch 4.6:** the exception lifecycle (resolve, dismiss, reopen), linking or rejecting an unscheduled or flagged confirmation, confirmation status changes (`REJECTED`, `SUPERSEDED` are reserved by the guard but never written), corrections and approvals.
- **Manual responsibility confirmation (4.4-Q8):** deferred; `POST /attendance/events` still accepts only the four timed types. A separate decision is pending for a later batch.
- **Batch 4.7:** the kiosk frontend (display names for slot keys, the choice list, the unscheduled button).

Program, position, occurrence-label and slot terms ("Imam", "Salah", "Jumu'ah", "masjid") appear only as synthetic test configuration. No engine code branches on them.

## 2. Owner decisions applied (OPEN-DECISIONS §0h)

| Decision                            | Applied as                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 publication boundary (A, narrow) | §8: `writePublication` inserts or advances recompute requests for Person-days with live confirmations of anything it publishes; the 4.3B consumer reconciles after commit and raises `SCHEDULE_CHANGED_AFTER_CAPTURE`. Nothing else of 4.5.                                                                                                                          |
| Q2 historical identity              | §4: occurrence and published revision, Person, assignment, role, anchor segment start and end, coverage assignment and published revision, every segment and published release request (`segment_context`), SHA-256 fingerprint version 1, policy revision. `ExpectedWorkSegment` gains internal `coverageRevision` and `releaseRequests` (HTTP contract unchanged). |
| Q3 history                          | §3: choices list today and yesterday only; the server validates any requested occurrence through its own published attribution date (one indexed lookup, one date of `forPerson`) and its historical policy; nothing is refused merely for age.                                                                                                                      |
| Q4 window                           | §4: from the Person's own earliest eligible segment of the occurrence (substitute: the covered part; released holder: the remaining part); one choice and one live confirmation per (Person, occurrence); both window ends inclusive.                                                                                                                                |
| Q5 detection                        | §7: durable watermark and activation boundary; one-hour chunks, 48 per run, every missed period processed; no exception before activation; a late confirmation leaves the prompt OPEN and references it.                                                                                                                                                             |
| Q6 unscheduled                      | §5: `occurrenceId: null`; never matched; needs a current PRESENCE policy allowing the kiosk action and a device permitting PRESENCE; FLAGGED with `UNSCHEDULED_PRESENCE`, no assignment, the list of PRESENCE revisions in force.                                                                                                                                    |
| Q7 API                              | §10: additive `presenceChoices[]`, `occurrenceId` in the signed body and the request fingerprint, `declaredAssignmentId` refused, `presence` result object, `409 ALREADY_CONFIRMED` (with `presenceConfirmedAt`) and non-disclosing `409 OCCURRENCE_NOT_ELIGIBLE`.                                                                                                   |
| Q8 manual                           | Deferred (§1).                                                                                                                                                                                                                                                                                                                                                       |

## 3. Eligibility: published responsibilities only

`presenceResponsibilities(reader, personId, from, to)` (`src/attendance-presence/presence-responsibilities.ts`):

1. `forPerson` (published state only): ORIGINAL = the holder's published interval minus published RELEASED requests; COVERAGE = the substitute's published CONFIRMED coverage, under the substitute's own assignment; UNCOVERED is dropped (it belongs to no Person); EXPLORING never releases; drafts, PROPOSED, WITHDRAWN and unpublished changes are invisible; cancelled duties produce no segment.
2. Each segment's **own assignment's** policy is resolved for the segment's date with the assignment's historical context **at the segment's start instant** (Batch 4.1A `contextAt`). A segment counts only when the policy is PRESENCE, lists KIOSK recording and the PRESENCE kiosk action, and has presence rules. An ended, cancelled or out-of-dates assignment, an unrecorded or ambiguous context, or an unresolved or conflicting policy leaves the segment out (fails closed, never guessed).
3. Segments are grouped per occurrence. The **anchor** is the earliest (then ORIGINAL before COVERAGE, then coverage id). JOINT holders, two congregations and the holder and substitute of one duty are different occurrences or different Persons, so they are never merged (Phase 3: one occurrence per JOINT holder; a CHECK forbids a substitute covering their own duty).

**Kiosk choices (4.4-Q3):** responsibilities attributed to today or yesterday whose window has opened, without a live confirmation, earliest first, at most 20. Two dates, published state, never an unbounded scan.

**Server validation of a requested occurrence:** the occurrence's published attribution date is read by id (`published_live` only), and `presenceResponsibilities` runs for that single date. If the occurrence is not this Person's eligible PRESENCE responsibility for any reason, the answer is the same `409 OCCURRENCE_NOT_ELIGIBLE` ("This responsibility is not available for you to confirm."), so a cancelled, draft-only, released, uncovered, non-PRESENCE or another Person's occurrence is indistinguishable from a nonexistent one. **Limitation (recorded, not a new rule):** the historical policy resolver requires the assignment still to be ACTIVE, so an older responsibility of an assignment that has since ended or been cancelled is refused (fail safe, Owner Q3: "fail safely rather than guess"). An older occurrence of an active assignment is accepted and flagged outside its window.

## 4. Identity, window and fingerprint

A scheduled confirmation stores (DATA-MODEL §5): `occurrence_id`, the **published** `occurrence_revision` read under the Person lock (AI13), `occurrence_local_date`, `assignment_id`, `segment_role`, `coverage_assignment_id` and its published `coverage_revision`, the anchor `segment_start_at`/`segment_end_at`, `segment_context` (every segment interval with its coverage id and revision, and the published release requests with their revisions), `segment_fingerprint` (32 bytes) with `fingerprint_version = 1`, `window_opens_at`/`window_closes_at`, `within_window`, `owner_program_id` (the assignment's program at the anchor instant) and `policy_revision_id`.

**Window (P4-D11, 4.4-Q4):** `[anchor − windowBeforeMinutes, anchor + windowAfterMinutes]`, both ends inclusive, from the historical policy revision (initially 30/60). Inside: CONFIRMED. Outside (early or late): FLAGGED (`OUTSIDE_WINDOW`) with `PRESENCE_OUTSIDE_WINDOW` — never refused for timing. A very early confirmation stays the live, FLAGGED evidence for its occurrence (a later on-time confirmation is `409 ALREADY_CONFIRMED`); a FLAGGED confirmation never constitutes approved fulfilment, and an on-time re-confirmation workflow is deferred to a later approved batch (Owner decision R-4.4-2, 2026-11-24).

**Fingerprint version 1** is SHA-256 over a domain label, the Person, the occurrence, the role, the assignment, the duty's published work location, every segment's start, end and coverage assignment, and the published release-request ids. It covers the **substance of the expectation**, not revision numbers. A republication that changes nothing a Person must do (a discarded draft, a label edit) does not change it. A re-timing, relocation, cancellation, release, coverage, re-coverage or reassignment does. The revisions themselves are stored (columns and `segment_context`), so the exact published state is reproducible. The Owner approved this semantic fingerprint on 2026-11-24 (R-4.4-1, OPEN-DECISIONS §0h): material changes to responsibility, timing, location, assignment or coverage trigger review; cosmetic and revision-number-only changes do not.

**How Batch 4.5 reuses this without rewriting history:** confirmations are immutable evidence (guard); 4.5 reads `segment_context`/`segment_fingerprint` as the recorded expectation and compares it with its own derivation; a later fingerprint algorithm gets a new version number, and version 1 rows are compared with the version 1 algorithm (kept). No stored confirmation is recomputed or rewritten.

## 5. Capture (`POST /kiosk/actions`, `PRESENCE_CONFIRM`)

Order (4.3A, unchanged; CONCURRENCY §3): signature, nonce and signed interaction-token digest (IOK-KIOSK-V2) → in one transaction: the device-scoped idempotency key (advisory lock class 7411) and committed replay → device `FOR SHARE` (status, credential version) → organization time zone → **Person `FOR NO KEY UPDATE`** → evidence instant → interaction token validation → device permits PRESENCE → (scheduled) the published responsibility re-derived and the historical policy resolved under the Person lock; (unscheduled) current kiosk eligibility with a PRESENCE policy → existing live confirmation (`409 ALREADY_CONFIRMED`, nothing written) → `PRESENCE_CONFIRM` event (server time, strictly after the Person's latest evidence) → confirmation → exceptions → recompute requests (capture date and occurrence date) → one interaction action consumed → stored response → DEVICE audit (`attendance.event.captured` with `presenceStatus`, `presenceScheduled`) → commit.

- **Timed independence:** the timed session and break are read without `FOR UPDATE` and never written; the response's `state` is the unchanged timed state. A scheduled confirmation skips the current kiosk-eligibility read (its authority is the occurrence's historical policy), which keeps the Person-lock hold within budget.
- **Request fingerprint:** a presence confirmation also binds `occurrenceId` (or null); every other action's fingerprint is unchanged, so earlier stored keys still replay. The same key with another occurrence is `409 CONFLICT`.
- **Unscheduled (4.4-Q6):** FLAGGED with reason UNSCHEDULED, no occurrence, assignment or single policy revision (`policy_revision_ids` holds the PRESENCE revisions in force); `UNSCHEDULED_PRESENCE` (BLOCKS_APPROVAL, owner null). Repeated distinct submissions are separate evidence; each is signed, idempotent, interaction-limited (three actions per identification) and DEVICE-audited. No new rate limit was added.
- **Network flag mode:** an off-network capture adds `NETWORK_UNEXPECTED`, as for timed actions.

## 6. Exceptions (P4-D16 severities; no lifecycle in 4.4)

| Type                             | Raised by                     | Severity        | Subjects                                       | Dedupe                                                                                             |
| -------------------------------- | ----------------------------- | --------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PRESENCE_OUTSIDE_WINDOW`        | capture, outside the window   | BLOCKS_APPROVAL | event, confirmation, occurrence; owner program | per confirmation; details `timing` EARLY/LATE and, if a prompt was OPEN, `notConfirmedExceptionId` |
| `UNSCHEDULED_PRESENCE`           | capture, `occurrenceId: null` | BLOCKS_APPROVAL | event, confirmation                            | per confirmation                                                                                   |
| `PRESENCE_NOT_CONFIRMED`         | detection                     | REVIEW          | occurrence; owner program                      | Person + occurrence + expectation fingerprint                                                      |
| `SCHEDULE_CHANGED_AFTER_CAPTURE` | consumer reconciliation       | REVIEW          | event, confirmation, occurrence; owner program | confirmation + new fingerprint (`NONE` when no longer expected)                                    |

Exceptions are review prompts, never misconduct. A late confirmation never resolves or dismisses `PRESENCE_NOT_CONFIRMED` (4.4-Q5). The exception guard now also requires a confirmation subject to be the Person's own and an occurrence subject to be one the Person holds or covers.

## 7. Missing-confirmation detection (4.4-Q5)

`PresenceNotConfirmedJob` (`PRESENCE_NOT_CONFIRMED_DETECTION`) runs in the existing scheduler (after missing clock-out detection, before the physical consumer) under the existing leader lock.

- **Activation boundary:** `attendance_job_watermarks.activated_at` = the 4.4 migration instant; responsibilities whose anchor starts earlier are never reported.
- **Watermark:** every responsibility whose window closed at or before it has been examined. Each run advances it in one-hour chunks, at most 48 per run (two days); after an outage the backlog is caught up over later ticks (the seven-day lookback is a capacity target, not a cut-off). The watermark moves only after the whole chunk succeeded and only from the value the run read (`UPDATE … WHERE watermark = from`), so two instances never move it twice or backwards (guard: never moves back).
- **Candidates:** one indexed query (new partial index on `published_start_at` of live duties) for holders and published substitutes of duties whose segments can start between `from − 12 h` (the largest window-after) and `to`, prefiltered against live confirmations.
- **Per Person-day, own transaction:** Person `FOR NO KEY UPDATE`, re-derivation from published state, policy `notConfirmedException`, window closed in `(from, to]`, no live confirmation → `PRESENCE_NOT_CONFIRMED`. No event is written. A failing item stops the run; the next tick retries the same chunk (idempotent).
- **Recorded limitation:** a publication that moves a responsibility's window behind an already-advanced watermark is not re-examined (the publication's own change is reported through §8 only when a confirmation exists). Batch 4.5's recomputation on publication will cover expectations without evidence.

## 8. Publication boundary (4.4-Q1)

**Hook:** `writePublication` is the single writer of published duty, release-request and coverage state. Its entry points are publication, discard, workforce-impact resolutions and Move Future Duties. Inside the publication transaction, after the published state is written, `requestPresenceReconciliation` finds the Person-days that have a live confirmation of any occurrence published there (directly, or through a published release request or coverage of it). It inserts or advances their recompute requests in one statement (reason `PUBLICATION`, source the publication id). A discard restores published values, so it is skipped.

**Lock order (review F1, re-review R1–R3).** Capture, the consumer and detection hold a Person and then take `FOR KEY SHARE` on the duty through their foreign keys, so a publication must never lock a Person after its duty rows.

- **Publication** (`publishLocked`): the Persons with live confirmations of pending duties, requests and coverage join the single ascending `lockPersons` set, taken before slots and duties.
- **Workforce-impact `apply`** (Phase 2 end, transfer and cancel): `lockPresencePersons` runs for the affected duties and the coverage the assignment provides, before the duty locks.
- **Move Future Duties:** the same, for the duties that may move.
- **Safety net:** the hook locks again with `FOR UPDATE NOWAIT`. It is a no-op when the Persons are already held; if a confirmation committed in between and another transaction holds that Person, the publication is refused with a retryable `409 CONFLICT` and never waits while holding duty rows.
- **Test:** race R17 reproduces the cycle (the publication fails without the fix).

**Reconciliation:** the 4.3B consumer, in the same transaction that acknowledges the generation (Person lock, then request row), calls `reconcilePresence`. Each live confirmation of the Person-day is compared with the expectation re-derived from current published state. On a mismatch it raises `SCHEDULE_CHANGED_AFTER_CAPTURE`, deduplicated by (confirmation, new fingerprint), with details `EXPECTATION_CHANGED` or `NO_LONGER_EXPECTED`. It runs for every consumed request of the day, so it is restart-safe and idempotent. The confirmation and its event are never changed.

**Not done here (4.5):** timed and allocation recomputation, the preview warning and its acknowledgement, approval invalidation, Phase 2 recompute triggers. Until 4.5, a publisher is not warned in advance that confirmations are affected; the exception is raised after the publication.

## 9. Recomputation

Every committed confirmation inserts or advances the durable request of its capture date and of the occurrence's date (AI19). The physical consumer recomputes a presence-only day as all zeros (presence contributes no minutes) and keeps `processed_at` null and the day `PHYSICAL_ONLY`: nothing is marked fully derived, and no presence count or approval hash exists before 4.5.

## 10. API contract changes (additive)

- `POST /kiosk/identify`: `presenceChoices: [{occurrenceId, label, slotLabel, congregation, startAt, endAt, withinWindow}]` (≤ 20). `slotLabel` and `congregation` are the Phase 3 slot keys (`series_key`, `congregation_key`), or null for a duty without a slot; the Batch 4.7 kiosk formats them. `actions` is unchanged.
- `POST /kiosk/actions`: `action: PRESENCE_CONFIRM`; `occurrenceId` required for it (uuid or null) and refused for any other action; `declaredAssignmentId` refused with it; response `presence: {occurrenceId|null, status: CONFIRMED|FLAGGED, withinWindow|null}`.
- Errors: `409 ALREADY_CONFIRMED` (problem extension `presenceConfirmedAt`, plus `attendanceState`), `409 OCCURRENCE_NOT_ELIGIBLE` (non-disclosing), and the existing `403 ACTION_NOT_PERMITTED`, `401 INTERACTION_EXPIRED`, `409 CONFLICT`.
- `GET /attendance/jobs/status`: the new job appears (aggregate only).
- Phase 3 HTTP contracts: unchanged (`publicSegment` strips the new internal fields).

## 11. Database (migration `20261201120000_presence_confirmations`)

- **New:** enums `presence_segment_role`, `presence_confirmation_status`, `presence_flag_reason`. Table `presence_confirmations`, with:
  - CHECKs: scheduled fields all present or all absent; COVERAGE carries coverage identity; window consistency; status and flag consistency.
  - Indexes: AI5 partial unique `(person_id, occurrence_id)` over live rows; unique `event_id`.
  - Guard: the event must be the Person's own PRESENCE_CONFIRM with the same occurrence, revision and instant. The occurrence revision must be published and not a cancellation, at or below the published revision, on the stored date. An ORIGINAL confirmation must be the holder's own, under the duty's assignment. A COVERAGE confirmation must be the substitute's own published CONFIRMED coverage revision, under the substitute's assignment. No field ever changes; the only status moves are the reserved 4.6 ones (CONFIRMED or FLAGGED to REJECTED or SUPERSEDED, with version + 1). No delete or truncate.
- **New:** `attendance_job_watermarks` (no Person data; activation immutable; the watermark never moves back; no delete). Partial index `shift_occurrences_published_start_idx`.
- **Replaced, strictly stronger:**
  - `attendance_event_insert_guard`: every 4.3A rule, plus a PRESENCE_CONFIRM names the Person's own published occurrence (holder or published substitute) and carries no declaration.
  - `attendance_exception_guard`: every 4.3A rule, plus the confirmation and occurrence subjects belong to the Person, and `confirmation_id` never changes.
- **Changed CHECKs:**
  - `attendance_exceptions_subject_check` adds `confirmation_id` (a new column).
  - `attendance_job_runs_job_check` adds the new job.
- **Invariant view:** `P1` (a confirmation and its event disagree) and `P2` (a kiosk PRESENCE_CONFIRM without its confirmation).
- **Unchanged:** every 4.3A/4.3B event, session, break, request-key, queue and day constraint and guard. The upgrade test compares their definitions byte for byte.

## 12. Concurrency

The Person row is the serialization point, as in 4.3A/4.3B. Capture, detection and the consumer take it `FOR NO KEY UPDATE`; Phase 3 publication and Phase 2 assignment changes take it `FOR UPDATE`. A confirmation and a publication affecting the same Person are strictly ordered (AT52):

- confirmation first: it records the old published revision, and the publication's request makes the consumer raise `SCHEDULE_CHANGED_AFTER_CAPTURE`;
- publication first: the confirmation sees the new published state.

Lock order for capture is unchanged: device → Person → token → reads → inserts. Publication and workforce-impact paths take presence Persons before duties (§8); the consumer takes the Person, then the request row. Race tests R1–R17: BATCH-4.4-LOCAL-VERIFICATION §3.

## 13. Residuals

Carried forward unchanged, none marked resolved:

- **Authorization wording:** the Batch 4.3B **L2** Owner decision (HTTP 403 for partial coverage is retained) with the outstanding hardening item of generic, non-disclosing authorization wording.
- **Test gap:** N09 (cancelled-assignment declaration test gap).
- **Races and clocks:**
  - the session-rules prefetch race;
  - the app-clock queue lease;
  - kiosk clock limitations.
- **Audit and error semantics:**
  - pre-existing UUID audit redaction;
  - the ambiguous meanings of `409 CONFLICT`.
- **Derivation state:** physical-only versus full derivation.
- **Data protection:**
  - today's-age protection;
  - short-lived security-data preservation holds;
  - attendance-evidence retention;
  - safeguarding restrictions.
- **Deployment and database:**
  - the direct or session-mode database connection prerequisite (the new detection job inherits it);
  - F8 database-role separation.
- **Dependencies:** the bundled Prisma Effect and Next.js minimatch issues.
- **Kiosk security:**
  - the kiosk nonce-bootstrap replay concern;
  - the IPv6 enrollment throttling limitation;
  - production device secrets and network configuration.
- All other production-readiness restrictions.

New in 4.4 (R-4.4-n): see BATCH-4.4-SECURITY-REVIEW §3.

**Effect of earlier residuals on 4.4:**

- **N09:** gains a presence counterpart. A declaration is refused for PRESENCE_CONFIRM, both by the contract and by the database guard.
- **Today's-age protection:** affects only the kiosk display name; presence data carries no age information.
- **L2:** unaffected, since manual presence is deferred.
- **App-clock queue lease:** also applies to `PUBLICATION` requests.
