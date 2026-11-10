# Phase 3, Batch 3.1B — Independent Security Review

A read-only review of the Batch 3.1B backend (migration `20261117120000_responsibility_slots`,
`timetable.service.ts`, the 3.1A functions it replaces, contracts and the route body limit) by a
separate reviewer agent, given the code and the design documents, told to verify the notes
rather than trust them. Reviewed on `30cac47`; fixes in `2f575f3`.

**Result: no High-severity findings.** Verified sound: I8 and I9 (immediate exclusions plus the
deferred lock-then-search integrity check, READ COMMITTED only, on both duty and slot writes,
including JOINT→SINGLE and slot cancellation); the replaced 3.1A guard and commit check (they
only add `slot_id`/`succeeds_occurrence_id` immutability and snapshot comparison; every 3.1A
invariant-view row is kept); revision snapshots for every slot and duty change; parameterized
SQL throughout; program, holder and age-protection authorization; SELF ignored; self-prepared
marking; the lock order against 3.1A and Phase 2 paths; input bounds and idempotency.

| #   | Severity       | Finding                                                                                                                                                                                                                                                                  | Disposition                                                                                                                                                           |
| --- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium, latent | The published (reader) view projected holders' working-copy times, status and revision instead of their published revision (breaks 3.1A D6 once 3.2 publishes)                                                                                                           | **Fixed:** holders are projected from the published revision; regression test (published, then retimed as a draft: readers see the published values) + mutation check |
| M2  | Medium         | Prisma's 5 s interactive-transaction default could turn a large save, or one waiting for another save of the program, into a `500`; the worst case was untested                                                                                                          | **Fixed:** 60 s limit (10 s wait) for timetable saves; a timeout (P2028) is `409`; worst case (1,000 JOINT cells × 10 holders = 10,000 duties) tested: 3.4 s          |
| M3  | Medium         | A program manager editing a slot with a holder they cannot see (a protected Person) gets `403`, learning that such a holder exists                                                                                                                                       | **Owner decision D6** (generic 409): implemented; see Round 2 — **mitigated, residual oracle (R-M3), not resolved**                                                   |
| L1  | Low            | Persons of every requested assignment id were locked before authorization (other programs, hidden Persons)                                                                                                                                                               | **Fixed:** only Persons of in-program assignments the caller can reach are locked; the others are refused without locking                                             |
| L2  | Low            | Slot-key and slot-assignment exclusion violations were reported as "overlap"; a `schedule_revision` violation was a `500`                                                                                                                                                | **Fixed:** specific `409` messages; `schedule_revision` → `409`                                                                                                       |
| L3  | Low            | The notes referenced verification, review and performance documents not yet written, and described the lock order imprecisely                                                                                                                                            | **Fixed:** documents written; lock order corrected (program row `FOR SHARE` precedes the timetable lock)                                                              |
| L4  | Low            | Audit records are written one by one; the integrity check runs per changed row, not per slot                                                                                                                                                                             | **Recorded:** the worst case (10,000 duties, 1,000 slot events) takes 3.4 s within the 60 s limit; batching is a later optimization                                   |
| I   | Info           | GET reveals whether a program id exists (`404` before scope); the 1.5 MB parser runs before authentication on that one route; a kept JOINT holder without a sub-interval is retimed to the whole slot; 3.2 must publish a reassignment's cancellation with its successor | Recorded (program ids are organization structure, not secret; the larger parser is bounded; sub-interval behaviour documented; noted for 3.2)                         |

Suspected, not proven: commit-time slot locks in a future multi-slot path could deadlock
(mapped to `409`); a future path that reinstates a cancelled slot duty would need the Person
lock before the timetable reload. Neither exists in 3.1B.

## Round 2: owner decision D6 (M3) and D12 (2026-11-10)

