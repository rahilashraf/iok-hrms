# Phase 3, Batch 3.3 — Overlap Detection and Authorization (Backend)

Scope: **overlap detection** between different assignments of one Person (working and
published duties), the **overlap authorization** engine (standing, temporary and one-time
authorizations; revocation), **cross-program visibility** of overlaps (S29), and the
**publication gate** for unauthorized overlaps (S9, S10; ARCHITECTURE §7; API-CONTRACTS §5).
Authorized 2026-11-11 on `main` at `f739ae92` (the Batch 3.2 squash merge, PR #29).
**Backend only:** no supply coverage (3.4), no notifications or expected-work API and no
scheduled-time totals (3.5), no frontend (3.6/3.7). Verification:
[`BATCH-3.3-LOCAL-VERIFICATION.md`](BATCH-3.3-LOCAL-VERIFICATION.md); security review:
[`BATCH-3.3-SECURITY-REVIEW.md`](BATCH-3.3-SECURITY-REVIEW.md); performance:
[`../perf/phase-3-3.3.md`](../perf/phase-3-3.3.md).

## Precise scope

| In scope (implemented)                                                                                                                            | Deferred (documented, not substituted)                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Detection between different assignments of one Person, working and published views, half-open intervals, overnight and DST on real instants       | Scheduled-time totals, expected segments and unique-time accounting (3.5)                    |
| Authorizations `STANDING`, `TEMPORARY`, `ONE_TIME`; revocation with the affected future published overlaps; immutable, append-only history; audit | Notifications of revocations or blocked publications (3.5)                                   |
| `schedules.approve_overlap` (ORGANIZATION, PROGRAM; OWNER and ADMIN); both programs; never the Person                                             | Supply coverage and its overlap interactions (3.4)                                           |
| `GET /schedules/overlaps` with full or `BUSY` sides (S29, O3); `GET/POST /schedules/overlap-authorizations`; `POST …/:id/revoke`                  | Frontend (3.6/3.7)                                                                           |
| Publication: `OVERLAP_UNAUTHORIZED` blocking problem; `OVERLAP_DIFFERENT_LOCATIONS` warning; workforce-impact successors held as drafts (R4.7)    | Same-assignment overlaps: unchanged (I1, I2 exclusion constraints; no authorization applies) |

## Owner decisions taken before implementation (2026-11-11)

| ID  | Question                                      | Decision (implemented)                                                                                                                                                                                                        |
| --- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | What does a `ONE_TIME` authorization bind to? | The **approved interval**: each named duty's interval at approval is recorded; the authorization covers the duty only while its current interval lies within it. Moving or extending it beyond makes the overlap unauthorized |
| O2  | What do `STANDING` and `TEMPORARY` bind to?   | The **programs recorded at approval** (`program_a_id`, `program_b_id`); a duty's frozen program must equal them. A transfer of either assignment therefore needs a new authorization                                          |
| O3  | What does a `BUSY` side show?                 | Only the **overlapping portion** of time and the authorized/unauthorized status; nothing else about the other duty                                                                                                            |
| O4  | Duplicate authorizations                      | **Refused** (`409 CONFLICT`): one ACTIVE `STANDING` per pair (partial unique index); ACTIVE `TEMPORARY` ranges of a pair never overlap (exclusion constraint); `ONE_TIME` may coexist                                         |

## Design choices made while implementing (owner confirmation requested)

Each is listed in `OPEN-DECISIONS.md` §12 as **Confirmation requested**.

| ID     | Choice                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P33-1  | **Validity dates** apply to **both** duties' attribution dates (`local_date`): an overnight duty attributed to the previous day is covered by a `TEMPORARY` range only if both dates fall within it                                                                                                                                                    |
| P33-2  | **Organization-managed slot duties**: an overlap involving one is authorized only by an authorization approved at **organization scope** (`approver_scope = ORGANIZATION`); a `ONE_TIME` naming one needs an organization-scope approver (matches SM1 and P32-2)                                                                                       |
| P33-3  | **Publication refusal shape** (deviation from API-CONTRACTS' standalone `422 OVERLAP_UNAUTHORIZED`): an unauthorized overlap is a problem code `OVERLAP_UNAUTHORIZED` inside the existing `422 PUBLICATION_BLOCKED` (one refusal mechanism, listing every problem at once). The subject is the caller's own in-set duty; the other side is never named |
| P33-4  | **Different locations** give a new publication warning `OVERLAP_DIFFERENT_LOCATIONS` (acknowledged through `acknowledgeWarnings`), for authorized overlaps at two known different work locations (ARCHITECTURE §7.3)                                                                                                                                   |
| P33-5  | **What publication checks**: the published state **after** the publication (the named duties at their working values, every other duty at its published values). Drafts of the other program do not block; they are flagged in the working view and in the preview                                                                                     |
| P33-6  | **Workforce-impact successors** that would be published into an unauthorized overlap, or an authorized one at different locations (a warning nobody can acknowledge there), **stay drafts** for a publisher (R4.7; narrowing the 3.2 F1 exception, never widening it)                                                                                  |
| P33-7  | **`BUSY` sides** are returned only to a caller who **manages** the visible side (schedule working access, "when scheduling that Person", S29). A read-only caller of one program sees no cross-program overlap at all                                                                                                                                  |
| P33-8  | **Creation preconditions**: both assignments ACTIVE and current or upcoming; `TEMPORARY` `validTo` not in the past; `ONE_TIME` names 2–50 live, not-yet-started duties of the two assignments, at least one of each                                                                                                                                    |
| P33-9  | **Audit actions** are `schedule.overlap.authorized` and `schedule.overlap.revoked` (the `schedule.*` family) instead of API-CONTRACTS' `overlap.authorized`/`overlap.revoked`                                                                                                                                                                          |
| P33-10 | **Authorization state** is reported as `state` (`ACTIVE`, `EXPIRED`, `REVOKED`; `EXPIRED` derived from a past `TEMPORARY` `validTo`), and the list filter is `state` (API-CONTRACTS wrote `status`); `assignmentId` is an extra filter                                                                                                                 |
| P33-11 | **Overlap list view**: `view=WORKING` (default; needs schedule management) or `view=PUBLISHED` (needs `schedules.read`); range at most 93 days                                                                                                                                                                                                         |
| P33-12 | **Lock order**: shared access lock → Person `FOR UPDATE` → assignments `FOR SHARE` → named duties `FOR SHARE` → authorization row. Publication already locks the Persons of its pending duties, so approval, revocation and publication serialize per Person                                                                                           |

Added after the security review (see the review document): **P33-13** an organization-scope
authorization is revoked only at organization scope; **P33-14** (owner decision requested)
probe drafts can widen what a `BUSY` side reveals.

## Owner acceptance review of PR #30 (2026-11-11)

- **P33-1 … P33-13 approved**, subject to the privacy refinement below.
- **P33-14 accepted with conditions.** Cross-program `BUSY` stays in both views, which is needed
  to detect conflicts before publication. All visibility, scope and safeguarding restrictions
  remain. The residual inference risk and the pre-production monitoring and anti-probing items
  are recorded in `OPEN-DECISIONS.md` §12.
- **P33-15, approval metadata visibility** (requirement 1, implemented in `47302ad`).
  - Ordinary authorized readers see an authorization's status and scheduling information:
    kind, dates, programs, approver scope, times, and the `ONE_TIME` duties and approved
    intervals.
  - Only callers with `schedules.approve_overlap` over **both recorded programs** see the
    free-text statement and reasons and the approver and revoker identities. Organization
    scope counts as both. Everyone else gets those fields as `null` with
    `approvalDetails: 'WITHHELD'`.
  - The fields became nullable and the marker is additive. Routes, queries and scopes are
    unchanged. This is a recorded deviation.
- **Requirement 2, `ONE_TIME` against Salah timetable changes.** A deterministic test in
  `schedules-overlaps.int-spec.ts` covers four steps:
  1. Shortening a slot duty within its approved interval keeps the overlap authorized, and
     publication succeeds.
  2. Moving it beyond the interval makes it unauthorized and blocks publication with
     `OVERLAP_UNAUTHORIZED` on that duty. The published values are unchanged.
  3. A new `ONE_TIME` at the moved interval permits publication.
  4. Extending it beyond that interval blocks publication again until it is re-approved.
- **Requirement 4.** F3, F8 and SM5 are preserved and remain open. The Batch 3.2
  workforce-impact publication exception stays narrow.

## Database (forward-only, additive)

`20261121120000_overlap_authorizations`:

- Enums `overlap_authorization_kind` (`STANDING`, `TEMPORARY`, `ONE_TIME`) and
  `overlap_authorization_status` (`ACTIVE`, `REVOKED`).
- `overlap_authorizations`: the Person, the ordered pair (`assignment_a_id < assignment_b_id`),
  the programs at approval, kind and dates (CHECKs per kind), compatibility statement and
  reason (non-blank, ≤ 500), approver and scope, revocation fields (all or none), version.
  Composite foreign keys `(assignment_x_id, person_id) → assignments(id, person_id)` keep both
  assignments the Person's.
- `overlap_authorization_occurrences`: the `ONE_TIME` duties with their approved intervals.
- Duplicate guards (O4): partial unique index `overlap_authorizations_standing_key`; gist
  exclusion `overlap_authorizations_temporary_key` on `(a, b, daterange [])` for ACTIVE
  `TEMPORARY`.
- Triggers: `overlap_authorizations_guard` (a new row is ACTIVE at version 1, with the
  assignments' programs, both assignments ACTIVE, never approved by a user linked to the
  Person; an update is only one ACTIVE → REVOKED with every other column unchanged and
  version + 1, never by a user linked to the Person); no delete or truncate (append-only);
  the occurrence guard (`ONE_TIME`, ACTIVE, a duty of the pair) and append-only occurrences;
  the deferred commit check (a `ONE_TIME` names a duty of each assignment).
- Index `shift_occurrences_person_published_idx` (gist on the Person and the published
  interval, live published duties) for published-state checks.
- Permission `schedules.approve_overlap` activated (ORGANIZATION, PROGRAM; sensitive;
  delegable; depends on `schedules.read`), granted to OWNER and ADMIN only.

No existing row changes (upgrade test from the 3.2 head with overlapping drafts).

## API

| Route                                               | Access                                                                                 | Notes                                                                                                                                                                        |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/overlaps`                           | `schedules.read` (route); per side: visibility, or management for `view=WORKING`       | `from`, `to` (≤ 93 days), `programId`, `personId`, `status`, `view`, `limit` ≤ 500, `cursor`. Each side `FULL` or `BUSY` (O3, P33-7); times are the overlapping portion only |
| `GET /schedules/overlap-authorizations`             | `schedules.read`; both assignments visible (with age protection)                       | `personId`, `assignmentId`, `state`, `limit`, `cursor`                                                                                                                       |
| `POST /schedules/overlap-authorizations`            | `schedules.approve_overlap` covering both programs; both assignments visible; not self | `Idempotency-Key` optional; `201`; `404` when either assignment is not visible (indistinguishable from unknown); `403` for one-program approvers and self                    |
| `POST /schedules/overlap-authorizations/:id/revoke` | As for creation, on the recorded programs                                              | `{version, reason}`; returns the authorization and `affected` (future published overlaps it no longer covers, projected for the caller)                                      |

Publication (`/schedules/publications`, preview and publish) adds `OVERLAP_UNAUTHORIZED` and
`OVERLAP_DIFFERENT_LOCATIONS`; nothing else changes.

## Safeguards (how each owner constraint is met)

- **Both programs, never self.** `assertApprover` (service) and the guard trigger (database).
  The subject Person is the only holder of either assignment, so "any holder" reduces to it.
- **Scope and age protection.** Both assignments must be visible to the approver through the
  existing `scheduleVisibleSql` (frozen program, scope, `workforce.read_minors`); otherwise
  `404`, the same as an unknown id. Revocation uses the same predicate on the recorded pair.
- **Organization-managed slots.** P33-2 in detection and in `ONE_TIME` creation.
- **No disclosure.** `BUSY` sides carry nothing but the marker; `authorizationId` and
  `differentLocations` need both sides visible; publication problems name only the caller's
  duty; revocation's `affected` list is projected for the caller.
- **No access conferred.** An authorization changes no duty and no visibility; it is read only
  by the classification. It never publishes anything (no write path from approval to
  publication).
- **Same-assignment prohibition.** Unchanged: I1 and I2 are database exclusion constraints;
  detection pairs only different assignments.

## Residual risks tracked from earlier batches (not resolved by this batch)

- **F3** — accepted (3.1B). 3.3 adds no inference path: `BUSY` sides carry only the overlap
  portion and status; authorization listings need both assignments visible; publication
  problems name only the caller's duty. **Still open (pre-production):** `unstaffed` on
  organization-managed slots for program-scoped readers; pre-production re-review.
- **F8** — accepted with mandatory deployment controls. 3.3 adds trigger backstops
  (immutability, self-approval, append-only). **Still open:** non-owner application role,
  separated migration ownership, periodic invariant verification (3.8), privilege/trigger
  verification before deployment.
- **P32-10 / F1** — the impact exception remains narrow; 3.3 only narrows it further (P33-6).
- **SM5** — unchanged (slot duty `PATCH` refused; future design item).

## Changes to earlier code (necessary, documented)

- `publication.service.ts`: the overlap gate in preview and publish (P33-3, P33-4).
- `workforce-impact.service.ts`: `publishableSuccessors` locks the successors' Persons and
  keeps successors with unauthorized or different-location overlaps as drafts (P33-6).
- `scheduling.service.ts` `databaseCause`: Prisma's raw-query wrapper (`P2010`) now yields the
  underlying SQLSTATE, so constraint refusals inside raw queries map to client errors instead
  of `500` (found by the O4 duplicate tests).
- Tests: upgrade tests that fingerprint role permissions now also exclude
  `schedules.approve_overlap`; the route-protection, permission catalogue and Phase 2
  acceptance pins list the new routes and permission; the backup rehearsal covers the new
  tables, guards and constraints.
