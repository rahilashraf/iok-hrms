# Phase 2, Batch 2.8 — Implementation Notes

Scope: the PROGRAM and ASSIGNED_PEOPLE scoped authorization backend (authorized 2026-11-06),
on the merged Batch 2.7 baseline (`fc7a652`). Decisions P40, P22, P11 and P24 were approved
exactly as recommended (`docs/DECISIONS.md`). **No frontend work**, no new supervision model,
no DEPARTMENT activation. Security review: [`BATCH-2.8-SECURITY-REVIEW.md`](BATCH-2.8-SECURITY-REVIEW.md).

## Already approved, newly approved, clarifications, deferred

| Kind                          | Items                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Already approved              | Scope model and coverage rules (ARCHITECTURE §8, PERMISSIONS-AND-SCOPES §1, §4); SELF limited to `/me/*` (Batch 2.5); designations confer nothing (P21, P45); `workforce.manage` organization-only (P32); DEPARTMENT inert (P35)           |
| Newly approved 2026-11-06     | P40 (general supervision covers the Person and all current/upcoming assignments), P22 (current and upcoming only; nothing from the day after the inclusive end), P11 (no scoped grants in invitations), P24 (roles documented, not seeded) |
| Implementation clarifications | Listed below, for review                                                                                                                                                                                                                   |
| Review amendments 2026-11-06  | Q1–Q5 and F4 Option 1 (PR #21 review; `docs/DECISIONS.md`), implemented below under "Review amendments"                                                                                                                                    |

## Architecture: one coverage model, two independent evaluators

- **`covers()`** (single records, mutations): `AuthorizationService.grantsCover` with the new
  `ProgramScopeResolver` and `AssignedPeopleScopeResolver`. For a person, assignment or
  program target it loads the target's **scope facts** once per check in ONE statement: the
  actor's live `users.person_id` and whether that Person is ACTIVE; which programs named by the
  actor's PROGRAM grants are ACTIVE; the target's current or upcoming programs; and the Persons
  currently supervising it. "Today" is the API clock's organization date (passed as `asOf` by
  the services so every check in a request uses one date).
- **`listPredicate()`** (lists, narrowing): parameterized SQL in
  `apps/api/src/workforce/scope-coverage.ts` (`personCoveredSql`, `assignmentCoveredSql`,
  `minorOkSql`, `personVisibleSql`, `assignmentVisibleSql`), built from a per-permission
  `Coverage {org, programs, anchor}` validated against the database (live link, active
  programs). Grants are OR-ed; age protection is AND-ed. Nothing is filtered in memory.
- **Parity** (`test/scope-parity.int-spec.ts`): 12 seeded random worlds; for every actor,
  Person and assignment, `covers()` equals list membership. A deliberately broken predicate
  makes every seed fail (negative control, recorded in the verification report).
- **SELF** never counts outside `/me/*` (`nonSelf`). **DEPARTMENT** has no resolver and cannot
  be granted. **Organization** grants keep their behaviour.

## Coverage rules as implemented

| Scope (`scope_id`)                        | Person covered when                                                                                      | Assignment covered when                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| PROGRAM (ACTIVE program)                  | They hold a current or upcoming ACTIVE assignment in the program                                         | It is in the program and current or upcoming and ACTIVE                                              |
| ASSIGNED_PEOPLE (own live, ACTIVE Person) | The anchor supervises them now: generally, or through one of their current or upcoming assignments (P40) | It is current or upcoming and the anchor supervises it now, or supervises its holder generally (P40) |

"Now" = ACTIVE, `start_date <= today`, `end_date` null or `>= today`; future supervision grants
nothing yet, ended or cancelled supervision nothing any more. Age-protected Persons need
`workforce.read_minors` coverage as well. Expired and revoked grants are ignored from the next
request (grants are re-read per request and inside every mutation).

## Narrowing (every read)

- **Directory:** rows, totals, `q` search and summaries use the predicate; work filters
  (`programId`, `positionId`, `workLocationId`, `engagementKind`) match covered work only.
