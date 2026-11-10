# Phase 3, Batch 3.2 — Security Review

**Scope:** branch `feature/phase-3-batch-3.2-publication` versus `main` `072e6dd`. Covered:

- the publication engine;
- discard-change;
- workforce impact and its Phase 2 integration;
- move-future-duties;
- the program-deactivation check;
- the migrations and contracts.

**Method:** an independent, read-only review by a separate agent that received the code and the design documents, not this batch's conclusions. It edited nothing and ran nothing. Each finding was then fixed and retested by the implementer. "Confirmed" means confirmed by tracing the code.

**Data:** synthetic only.

## Findings and resolution

| ID  | Severity           | Finding                                                                                                                                                                                                                     | Resolution                                                                                                                                                                                                                                                      | Evidence                                           |
| --- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| M1  | Medium (confirmed) | An impact resolution could cancel or REASSIGN duties of **organization-managed slots** without organization scope. This bypassed SM1/P32-2, which the timetable and the cancel path enforce.                                | **Fixed.** `canResolve` now requires organization-scope `schedules.manage` **and** organization-wide `workforce.read` when any affected duty belongs to an organization-managed slot. The refusal then carries no token, and a resolution sent anyway is `403`. | `schedules-impact` "M1"; mutation C9               |
| M2  | Medium (confirmed) | `GET /assignments/:id/schedule-impact` checked only `assignments.manage`. A program manager without `read_minors` got `200` and `blockedByStartedDuties` for a minor's assignment, where every Phase 2 route returns `404`. | **Fixed.** The preview applies the Phase 2 assignment visibility (`workforce.read` plus age protection) and returns `404` otherwise. `blockedByStartedDuties` is returned only with schedule visibility.                                                        | `schedules-impact` "M2"                            |
| L1  | Low (confirmed)    | A resolution's cancellation of a published duty copied the **working** copy, so an unpublished pending edit became published as part of the cancelled snapshot. This contradicted P32-11.                                   | **Fixed.** The cancellation of a published original restores its published values first. Applies to resolutions and move-future-duties.                                                                                                                         | `schedules-impact` "L1"                            |
| L2  | Low (confirmed)    | "Started" was judged on the working start only, so a duty published for an earlier time today but moved later without publishing counted as unstarted. That breaks owner decision ST.                                       | **Fixed.** Started now means the working **or** the published start has passed. This applies to the END/START_LATER refusal, the TRANSFER cut, move-future-duties, and the database I6 relaxation (commit check, assignment guard, view).                       | `workforce-impact.spec` (unit); migration          |
| L3  | Low (confirmed)    | History listed a one-item `DISCARD` publication with `itemCount 0` to a reader who cannot see the duty. That revealed that a hidden duty's change was discarded, and by whom.                                               | **Fixed.** Below organization scope, a publication whose items are all hidden from the reader is not listed. Empty publications, which have no items, still are.                                                                                                | `schedules-publication` (scope test); mutation C12 |
| L4  | Low (hypothesis)   | Rows that became pending after the first read were published without being locked, so a concurrent edit could publish an unchecked revision.                                                                                | **Fixed.** Every planned row is locked `FOR UPDATE` and must still be at its planned revision. Otherwise the request is a retryable `409 CONFLICT` and nothing is published.                                                                                    | Concurrency suite                                  |
| I1  | Info               | `move-future-duties` and resolutions publish without `schedules.publish`.                                                                                                                                                   | **By design, P32-10.** Owner confirmation is requested in `OPEN-DECISIONS.md` §11.                                                                                                                                                                              | —                                                  |
| I2  | Info               | `move-future-duties` locked the assignment before the Person, and checked its version before the idempotency replay.                                                                                                        | **Fixed.** The Person is locked first, and the version is checked inside the idempotent work, so a replay returns the stored result.                                                                                                                            | —                                                  |
| I3  | Info               | The `PUBLISHED_OVERLAP` precheck considers duties hidden from the caller on the same assignment.                                                                                                                            | **Accepted.** It reveals only that a conflict exists, with no id or values, for a Person already visible to the caller.                                                                                                                                         | —                                                  |
| I4  | Info               | The S37 refusal text names "published or started duties" even without schedule visibility.                                                                                                                                  | **Accepted.** Same codes and wording policy as owner decision I1.                                                                                                                                                                                               | —                                                  |

Also found in testing (not by the review): `POST /schedules/publications` stored its full response for replay. A publication of about 3,000 items exceeds the 64 KB idempotency-response limit, which caused a `500`. The stored record is now the publication without items. The items are read back from the append-only item table, so a replay returns the same body.

## Checked and found sound (reviewer's summary)

- **Publish scope:**
  - The program must be in `publish.org/programs`, which holds active programs only.
  - There are no anchor scopes.
  - Below organization scope, a frozen-program duty needs `o.program_id = a.program_id`.
  - Ended assignments are organization-only.
  - Age protection (`minorOkSql`) is applied per duty.
  - Organization-managed slot groups are publishable at organization scope only.
- **Permissions:**
  - `schedules.publish` requires `schedules.read`, enforced per role.
  - Payroll Staff has no `schedules.*` permission.
  - Only OWNER and ADMIN gain `schedules.publish`.
- **No disclosure:**
  - Withheld units are dropped silently, with no count.
  - `NOT_PENDING` for a hidden id looks the same as for an unknown id.
  - The preview, the publish response, the problem extensions and the awaiting queue list only publishable members.
- **Self-involvement (R6):** enforced on every member of a unit, including named ids. `excludeSelfInvolved` only removes units. Resolutions check the changed and target assignments, self-moves are refused, and discard restores the published values exactly.
- **Transactions and idempotency:**
  - Authority is re-read inside the transaction before any idempotency replay.
  - Replays happen before version checks.
  - Stored bodies hold ids and Phase 2 data only.
  - Publication is all-or-nothing.
  - The exclusive lock (C7) is taken whenever `scheduleResolution` is present.
- **Impact token:** HKDF-SHA256 from the server secret with its own label. It binds the change and every affected duty and template id:version. Comparison uses `timingSafeEqual`. A stale token gets `SCHEDULE_IMPACT_CHANGED`, and the token is given only to callers who may resolve.
- **SQL:** all raw SQL uses Prisma tagged templates. `Prisma.raw` is used only for constant aliases, and there is no `$queryRawUnsafe` in the product code.
- **Migration:** the replaced functions differ from their predecessors only by:
  - the I6 relaxation for started duties;
  - the publication-backing rule;
  - the succession rule.
    Append-only and TRUNCATE guards are present, and the permission insert is idempotent.

## Residual risks (unchanged; not resolved by this batch)

- **F3** (accepted for 3.1B with mitigations): 3.2 adds no new inference path; L3 above closes the one the review found. Still open before production:
  - `unstaffed` on organization-managed slots for program-scoped timetable readers;
  - the pre-production re-review.
- **F8** (accepted for merge with mandatory deployment controls): 3.2 adds further trigger-based backstops (append-only history, publication backing, succession), which a table-owning role could disable. Still open:
  - a non-owner application role;
  - separated migration ownership;
  - periodic invariant verification (Batch 3.8, now including PUBI);
  - privilege and trigger verification before deployment.
