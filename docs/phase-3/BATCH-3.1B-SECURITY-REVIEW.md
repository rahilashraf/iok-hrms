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