- **Profile and engagements:** an engagement appears only with covered assignments, and only
  those (a shared multi-program engagement shows each manager their own program's part);
  `includeCancelled` is organization-only (`403`).
- **Assignments:** list and detail use the predicate; `phase=ended` is empty for unit scopes;
  `primarySupervisor` respects age protection.
- **Supervision:** unit scopes see assignment supervision of covered assignments and, for an
  anchor, their own general relationships with a visible Person; general relationships are not
  program data. Cancelled rows organization-only.
- **Oversight:** listed to `organization.read` or `workforce.read` holders covering the program;
  `hasProgramGrant` (does the designated Person's account hold an effective PROGRAM grant for
  the program?) only for `grants.read` organization-wide holders.
- **History:** unit scopes see Person and work-contact revisions and those of covered
  assignments, their engagements and their supervision; assignment and assignment-supervision
  revisions only in the assignment's current program context, and a transfer's reason withheld
  (review Q1, Q2); oversight and general-supervision history stay organization-only; protected
  snapshots stay organization-only.
- **Protected details:** readable with `workforce.read_protected` covering the Person (audited);
  writes organization-wide.
- **`/users/:id`** names the linked Person only when `workforce.read` covers them;
  **`/access/me`** and grant lists add `scopeLabel`.

## Changes under PROGRAM scope

| Operation                                                           | Requirement                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Create an assignment                                                | `assignments.manage` covering the new program (checked before any replay) + the Person visible (incl. age protection)                      |
| Correct, end, cancel                                                | The assignment visible and, without organization-wide authority, `assignments.manage` covering the assignment itself (current or upcoming) |
| Transfer                                                            | Both the old and the new program covered (`403` audited `cross_program_transfer` otherwise)                                                |
| Reinstate ended work                                                | Organization-wide only (ended work is outside every unit scope)                                                                            |
| Assignment supervision create / end / cancel                        | The assignment visible and covered as above; the named supervisor visible to the caller                                                    |
| Persons, engagements, general supervision, oversight, account links | Organization-wide only (unchanged)                                                                                                         |

Routes: assignment and assignment-supervision mutations use the resource guard
(`RequirePermissionsForResource('assignments.manage')`); the services re-read grants and
coverage under the shared access-control lock and refuse an actor who no longer holds the
permission anywhere (`403`) before any lookup.

## Grants

- `POST /access/grants`: `PROGRAM` needs `scopeId` (an ACTIVE program, `400` unknown, `409`
  inactive); `ASSIGNED_PEOPLE` derives the anchor from the grantee's live link (`409` unlinked,
  `400` for a different `scopeId`, `409` inactive Person); `DEPARTMENT` and a `scopeId` on
  ORGANIZATION/SELF are `400`. Delegation, organization-wide `roles.assign`, no self-grant,
  account control and audit unchanged. Duplicate detection includes the scope id.
- Roles may list `PROGRAM` and `ASSIGNED_PEOPLE`; permissions are effective only at scopes they
  allow; a role whose permissions are usable at none of its scopes is refused.
- Invitations unchanged: `ORGANIZATION` and `SELF` only (P11). The current administration UI
  offers only those scopes too (frontend unchanged; Batch 2.9).

## Migration `20261110120000_scoped_authorization` (forward-only)

- Pre-flight: refuses to apply (changing nothing) while unrevoked PROGRAM, ASSIGNED_PEOPLE or
  DEPARTMENT grants exist (inert rows never silently become access). Tested, including revoking
  and re-applying.
- `user_role_grants_scope_ref`: DEPARTMENT refused; PROGRAM needs an ACTIVE program (FOR
  SHARE); ASSIGNED_PEOPLE must equal the grantee's own linked Person (FOR SHARE) and that Person
  ACTIVE; a revoked grant is never reinstated; revocation always allowed.
- `user_person_link_guard` extended: unlinking or re-pointing is refused while an unrevoked
  ASSIGNED_PEOPLE grant is anchored to the current Person (the API revokes first, reason
  `ACCOUNT_UNLINKED`), so relinking revives nothing.
- Existing: program deactivation refused while unrevoked PROGRAM grants reference it; index
  `user_role_grants_scope_active_idx (scope_type, scope_id) WHERE revoked_at IS NULL`.
- No column, index, permission, role or existing grant changes (upgrade test).

## Concurrency

