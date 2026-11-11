# Batch 3.3 — Independent Security Review (overlap detection and authorization)

Reviewer: an independent read-only review agent (no edits, no state-changing commands),
2026-11-11, on the branch at `dbd00b8`. Scope: the migration
`20261121120000_overlap_authorizations`, `overlap-detection.ts`, `overlap.service.ts`, the
routes, and the integration into `publication.service.ts` and `workforce-impact.service.ts`,
against the owner's Batch 3.3 security requirements. Fixes were made in `ef92d91` with
regression tests.

**Result: no Critical or High findings.** One Medium and five Low findings, all fixed. Five Info
notes; two are recorded as owner decisions.

## Findings and remediation

| ID  | Severity | Finding                                                                                                                                                                                                                                                                                                    | Remediation (ef92d91)                                                                                                                                                                                                                                                                                               | Regression evidence                                                                                                                                         |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | A publication locks the Persons of its pending duties first, then re-reads the plan. A duty created for another Person between the two reads was published without its Person being locked. A concurrent revocation could then miss it: the overlap was published unauthorized and absent from `affected`. | `lockPersons` returns the locked set. Persons that appear on re-reading are locked (ascending, still before any slot or duty lock) and the plan is re-read, up to three rounds. **Backstop:** a member whose Person is not locked refuses the publication with `409 CONFLICT`, writing nothing.                     | Race "review M1" in `schedules-overlaps-concurrency.int-spec.ts`: published unauthorized overlaps always equal the revocation's `affected` count            |
| L1  | Low      | `GET /schedules/overlaps` sorted rows in SQL order but paginated on a string key that put `~` in place of a hidden id. Pages could skip or repeat overlaps that started at the same instant.                                                                                                               | Items are sorted by a unique key: overlap start, overlap end, then both sides. A hidden side is keyed by an HMAC of its id, using a server-derived key (HKDF, label `iok-hrms overlap cursor v1`), which reveals nothing.                                                                                           | "pages through overlaps without skipping or repeating, also with BUSY sides": `limit=1` pages equal the full list, for an organization and a program caller |
| L2  | Low      | The authorization list and revoke ignored the programs recorded on the authorization. After a transfer, a reader of the new program saw an authorization recorded for the old one.                                                                                                                         | Below organization scope, both assignments must be visible **with the recorded programs** (`scheduleVisibleSql(…, 'x.program_a_id')`). List and revoke use the same predicate.                                                                                                                                      | O2 transfer test: a reader of School and the new program lists nothing and gets `404` on revoke; the organization still sees the authorization              |
| L3  | Low      | A PROGRAM-scope approver of both programs could revoke an ORGANIZATION-scope authorization (which can cover organization-managed slot duties) that they could not have created.                                                                                                                            | An `approver_scope = ORGANIZATION` authorization is revoked only at organization scope (`403`, audited `overlap:organization_authorization`). Recorded as **P33-13** (confirmation requested).                                                                                                                      | One-program approver test: `403` for the organization authorization, `200` for its own PROGRAM-scope one                                                    |
| L4  | Low      | A malformed authorization-list cursor reached a SQL cast and returned `500` (generic body; no detail leaked).                                                                                                                                                                                              | The cursor is validated as an ISO instant plus a UUID. Anything else is `400 VALIDATION_FAILED`.                                                                                                                                                                                                                    | "refuses a malformed authorization-list cursor as a client error"                                                                                           |
| L5  | Low      | Query amplification: one occurrence query per authorization in the list (up to 500); every overlap page recomputes the range.                                                                                                                                                                              | The ONE_TIME occurrences of a page load in one query. The overlap list stays bounded by the 93-day range, the Persons the caller can see and the gist window (S31: 140 ms p95 for an organization week, 25 ms for one Person over 93 days). **Residual:** the list recomputes per page (keyset push-down deferred). | Perf suite (`../perf/phase-3-3.3.md`)                                                                                                                       |

## Info notes

- **Probe drafts can widen what BUSY reveals.** A manager can draft a long duty for the Person
  and learn the other program's full interval, drafts included, in the working view. This is
  inherent to S29, which permits a time range, and the fact that the duty exists is all O3
  promises to protect. **Owner decision requested (P33-14):** accept, or limit `BUSY` to the
  published view.
- **Audit `reason`** was stored unredacted (an existing pattern). Overlap audit events now
  store `redactFreeText(reason)`, as the database columns do.
- **Revoke takes locks before the visibility check.** Any holder of `approve_overlap` can
  briefly lock another Person's row. No data leaks, and the earlier read of `person_id` is not
  a TOCTOU because the trigger makes `person_id` immutable. Accepted (Low).
- **A publisher without management learns that their own duty overlaps something**
  (`OVERLAP_UNAUTHORIZED`). This is needed to explain a blocked publication. Only the
  publisher's own duty is named. This is consistent with P33-3, with a note under P33-7.
- **Supervisors who can see both assignments** (ASSIGNED_PEOPLE `schedules.read`) can read
  authorization reasons and approver ids. This follows the API-CONTRACTS table
  ("`schedules.read` covering both"). Recorded for confirmation under P33-10.