The owner decided D6: a change to a slot with a holder outside the caller's manageable scope is
refused with a generic `409 CONFLICT` (no identity, count or protected status), and visible
holders are never changed while hidden ones are kept. The same independent reviewer
re-examined the correction twice (read-only), with an explicit instruction to report an
information-disclosure oracle rather than declare M3 resolved.

**Pass 1 (`248c99b`)** confirmed: a fixed response body (no cell, slot, holder, count, or minor
versus unknown age; every 409 compared byte-for-byte in the suite); no partial change (all writes
after the cell loop; the refusal rolls the transaction back; its audit is written after the
rollback); the "own view is `UNCHANGED`" rule cannot reach a hidden holder; cross-program
isolation (program `403` first); D12 met. It found that the refusal was decided **inside** the
cell loop, so a request invalid in another way (e.g. an unlinked work location) answered `409`
with a hidden holder and `400` without one: **a free, write-less probe** of "a protected Person
holds this slot".

**Fix (`be1e86d`):** the refusal is recorded per cell and raised only **after every other
check** (in-loop checks, locations, overlaps) and before any write. A new test sends three kinds
of otherwise-invalid requests (invalid location, unknown holder, holder limit) to a slot with and
without a protected holder and requires identical responses; a mutation that raises the refusal
early is detected.

**Pass 2 (`be1e86d`)**: no remaining deterministic way to obtain the bit without a committed
write in the negative case (no check after the refusal point that a crafted request can trip; the
cancel path's exclusion of hidden duty ids cannot affect the overlap query; audit writes cannot be
made to fail; timing out of scope).

| #    | Severity   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Disposition                                                                                               |
| ---- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| R-M3 | Low–Medium | **Residual one-bit oracle.** Under B13-4 (`schedules.manage` requires `workforce.read` in the same role) the only reachable cause of the 409 for a program or organization manager is an age-protected holder, so a 409 still means "a protected Person holds one of these slots". A positive answer costs nothing (audited `access.denied`); a negative answer now requires committing a real change (draft revisions and `schedule.slot.*` audit events), usually followed by a reverting save. Bulk cells plus binary search make mapping a 93-day window a few bulk writes. Identity, count and minor versus unknown age are not disclosed | **Not resolved; mitigated.** Owner options below                                                          |
| L-1  | Low        | `POST /schedules/occurrences/:id/cancel` (3.1A) can cancel a visible holder's slot duty in a slot that also has a hidden holder: a partial change of the kind D6 forbids for the timetable (it discloses nothing)                                                                                                                                                                                                                                                                                                                                                                                                                              | **Owner question:** does D6 extend to per-duty cancellation? (Applying it would add a second oracle path) |
| L-2  | Low        | The D12 test checked duty ids but not their assignment ids                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Fixed** (`be1e86d`): (duty, assignment) pairs compared with the revision rows; mutation-checked         |
| L-3  | Low        | The refusal audit's `details.slots` is truncated by audit redaction to 25 entries plus a "…[n more]" marker; a refused 1,000-cell save does not name every refused slot (subject: the first)                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Recorded (nothing was written; the request is refused as a whole)                                         |
| I-1  | Info       | "Own view is `UNCHANGED`" would not hold for a holder that is visible but not manageable (naming it is `403`); unreachable under B13-4 within a managed program                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Documented                                                                                                |
| I-2  | Info       | The refusal audit names the slot and cell: auditors learn which slots hold a protected Person                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `audit.read` is organization-scope only (Phase 1, Batch 9); accepted                                      |