Mutations: shared access-control lock → session and grants re-read → Person rows → engagement
→ assignments; coverage re-evaluated with the transaction (facts read under its locks and
snapshot). Grant, role and link changes hold the lock exclusively, so a revocation, role edit or
unlink either commits first (the mutation sees it and is refused) or waits. Batch 2.7 advisory
locks (supervision target, pair and cycle; oversight) are unchanged and compatible: no new row
lock was added. Tested with held transactions (`test/scoped-concurrency.int-spec.ts`).

## Implementation clarifications (for review)

1. **SELF excluded on scoped routes** (Batch 2.5 decision carried forward): a SELF grant never
   adds coverage to `/people`, `/assignments`, `/engagements` or supervision routes.
2. **Engagement narrowing:** an engagement with no covered assignment is hidden (`404`) for unit
   scopes; `includeCancelled` (engagements, supervision, oversight) is organization-only.
3. **General supervision is not program data:** PROGRAM readers do not see general
   relationships; an ASSIGNED_PEOPLE anchor sees only their own. Ending or cancelling one the
   caller cannot list is `404` (found by the scope suite; was `403`).
4. **History** for unit scopes follows the entities' current coverage and, since the review
   amendments, the assignment's current program context (Q1).
5. **The named supervisor must be visible** to a scoped manager creating assignment
   supervision (no probing of Persons outside the scope).
6. **Organization-only permissions in scoped roles** are refused at definition when the role
   has no scope where they apply, and are never effective at a unit scope.
7. **Revoked or expired last grant:** the next request is `403` at the route guard (no
   permission held anywhere), not an empty list.
8. **`hasProgramGrant`** checks effective (unrevoked, unexpired) PROGRAM grants of the
   designated Person's linked account for that program.
9. **The anchor's own general relationships** are listed to the anchor in any phase (ended or
   upcoming) as long as the supervisee is visible.

## Review amendments (PR #21 review, approved 2026-11-06)

| Decision                   | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 history program context | `PeopleService.history`: for readers without organization-wide `workforce.read`, an assignment revision (or a revision of supervision on that assignment) needs `revision.program_id = assignment.program_id` in addition to coverage. Every assignment and assignment-supervision revision records its program when written (Batch 2.4/2.7), so no migration; a revision without a program is hidden from unit scopes (fail closed). Applies to PROGRAM and ASSIGNED_PEOPLE readers alike; organization-wide readers are unchanged                                                                                                                                                                                                                                 |
| Q2 transfer reason         | Same method: `reason` is `null` on `transferred` assignment revisions for unit-scope readers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Q3 deactivation            | `PeopleService.setStatus`: `409 CONFLICT` while an unrevoked, unexpired ASSIGNED_PEOPLE grant is anchored to the Person (count in the message, no grant ids); nothing revoked. Migration `20261111120000_anchor_deactivation_guard` (forward-only): pre-flight refusal if a Person who is not ACTIVE already anchors such a grant, and trigger `persons_anchor_grants_guard` refusing ACTIVE → INACTIVE/MERGED; its message maps to the same `409`; trigger `user_role_grants_anchor_validity` refuses changing an unrevoked grant's validity while its anchor is not ACTIVE (re-review R4). Grant creation now reads the anchor Person `FOR SHARE` (lock order users → persons), so a concurrent deactivation is a `409`, not a `500` (found by the new race test) |
| Q4 audit marker            | `WorkService`: before and after an assignment creation or transfer (in the transaction), the Person-level read permissions the actor's non-SELF grants cover are compared; any newly covered ones add `coverageExtended: true, extendedPermissions` to `workforce.assignment.created` / `.transferred`, and to `.corrected` for a reinstatement (re-review R2)                                                                                                                                                                                                                                                                                                                                                                                                      |
| F4 Option 1                | Unchanged behaviour, documented: see "Known limitations" and the security review                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Tests: `test/scoped-review.int-spec.ts` (15: history, reason, anchor, races, coverage marker and
P22 timing) and a third `scoped-migration` test (pre-flight refusal and apply).

### R1 and R7 (approved 2026-11-06, second PR #21 review)

**R1 cutoff, verified before implementation.** Every program change goes through
`WorkService` (the only writer of `assignments.program_id`), which writes a `transferred`
revision recording the new program in the same transaction; revisions are append-only
(trigger since Batch 2.3) and record their program (Batch 2.4). So the most recent transfer into
the current program is the latest `transferred` revision, and its organization-local date is the
cutoff. Two limits, handled without approximating:

- `recorded_at` is the API clock (the same clock as "today", set explicitly since re-review L4).
  The cutoff is a calendar date in the organization's time zone, as every other P22 date is.
- Data written outside the API could change a program without a revision. Existing rows: the
  history is trusted only if the latest transfer went into the current program and every later
  revision (or every revision, without a transfer) records the current program; otherwise every
  ended relationship is hidden from unit scopes (fail closed; re-review L1). From now on: migration
  `20261112120000_assignment_transfer_revision_guard` adds a deferred constraint trigger that
  refuses, at commit, a program change without its `transferred` revision written by the same
  transaction (matched by `xmin`; the API uses no savepoints).

| Rule               | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1                 | `keptAfterTransferSql` (supervision-projection): for unit scopes, an assignment-supervision row is kept when it has not ended (end date null or on/after today) or its end date is strictly after the cutoff (L2: ending on the transfer date, it is kept only on that date). Applied to both supervision lists, the end/cancel lookup (`404` otherwise) and supervision history. Organization-wide readers: unchanged. No row is altered                                                                                                                                                         |
| R7                 | `nameFilter` (supervision-projection): organization-wide readers keep the age-protection filter; unit scopes name a Person only if `personVisibleSql` (non-SELF `workforce.read`, plus `read_minors` when age-protected) holds or it is the reader's own linked Person. Applied to both supervision lists (both parties), `primarySupervisor` (assignment detail and list), supervision history revisions (`supervisorPersonId`), the end/cancel lookup, oversight listed through PROGRAM-scoped `workforce.read`, and an idempotent replay of supervision creation (visibility re-checked first) |
| Audited, unchanged | `/me/assignments` supervisor names (self-service, Batch 2.7); oversight for `organization.read` holders (Batch 2.7); mutation responses (only reachable for relationships the caller can list, or by organization-wide authority); directory items carry no supervisor data                                                                                                                                                                                                                                                                                                                       |

Tests: `test/scoped-supervision-visibility.int-spec.ts` (16: cross-program supervisors,
overlapping scopes, own Person, age-protected supervisors, ASSIGNED_PEOPLE co-supervisors,
end/cancel `404`, oversight, `/me/assignments`, loss of coverage, transferred assignments with
ended, ending-today and current supervision, fail-closed legacy data, the trigger, and a held
transfer race, the `asSupervisor` list, a replayed create, legacy history not recording the current program, and a valid raw-SQL transfer); 12 of them fail against the previous code (10, then 2 after the re-review fixes).

## Known limitations

- Security review finding 4, accepted (Option 1): creating an assignment in a covered program
  for a Person the caller can already see extends that caller's PROGRAM-scoped coverage
  (including `read_protected` held at PROGRAM scope) to the Person **from the moment of
  creation**, because P22 counts upcoming assignments however far ahead they start. A back-dated
  assignment that has already ended widens nothing, and cancelling removes the coverage on the
  next request. Audited: the creation (or transfer) event, with `coverageExtended` when it
  widened the actor's coverage, and every protected-details read.
- An expired (unrevoked) supervisor grant does not block deactivation; expiry is permanent.
- R1 is date-based: a relationship recorded after a transfer but dated to end before it is
  hidden from unit scopes like any other ended before the transfer. A relationship ending on
  the transfer day is listed on that day and hidden from the following local day (L2,
  approved 2026-11-06; `test/scoped-transfer-day.int-spec.ts`).
- The administration UI cannot yet create or show PROGRAM or ASSIGNED_PEOPLE grants (Batch
  2.9); editing a role's scopes in the current role editor shows only ORGANIZATION and SELF and
  would drop unit scopes when saved. Use the API until Batch 2.9.
- The supervisor directory scan uses the supervisor index per Person on a sequential scan of
  `persons` (5,000 rows: ~15 ms locally); revisit at larger scale.

## Tests

`src/access/scope-resolvers.spec.ts` (unit); integration: `scoped-access` (A9–A11, isolation,
matrix, grants, escalation, review regressions), `scope-parity`, `scoped-concurrency`,
`scoped-dates` (DST midnights), `scoped-migration`, `scoped-performance`; existing suites
updated where they pinned the inert DEPARTMENT/unit-scope behaviour or the organization-only
route guards. Results: `BATCH-2.8-LOCAL-VERIFICATION.md`.