## Verified as correct by the reviewer

- **Approval (create)**
  - Approval needs `approve_overlap` at organization scope or on both current programs.
  - The trigger requires recorded programs to equal the assignments' programs, and both
    assignments to be ACTIVE.
  - An invisible assignment gives the same `404` as an unknown one; `403`s come only after the
    visibility check.
  - Self-approval and self-revocation are refused in both the service and the trigger.
- **Organization-managed slots:** they are covered only by organization-scope authorizations,
  and a ONE_TIME naming one needs organization scope.
- **ONE_TIME binding**
  - Approved intervals are recorded under `FOR SHARE`, and coverage requires containment.
  - The occurrence guard, append-only rows and the deferred "one of each" check cannot be
    bypassed.
- **Duplicates and history**
  - Duplicates (partial unique index, gist exclusion) give `409`.
  - The table is immutable except for one ACTIVE→REVOKED transition; deletes and truncates are
    refused.
  - Audit events are recorded on create and revoke.
- **BUSY projection**
  - `BUSY` carries only the marker, and only for callers who manage the visible side.
  - `authorizationId` and `differentLocations` are null unless both sides are visible.
  - Filters and the cursor reveal nothing hidden.
- **Publication gate**
  - It names only the caller's in-set duties and checks the post-publication state.
  - Authorization changes never publish anything.
  - Successors stay drafts; that path holds the exclusive access lock.
- **Locks and injection**
  - Approve and revoke lock the Person first; approval also locks the assignments and the
    named duties.
  - Grants are re-read under the access lock.
  - All SQL is parameterized (`Prisma.raw` only takes constant aliases), and error messages
    are static.

**Not verified by the reviewer, verified here:**

- **Person becoming age-protected during an approval.** Age reclassification locks the Person
  row, which approval also locks, so the two serialize. The race "approval vs the approver
  losing the grant, or the Person becoming protected" passes.
- **Whether the preview's pending set is filtered by the caller.** It is, through the 3.2
  authorized set (unchanged).

**Remaining open:** how a timetable slot republication interacts with ONE_TIME intervals. Slot
duty times change only through a timetable save, which writes a new working interval. Under O1,
a ONE_TIME authorization then stops covering that duty until it is re-approved. This is the
intended behaviour, and no separate test covers it.

## Carried-forward residual risks

F3 and F8 (accepted, pre-production items open), P32-10/F1 (narrowed by P33-6), SM5 (future
design item). None is marked resolved by this batch.

## Acceptance-round re-review (owner acceptance review of PR #30, 2026-11-11)

**Scope.** An independent, read-only review of `47302ad`, covering:

- P33-15: approval metadata is withheld from readers who cannot approve both recorded programs;
- the ONE_TIME versus Salah timetable test.

**Verdict.** No Critical, High or Medium findings, and no regressions: approval of both programs,
refusal of self-approval, the BUSY projection and the L3 rule are all unchanged. Three Low
findings were fixed in `5543cc6`:

| ID  | Finding                                                                                                                                                                                                                                                                    | Remediation (`5543cc6`)                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L-a | **Fail-open default.** The schema gave `approvalDetails` a default of `FULL`. A future code path that built a record without the field would label it `FULL`.                                                                                                              | The field is now **required** in the schema. Only the parser for the idempotent replay of an approver's own create fills `FULL`, for bodies stored before P33-15.                                                               |
| L-b | **Test could pass for the wrong reason.** If the slot duty had been replaced rather than moved, the timetable test could still pass. One assertion would also pass when no published value existed. The extended step checked only the problem type, not the problem code. | The test now asserts that the same duty id is kept after each save. It checks the exact published start and end instants (13:20–13:40) and that the moved duty is `OVERLAP_UNAUTHORIZED` after both the move and the extension. |
| L-c | **Untested paths.** Nothing tested that revocation metadata is withheld from readers, or that a replayed create returns `FULL`.                                                                                                                                            | Tests now cover both. After a revoke, a reader and a one-program approver see `revokedById` and `revokeReason` as `null` with `WITHHELD`. A replayed create equals the first response and is `FULL`.                            |

**Info notes**

- **Idempotent replay.** A replay happens only after the approver and visibility checks, and the
  key is scoped to the actor, so a caller whose grants have changed gets `403` or `404`, never the
  stored body.
- **Subject Person sees own metadata.** A Person who also approves both programs sees `FULL` on
  their own authorization. They still cannot approve or revoke it. This matches P33-15.
- **Audit log.** It keeps the redacted reason and never the statement. It is readable only with
  `audit.read` at organization scope, which only OWNER holds by default.

**Mutation testing.** Each of the following mutants is killed:

- M22: approval metadata returned to every reader;
- M23, M24, M26, M27: the statement, approver id, revoker id or revoke reason not withheld;
- M10: one program suffices for approval;
- M25: ONE_TIME containment dropped on the slot side, which only the timetable test exercises.

**P33-14 (accepted with conditions).** The residual inference risk and the pre-production
monitoring and anti-probing items are recorded in `OPEN-DECISIONS.md` §12. Nothing is marked as
resolved.
