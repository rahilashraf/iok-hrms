# Phase 3, Batch 3.1A — Independent Security Review

A read-only review of the Batch 3.1A backend (scheduling module, five migrations, contracts,
Phase 2 guard hooks), by a separate reviewer agent given the code and the design documents but
not the implementer's conclusions. Run on commit `20e9322`; fixes landed in `7cd1086`.

**Result: no High-severity findings.** No SQL injection (every raw query is a tagged template;
`Prisma.raw` only receives internal constant aliases), no read or write outside scope, no leak
of age-protected Persons, no `SECURITY DEFINER` functions.

## Findings and disposition

| #   | Severity | Finding                                                                                                                                                                         | Disposition                                                                                                                                                                    |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1  | Medium   | A future duty could be edited so that it starts in the past without the S24 exception (only the old start was checked)                                                          | **Fixed.** The new start is checked too; moving a start to or before now needs `exception: true` and organization scope, and is recorded as `EXCEPTION`. Test + mutation check |
| M2  | Medium   | An organization-scope manager could record an S24 exception on their **own** started duty                                                                                       | **Fixed.** Refused `403` (audited `access.denied`, `schedule:own_exception`) for PATCH and cancel (R6/S39). Test + mutation check                                              |
| L1  | Low      | After a transfer, cancelled schedule history followed the assignment into the new program (reach used the assignment's current program, not the record's frozen program)        | **Fixed.** Below organization scope a record is reached only while its frozen `program_id` equals the assignment's; otherwise it is organization-wide. Test + mutation check   |
| L2  | Low      | A caller who can see an assignment but not manage it gets `403` on a write to a hidden draft id but `404` on its read, revealing that the draft id exists                       | **Accepted for 3.1A.** UUIDs are unguessable and the assignment is already visible to that caller; revisit when drafts gain more readers (3.2)                                 |
| L3  | Low      | A well-formed but impossible cursor (e.g. month 13) reached PostgreSQL and became `500`                                                                                         | **Fixed.** The cursor's date, instant and UUID are validated (`400`). Test                                                                                                     |
| L4  | Low      | A write locks the Person row before the scope check, so an out-of-scope caller who knows an assignment id can briefly stall that Person's writes                                | **Accepted (same as Phase 2 paths).** The lock lasts one short transaction and reveals nothing; recorded for the 3.2 lock review (C7)                                          |
| I1  | Info     | `409 SCHEDULE_IMPACT` shows duty/template counts and the earliest date to a caller with `assignments.manage` but no `schedules.read`                                            | **Owner decision.** Counts are needed to act on the refusal; no duty details are returned                                                                                      |
| I2  | Info     | The published-only projection carries working-copy `version`/`updatedAt`                                                                                                        | Not reachable in 3.1A (nothing published); **to fix in 3.2**                                                                                                                   |
| I3  | Info     | `self_prepared` marks the last editor, not the author                                                                                                                           | Recorded: 3.2 publication must decide self-involvement by the **holder** (R6.1), not by this flag                                                                              |
| I4  | Info     | `listTemplates` stops at 1,000 rows; work locations are not re-checked for template-materialized or bulk duties; unmapped commit-trigger errors from Phase 2 paths become `500` | Recorded for 3.1A follow-up / 3.2 (integrity, not authorization)                                                                                                               |

## Checked and sound

Scope and SELF filtering on reads and writes; Payroll and EMPLOYEE have no reach; B13-4
dependencies; age protection in every predicate; list/single-read parity; `ownerOf()` TOCTOU
(immutable `assignment_id`, re-checked under lock); lock order; idempotency (actor-scoped key,
body hash, access re-checked before replay); strict validation and bounds; append-only and
no-delete/TRUNCATE guards; deferred containment and revision checks; problem details never
carry driver messages; reasons redacted.

The reviewer could not fully trace whether every Phase 2 path takes the Person lock before
`assertNoScheduleImpact`; the deferred `assignments_schedule_guard` refuses at commit in any
case (tested, including the T6 race).