**Owner options to close R-M3 fully** (reviewer's list): (1) accept and make it explicit, for
example a "restricted" marker on such slots in `GET`, plus alerting on repeated
`timetable:holder_outside_scope` denials and edit-and-revert patterns; (2) treat slots staffed at
organization scope as organization-managed (read-only to program managers whoever holds them), so
a 409 no longer implies protection; (3) allow a protected holder in a program only if its
managers hold `workforce.read_minors` (or grant it with `schedules.manage` there); (4) keep
protected Persons out of timetable slots and schedule them through a restricted path.

**Verdicts:** M3 **mitigated, not resolved** (residual Low–Medium oracle, requires an owner
decision); D12 **met** (traceability tested against the revision rows).

## Round 3: organization-managed slots (owner decision R-M3, option 2) and single-duty cancellation (2026-11-10)

Independent read-only review of `ed107b3` and `4758ad2` (after `6b3e92d`): migration
`20261118120000_slot_management`, the classification and protected-holder rules in
`timetable.service.ts`, the cancel guard in `scheduling.service.ts`, contracts and tests.

**Verified sound:**

- **Classification:** only organization-scope working authority sets it. A new slot is
  `PROGRAM`, and no path derives or flips the classification.
- **Program managers:** a cell naming `ORGANIZATION`, or any change to an `ORGANIZATION` slot, is
  refused before anything about the holders is read.
- **Resubmission:** a caller resubmitting their own view gets `UNCHANGED`.
- **Snapshots:** the commit check and SREV include `management`.
- **Database concurrency:** a direct-SQL declassification is refused at commit, and the
  lock-then-search order is kept.
- **Other paths:** no route other than the timetable writes slot duties. PATCH and cancel
  refuse them; a hidden duty is `404` for read, history and cancel; the audit log is
  organization-scope only.
- **Unchanged rules:** I8, I9 and the 3.1A rules.
- **Error ordering:** every error a program manager can receive depends only on the request or
  on visible data.

**Verdicts:**

- **R-M3 oracle for program managers:** resolved in the steady state, with or without
  program-scoped `read_minors`. **Not resolved** when a holder's age data is corrected after
  placement (M-2).
- **L-1 (single-duty cancellation):** resolved. The started-duty exception is not a bypass.

| #   | Severity      | Finding                                                                                                                                                                                                                                                   | Disposition                                                                                                                                                                                                                        |
| --- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-1 | Medium        | A Phase 2 age reclassification (or date-of-birth correction) made every PROGRAM slot the Person ever held a violation. Started slots were then frozen (any commit touching them failed) and could not be remediated (the timetable refuses started slots) | **Fixed:** the database rule and I9P apply to slots that have not started (follow-up F-1: slot start, so a started JOINT slot with a later protected sub-interval is not frozen either); started slots are unaffected (test added) |
| M-2 | Medium        | The residual is reachable through ordinary API use (Phase 2 reclassification); on future PROGRAM slots the program manager's D6 `409` then again means "a protected Person holds this slot"                                                               | **Owner decision RM3-A** (Phase 2 interaction); detected by I9P meanwhile; not resolved                                                                                                                                            |
| M-3 | Medium policy | Because minors may hold only ORGANIZATION slots, a PROGRAM→ORGANIZATION change with unchanged visible holders can itself signal a placement                                                                                                               | **Owner decision RM3-B** (operational rule / `unstaffed`)                                                                                                                                                                          |
| L-1 | Low           | The database error for the protected rule named age protection                                                                                                                                                                                            | **Fixed:** generic text                                                                                                                                                                                                            |
| L-2 | Low/Info      | Organization managers without `read_minors` keep the D6 `409` on ORGANIZATION slots with hidden holders (they already see the count, R13); remediation needs `read_minors`                                                                                | Accepted, documented                                                                                                                                                                                                               |
| L-3 | Low           | A JOINT sub-interval duty not yet started, in a started slot, cannot be cancelled by anyone until it starts (timetable D5 vs cancel guard)                                                                                                                | **Owner decision RM3-C**                                                                                                                                                                                                           |
| L-4 | Low policy    | Program-scoped safeguarding schedulers (with `read_minors`) can no longer schedule minors in slots                                                                                                                                                        | **Owner decision** (SM1/SM3 approval)                                                                                                                                                                                              |
| L-5 | Info          | The comment on the cancel path's unlocked classification read cited D5; correctness rests on the duty row lock and the timetable locking all live duties                                                                                                  | **Fixed** (comment)                                                                                                                                                                                                                |
| L-6 | Info          | Cancelled-but-published duties are outside the rule and I9P                                                                                                                                                                                               | Revisit in Batch 3.2 (publication)                                                                                                                                                                                                 |
| L-7 | Info          | The organization-wide `workforce.read` check on the started-exception path is unreachable under B13-4                                                                                                                                                     | Kept as defence in depth; documented                                                                                                                                                                                               |
| L-8 | Info          | Slot audit events recorded only the new classification                                                                                                                                                                                                    | **Fixed:** `managementBefore` added                                                                                                                                                                                                |
| T-1 | Low           | The concurrency test did not prove both interleavings, and the revocation test could pass trivially                                                                                                                                                       | **Improved:** both serial orders now asserted deterministically; concurrent rounds still check ordering by UUIDv7 audit ids. The revocation race remains best-effort, backed by a deterministic post-revocation `403`              |
| T-2 | Low           | Missing: a started-slot residual, and probe-resistance of the program manager's responses                                                                                                                                                                 | **Added** both. A date-of-birth correction test is not added (same rule as reclassification)                                                                                                                                       |

**Follow-up pass (`767bb44`):** no new API hole from limiting the rule to unstarted slots (only
the timetable inserts slot duties, never into a started slot; the database `now()` is the
transaction start, at or before the API clock, so the check is if anything stricter); no
regressions; new tests sound. F-1 (a started JOINT slot with a protected holder's later
sub-interval duty briefly frozen) and the L-1 message being unique to its cause: **fixed** (slot
start; shared generic text). F-2 (Info): an unremediated I9P row disappears once the slot starts;
a periodic invariant check or alert is recommended for operations (Batch 3.8). Verdict unchanged:
R-M3 resolved for program managers in the steady state; the residual M-2 needs owner decision
RM3-A.

## Round 4: age corrections (RM3-A), started JOINT slots (RM3-C) (2026-11-10)

Independent read-only review of `32a7974..6461db3`, then of the fixes (`3451fda`, `5c5bc90`).
The owner asked for a focus on age-correction races, authorization bypasses and
protected-person information leakage.

**Verdicts (after the fixes):**

- **RM3-A requirements: satisfied.**
  - A correction that leaves a Person protected while they hold future program-managed slots is refused unless the caller asks for the resolution; with the resolution, those slots are classified atomically and the change is audited.
  - "Never indefinitely blocked" holds, including for Persons already in that state from earlier data. Verification-only edits and corrections that remove protection are never checked against slots.
  - The resolution only ever moves this Person's future, live program-managed slots to organization-managed.
- **Race safety: sound, no write skew.**
  - Every age path locks the Person row before searching.
  - Every duty or slot write locks its holders' Person rows `FOR SHARE` before the protected-holder search.
  - Searches are separate statements under READ COMMITTED.
  - Deadlocks are retryable `409`s on both the people and the scheduling paths.
- **Bypass resistance: good.**
  - Age-correction authority is unchanged.
  - No merge, import or account-link path writes age data.
  - The new triggers ignore `iok.allow_age_reclassification`.
- **Leakage: no direct leak.**
  - The scheduling-path refusal is generic.
  - Slot revisions and slot audit events carry only a fixed note.
  - Audit events require organization-scope `audit.read`.
- **RM3-C: correct.**
  - The effective start is the earlier of the slot's start and the duty's start, so the 3.1A exception rules apply: the exception flag, organization scope, and not one's own duty.
  - Program managers and self-cancellation are refused.

| #   | Severity | Finding                                                                                                                                                                                                                                   | Disposition                                                                                                                                                          |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Medium   | The resolution ran only on the unprotected→protected transition. A Person already protected and holding future PROGRAM slots (earlier data) could not be corrected at all, and a verification-only update fired the date-of-birth trigger | **Fixed:** the resolution runs on the resulting protected state; the date-of-birth trigger fires only on an actual change. Test with an earlier-data Person          |
| F2  | Low      | A deadlock, serialization failure or timeout on the people paths was a `500`                                                                                                                                                              | **Fixed:** `mapSlotProtectionErrors` (SQLSTATE plus message prefix) returns `409`; unit-tested                                                                       |
| F3  | Low      | After `CLASSIFY_ORGANIZATION`, program managers see exactly those slots become organization-managed as the holder disappears from their view, which links the disappearance to age protection                                             | **Owner acknowledgement needed.** Mitigation: the remediation procedure prefers whole-series classification (RM3-B); `unstaffed: null` remains an option             |
| F4  | Low      | The free-text correction reason was copied into slot revisions and slot audit events                                                                                                                                                      | **Fixed:** a fixed note (`SAFEGUARDING_CLASSIFICATION_NOTE`); the reason stays on the Person's records                                                               |
| F5  | Low      | `person.age_protected` could be stale after waiting for the lock (the details row came from the old snapshot)                                                                                                                             | **Fixed:** protection is recomputed by a fresh statement after the lock                                                                                              |
| F6  | Low      | The API clock and the database clock could disagree near midnight or a birthday                                                                                                                                                           | **Fixed:** the database decides (`organization_today()`), the same date as the commit-time check                                                                     |
| N1  | Low/Info | The protected-details `read_minors` requirement used the API date while the slot rule used the database date                                                                                                                              | **Fixed:** the requirement applies if either date makes the Person protected                                                                                         |
| F7  | Info     | The `409` tells the corrector (who has organization-wide `workforce.manage` and `read_minors`) that the Person holds future program slots, without a count or ids                                                                         | Accepted; recorded                                                                                                                                                   |
| F8  | Info     | The database backstop is trigger-based; a table-owning role could disable the triggers                                                                                                                                                    | Recorded for operations: run the application as a non-owner role; run a periodic invariant check (I9P)                                                               |
| N2  | Info     | `slot-safeguarding.ts` imports `databaseCause` from `scheduling.service.ts`                                                                                                                                                               | No cycle (`scheduling.service` does not import the people module); may move to `common/errors` later                                                                 |
| T1  | Low      | Concurrency coverage: the database backstop is not exercised under concurrency through the API, because both API paths lock the Person first                                                                                              | Partly addressed: date-of-birth race rounds and a Person-unchanged assertion were added. The database backstop is covered by direct-SQL tests and mutation SM-d/RA-d |
| T2  | Low      | The RM3-C test silently passed near local midnight                                                                                                                                                                                        | **Fixed:** it now reports itself as skipped (`ctx.skip()`)                                                                                                           |
| T3  | Info     | The direct-SQL test checks the database message, not the HTTP mapping                                                                                                                                                                     | The HTTP mapping is unit-tested (F2)                                                                                                                                 |

## Owner acceptance of the residual findings (2026-11-10)

| #   | Disposition                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F3  | **Accepted for Batch 3.1B with mitigation requirements:** classify appropriate Salah series in advance; hide `unstaffed` on organization-managed slots from program-scoped managers (**open: not implemented in 3.1B**); keep classification history and reasons restricted (holds today); **review again before production deployment** |
| F8  | **Accepted for code merge with mandatory deployment controls (not waived):** non-owner application role; migration ownership separated from application access; periodic invariant verification in Batch 3.8; privileges and trigger protections verified before production deployment                                                   |

No High-severity finding was raised in any round. Every Medium finding is fixed (M1, M2, R-M3
via D6 and option 2, M-1, M-2 via RM3-A, F1) or explicitly accepted by the owner (F3 for the
3.1B residual inference; M-3 is the same inference, mitigated by RM3-B and F3). No Low or Info
finding is open beyond the accepted and recorded items.
