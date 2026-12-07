# Phase 4, Batch 4.6-min A — Attendance exception review and correction requests

**Status:** implemented on `feature/phase-4-batch-4.6min-a-exceptions` from `main` `8b9c4a5`, Draft PR, awaiting review and separate merge authorization. **Batch 4.6-min B is not authorized** until its own technical design is approved. 4.6B, 4.8, O3 and R2 are not authorized.

**Decisions:** OPEN-DECISIONS §0o (B1 direction, D1–D5, the split) and BATCH-4.6MIN-DESIGN-CHECKPOINT.md §3. **Contract:** the "Batch 4.6-min A" blocks of API-CONTRACTS §7 and §8. Verification: BATCH-4.6MIN-A-LOCAL-VERIFICATION.md. Review: BATCH-4.6MIN-A-SECURITY-REVIEW.md.

## 1. Scope

**In Batch A:**

1. **Exceptions:** `GET /attendance/exceptions`, `GET /attendance/exceptions/:id`, `POST /attendance/exceptions/:id/resolve` (RESOLVED or DISMISSED), `POST /attendance/exceptions/:id/reopen` and `POST /attendance/exceptions/bulk-dismiss`.
2. **Correction requests:** the `attendance_correction_requests` table and migration; `POST /me/attendance/correction-requests`, `POST /me/attendance/correction-requests/:id/withdraw`, `GET /attendance/correction-requests` and `POST /attendance/correction-requests/:id/reject`.
3. The approved D1 authorization, D2 visibility, D3 separation of duties, D5 limit, and the audit records.

**Not in Batch A:** event correction and void, the replacement-session mechanism and correction-request **acceptance** (Batch 4.6-min B, after design approval); approvals, recalculation preview/commit and allocation decisions (4.6B); `linkOccurrenceId` and `allocateToAssignmentId` on resolve (refused unless absent or `null`); any frontend; an employee's own list of requests (4.8). Nothing in Batch A changes evidence, sessions, allocations or the derivation.

## 2. Exceptions

### 2.1 One SQL definition

`apps/api/src/attendance-review/review-scope.ts` builds every predicate. The list, the detail read and each write evaluate the same SQL, so a list never shows what a write would refuse to find, or the reverse.

- **In effect** (`assignmentValidOnDateSql`, the 4.5B-2 rule): an ACTIVE assignment and engagement whose dates include the date. A CANCELLED one never counts.
- **Covered pair** (assignment, date): PROGRAM — `historicalProgramCoveredSql` (the single reliable, non-reconstructed program on the date is one of the caller's current programs; a transfer day or unknown legacy context fails closed); or ASSIGNED_PEOPLE — the caller's current anchor supervises the assignment or its holder in a relationship in force on the date. ORGANIZATION covers everything.
- **Affected dates** (`exceptionDatesSql`): the exception's date, every organization-local date its session spans (start date to the date of its end, or of its horizon while it has none; an end exactly at midnight does not touch the next date), and its event's date.
- **D1** (`exceptionCoveredSql`):
  - Person-level (`owner_program_id` NULL) and `UNAUTHORIZED_OVERLAP` (its partners are not stored): every assignment in effect on every affected date is covered, and every affected date has one. A date without an assignment needs ORGANIZATION.
  - Assignment-owned: the Person's assignments in effect on the exception's date whose reliable program on that date is the owner program. There must be at least one, and all must be covered.
  - The attendance mode, engagement type and evidence of an assignment are not consulted: a PRESENCE-only or volunteer assignment counts like any other.

### 2.2 Visibility (D2)

An item is visible to a reader when age protection allows it (`minorOkSql`, in SQL) and the Person is not MERGED, and:

- the reader's `attendance.read` is ORGANIZATION-scoped (`FULL`); or
- the type is not an OD-4 type (`HIDDEN_FROM_SCOPED`) and either
  - D1 holds with `attendance.read` (`SCOPED` for assignment-owned, `MINIMAL` for Person-level), or
  - the exception is Person-level, of a session-linked type (`MISSING_CLOCK_OUT`, `BREAK_END_MISSING`, `LONG_SESSION`, `REQUIRED_BREAK_NOT_TAKEN`), and its session holds a derived allocation piece the reader covers (`MINIMAL`). This is the 4.5B-2 day-view rule (`CLIPPED_SESSION_LINKED`, `covers`): never an UNSCHEDULED piece; supervision on the piece's date, or PROGRAM history when the piece's frozen program is the assignment's reliable program. Allocations exist only inside CLOSED sessions, so an open or unresolved session never qualifies, as in the day view.

Unit-scoped readers must pass `programId` to the list (checkpoint §3.4). Cursors are built only from returned rows; there are no totals. A hidden, protected, missing or uncovered id is the same `404` body.

### 2.3 Writes

`AccessMutations.run` (shared access lock; MFA and grants re-read), then:

1. `attendance.manage` reaches nothing (or, for reopen, `attendance.reopen` is not ORGANIZATION): `403`, audited.
2. The caller's linked Person is the exception's Person: `403 SELF_ENTRY`, audited (`where: self_review`). No override, including ORGANIZATION and the Owner (D3). The check reads only the exception's immutable `person_id`, so it precedes the Person lock.
3. Lock the Person row (`FOR NO KEY UPDATE`, the lock capture, manual entry and the derivation consumer take), then the exception row (`FOR UPDATE`).
4. Not visible: `404`. Visible but D1 fails with `attendance.manage`: `403 FORBIDDEN`, audited (`where: attendance_exception_all_assignments`) — AT77.
5. `version` differs: `409 CONFLICT`. Status does not allow it: `409 EXCEPTION_STATE`.
6. Update and audit in the same transaction: `attendance.exception.resolved` / `.dismissed` (`details: type, localDate, previousStatus, version`, plus `bulk: true`), or `attendance.exception.reopened`, whose details keep the cleared resolution (`previousResolvedById`, `previousResolutionReason`, `previousResolvedAt`), because the database check requires reopen to clear the columns.

**Bulk dismissal** runs in one transaction: it locks the Persons of every found item in ascending id order (`ORDER BY id FOR NO KEY UPDATE`), then decides each item by the single-item rules. Outcomes: DISMISSED, NOT_FOUND, FORBIDDEN, SELF_ENTRY, CONFLICT, EXCEPTION_STATE. FORBIDDEN and SELF_ENTRY items write an `access.denied` audit row in the transaction.

**Reopen** is ORGANIZATION `attendance.reopen` only (P4-D18). The derivation never re-raises a dismissed cause: the dedupe key stays unique across OPEN, RESOLVED and DISMISSED (AT78).

### 2.4 Database (defence in depth)

`attendance_exception_guard` is replaced with its previous body unchanged, plus one rule before the SUPERSEDED block: a change of status to RESOLVED or DISMISSED is refused when the `resolved_by_id` account is linked to the exception's Person. The reopening actor is not stored on the row, so self-reopen is refused by the API only.

## 3. Correction requests

- **Submit** (SELF `attendance.read`, linked non-MERGED Person, `Idempotency-Key` with scope `POST /me/attendance/correction-requests`): the Person row is locked; the date is today or earlier; an assignment must be in effect on it (`409 ASSIGNMENT_NOT_IN_EFFECT`); every id in `proposed` must be the requester's own on that date (otherwise the same `400 VALIDATION_FAILED` as an unknown id); instants must be in the past and on `localDate`; at most 10 SUBMITTED requests (`409 CORRECTION_REQUEST_LIMIT`, checked under the Person lock and again by the insert trigger).
- **Withdraw:** only the requesting account while linked to the same Person (otherwise `404`); version; SUBMITTED only.
- **List** (`attendance.manage`): ORGANIZATION sees all; unit-scoped managers see a request only when D1 holds for every assignment in effect on its date. Age protection in SQL. Keyset paging, no totals.
- **Reject** (`attendance.manage`): refused with `403 SELF_APPROVAL` (audited, `where: self_decision`) when the caller is the requesting account or is linked to the request's Person, whatever the scope (no override). Then the Person lock, D1 and age protection (`404`), version and state.
- **Requester view:** `decidedByUserId` is always `null` in SELF responses (P4-D19).
- **Accept** has no route (Batch B). `WRONG_ASSIGNMENT` and `OTHER` remain non-acceptable until the engine exists (D5).

**Migration `20261206120000_attendance_correction_requests`:** two enums; the table (content columns immutable; a CHECK per status; `ACCEPTED` requires `result_event_id`, a correction event of the same Person); indexes for the open count, the status queue and the Person; the guard trigger (insert only SUBMITTED by an account linked to the Person, at most 10 SUBMITTED; a decided or withdrawn request never changes; a decider is never the requester nor linked to the Person); no delete and no truncate. It is additive. Existing rows of other tables are untouched, and the replaced exception guard accepts every transition it accepted before except a self-review.

## 4. Interpretations and deviations

Items 1–4, 7 and 8 were **approved as Owner decisions** on 2026-12-06 (OPEN-DECISIONS §0p), without broadening permissions.

1. **SCOPED items carry no `details` and no subject ids.** Checkpoint §3.4 allows assignment-owned items "with details, times clipped". Clipping the stored `details` would duplicate the day-view clipping in a second place. Batch A shows less instead: clipped times remain available in the 4.5B-2 day view. This is narrower, never wider.
2. **A partial coverer of a Person-level exception that is not session-linked, or whose session has no covered piece, gets `404`** (not visible), and a visible one gets `403` on write. This follows §3.4 (visibility) and §3.7 (refusal order). §1's summary of the manual-entry precedent ("partial coverage gives 403") applies to manual entry, which has no visibility step.
3. **`SELF_ENTRY` precedes visibility.** An actor can learn that an id is an exception about themselves; it concerns their own data.
4. **`programId` is required for unit-scoped exception lists**, including supervisors (§3.4). It is not required for the correction-request list (§3.4 does not ask for it there).
5. **OD-4 types are effectively ORGANIZATION-only to resolve**, because unit-scoped readers can never see them.
6. **Resolve, dismiss and reopen** use the optimistic `version`, not an `Idempotency-Key`; a retry of a committed change answers `409`.
7. **MINIMAL items carry no `createdAt`/`updatedAt` (`null`).** API-CONTRACTS first said "timestamps"; OPEN-DECISIONS §0o D2 says "no times", and a session exception's creation instant is often a clock-out. The stricter reading is implemented. **Approved** (§0p item 1): no other field carries equivalent timing.
8. **Writers need read coverage too.** Visibility for a write is computed from `attendance.read`; an actor with ORGANIZATION `attendance.reopen` or `attendance.manage` but unit-scoped `attendance.read` gets `404` for what they cannot read (fails closed; review L1). Built-in roles hold `attendance.read` at the same scope.
9. **The organization is a singleton** (`organizations_singleton_key`). "Cross-organization" isolation is tested as ids of other Persons and programs, which answer exactly like ids that do not exist.

## 5. Residuals

- **Protected-Person reads of the correction-request list are not audited.** Exception list and detail reads now are (§7.2). The correction-request list was outside §0p item 4 ("exception queue reads"); the same pattern applies if the Owner wants it.
- **OD-7 stale-derivation filtering is not applied to the queue.** The day view hides derivation exceptions whose owner day is not derived; the queue lists them by status.
- **D3 link history rests on the audit trail** (§7.1): a link and unlink written together outside the API, leaving no record and the current state consistent, cannot be detected. A database-maintained link history (§7.1, proposal) would close this; it needs separate approval.
- **Database backstops are partial** (review L4): the exception guard does not stop an UPDATE that rewrites the resolution columns of an already RESOLVED row (pre-existing), and the request guard does not check who withdraws. The API never does either. The open-request limit trigger now locks the Person row before counting, so it holds outside the API too.
- **Bulk dismissal audits `access.denied` rows inside its transaction** (review L5): if the whole bulk transaction fails, they roll back with the changes, so nothing happened and nothing is recorded.
- **The correction-request list has no required range or program** (review L6); it is bounded by status, `limit` and keyset paging. Checkpoint §3.4 sets bounds only for the exception list.
- **No self-list of an employee's requests** (frontend and route are 4.8).
- **Read-path performance at scale is unmeasured.** Lists are bounded (31 days, 100 rows, a program for unit readers) and indexed by status and date; no performance gate covers these routes.
- **Independent review** (BATCH-4.6MIN-A-SECURITY-REVIEW.md): no critical or high findings. M1 (the `programId` filter could reveal a Person's other programs) and M2 (above) are fixed; L2 (an invalid cursor date gave `500`) is fixed; L4 partly; the rest are listed here.
- **The four mandatory performance gates remain open** under the approved development-only deferral (§0n); they are not waived. The only change on a measured path is one added condition in `attendance_exception_guard`; see the verification report for the paired comparison.

## 6. Files

- Contracts: `packages/contracts/src/attendance-exceptions.ts`, `attendance-corrections.ts`, `problem.ts` (4 codes), `audit.ts` (7 actions), `index.ts`, tests in `attendance-review.spec.ts`.
- API: `apps/api/src/attendance-review/` (scope SQL, services, controllers, module), `app.module.ts`, `common/errors/app-exception.ts`; type-only widening of the date parameter (`SqlDate = string | Prisma.Sql`) in `workforce/scope-coverage.ts`, `attendance/assignment-context.ts` and `attendance-read/attendance-read-access.ts` (string callers produce identical SQL).
- Database: `prisma/schema.prisma`, migration `20261206120000_attendance_correction_requests`.
- API (Owner review): `attendance-review/self-links.ts` (+ unit tests); `test/support/scoped-world.ts` `fixtureLink`.
- Tests: `test/attendance-review.int-spec.ts` (52 cases), the AT77 parity case at the end of `test/attendance-day-read.int-spec.ts` (real capture, scheduling and derivation), `test/route-protection.int-spec.ts` (9 routes).

## 7. Owner review changes (OPEN-DECISIONS §0p)

### 7.1 D3 with account link history (item 3)

**What the data can prove.** There is no link-history table: `users.person_id` holds the current link only, and `workforce_revisions` records `account_linked`/`account_unlinked` without the account id. The evidence is the audit trail:

- the only writers of `users.person_id` in `apps/api/src` are `AccountLinkService.link` and `.unlink` (checked by search; the bootstrap and invitation paths only read it, and the migration that added the column did no backfill);
- each writes `workforce.account.linked` / `.unlinked` with `details.userId` and `details.personId` **in the same transaction** (no redaction applies to those keys);
- `audit_events` rejects UPDATE, DELETE and TRUNCATE for every role (`20261103120000_audit_events`).

So a **recorded link is reliable positive evidence**. Its **absence is not proof**: nothing in the database ties a change of `users.person_id` to an audit row, so a change made outside the API (direct SQL, a restore, a future code path) leaves no record.

**Implemented (no schema change, permissions only narrowed).** `self-links.ts` reads the account's current link and its recorded link and unlink events, under the shared access lock (link changes take it exclusively, so they serialize with every review write):

- an account is "self" for every Person it is, or was, linked to by a record: resolve, dismiss, reopen, bulk dismiss → `403 SELF_ENTRY`; reject → `403 SELF_APPROVAL`;
- the history is trusted only if it **accounts for the current state** (links minus unlinks per Person is 0 or 1, the open link is the current one, no unlink without a link, no malformed record). Otherwise it is **unverifiable** and the account is refused for **every** Person (fails closed), with the detail "Your account link history cannot be verified…". Nothing is inferred from names, emails or other data;
- the `access.denied` audit row carries `basis`: `current`, `history`, `unverified` (or `requester` for a request's own author). No other Person id is recorded.
- the Person of each record is read from `subject_id` (validated, never redacted), not the JSON details. A Person with a link or unlink record whose `details.userId` is not a readable UUID (independent review F1: before the fix, free-text redaction masked UUIDs whose last two groups were all digits, about 1 in 2,300) is refused to **everyone** (`unverified`), because that record could be the caller's. Redaction now keeps a value that is exactly a UUID;
- only the **current** link precedes the visibility check (the approved order). A `history` or `unverified` refusal is given only for an item the caller can see; otherwise the generic `404` (review F4);
- **No remedy for an unverified history exists** (review F5): a later unlink does not make it verified. An affected account is replaced by a new account, or the Owner approves a remediation procedure (for example an audited Owner-only attestation). Proposed, not implemented.

Detected: a link without a record, an unlink without a record, a re-point. **Not detected:** a link and an unlink both made outside the API (net state unchanged, no record). That needs database access that could also bypass the exception guard itself.

**Proposal for separate approval (not implemented).** An append-only `user_person_links` table (`user_id`, `person_id`, `linked_at`, `unlinked_at`), written by an `AFTER INSERT OR UPDATE OF person_id` trigger on `users`, so every path is recorded whatever writes the column; the D3 check would read it instead of the audit trail. Backfill only what is proven: current links (with `linked_at` unknown/null and a `source` of `CURRENT`) and the recorded audit events (`source` `AUDIT`); nothing inferred. One additive migration, no change to existing rows or contracts. Batch A works without it; it would close the residual above and remove the dependency on audit retention (no retention purge exists or is approved).

**Tests** (`attendance-review.int-spec.ts`, "separation of duties with link history"; real link and unlink API): unlinked → resolve, dismiss, reopen and bulk refused (`history`); relinked to another Person → both refused, an unrelated Person allowed, and relinking to the first again stays consistent; a correction request of a formerly linked Person cannot be rejected; a link or an unlink outside the API → every review refused (`unverified`), including bulk and reject; an unlink racing a resolve (3 runs) → the resolve is refused whichever commits first and nothing changes. Unit tests cover the assessment. Test fixtures that link accounts directly now record the same audit event the API writes (`fixtureLink`), so fixture state matches API state.

### 7.2 Protected-Person read audit (item 4)

Uses the existing audit model and the day view's OD-10 pattern; no migration, no API contract change. One audit action is added to the registry: `attendance.exception.protected_viewed`.

- A list or detail read whose response contains an exception of a Person age-protected today is audited **before the response is released**: under the shared access lock, the returned items are revalidated with current grants and the same visibility and age-protection SQL, then one event is written **per protected Person**: actor, subject Person, `{ view: "attendance_exceptions", operation: "list" | "detail", items: n }`. No exception ids, dates, types, programs or times.
- Revalidation never widens (review F3): a `FULL` response also needs ORGANIZATION `attendance.read` at revalidation. Revalidation fails → detail: the generic `404` (identical to a missing id); list: `503 SERVICE_UNAVAILABLE`. A failed audit write → `503`. No exception data is released in either case. Reads without protected Persons, and refusals, write nothing extra.
- Cost: one `EXISTS` per returned row in the read, and one short shared-lock transaction only when a protected Person is returned. These routes are not on a measured path.

**Tests:** detail and list rows with exact minimal details; adult reads, `404`s and hidden rows write nothing; a failed audit write is `503` without data (detail and list); a grant revoked while the audit transaction waits for the lock → `404` (detail) / `503` (list), no data, no audit row.

### 7.3 Performance (item 5)

Derivation, capture, presence and day-view code is unchanged. One shared function on those paths changed after the independent review: `redactFreeText` returns early for a whole UUID (F1). The paired comparison against `main` was therefore repeated (BATCH-4.6MIN-A-LOCAL-VERIFICATION §5): **inconclusive**, with no consistent regression shown, and equivalence is not claimed. It is accepted only for continued private development under §0n. It is not performance acceptance. The four gates and P4-R4 remain; no pilot or production use.

### 7.4 Open finding: exception ids encode their creation time (item 1)

_Superseded by §8.1: the Owner approved UUIDv4 for new exceptions (§0q item 1)._

System-raised exceptions get `uuid7(now)` ids (`attendance/attendance-exceptions.ts`, following DATA-MODEL "uuid primary keys generated as uuid7"). A UUIDv7 carries its creation instant to the millisecond, so a `MINIMAL` item's `id`, and a list cursor built from it, expose the same timing that `createdAt` being `null` hides. For `MISSING_CLOCK_OUT` (raised at the horizon) or capture-raised exceptions this can reveal attendance timing. Exception ids created by tests are random (v4), which is why tests did not show it. The 4.5B-2 day view does not return exception ids.

This conflicts with §0p item 1 ("no equivalent timing through alternate fields") and **is not fixed** in this PR, because each fix needs a decision:

1. **Recommended:** random (UUIDv4) ids for new `attendance_exceptions` rows: one line in the exception-raising code. It deviates from the DATA-MODEL uuid7 convention for this table and runs on the capture and derivation paths, so it needs a paired performance comparison against `main`. Existing development rows keep v7 ids; no production data exists.
2. An opaque per-response handle for `MINIMAL` items (a keyed transformation of the id, reversed on input): a new contract and a server secret; larger.
3. Accept the millisecond creation time through the id for `MINIMAL` items: contradicts §0p item 1.

### 7.5 Independent review of the §0p changes

Findings and dispositions: BATCH-4.6MIN-A-SECURITY-REVIEW.md §5. In short: F1 (Medium, redaction could mask ids used as evidence) fixed; F3 and F4 (Low) fixed; F5 documented (remedy needs Owner approval); F2 (manual attendance entry checks only the current link, pre-existing, outside Batch A) **reported for an Owner decision**; F6–F9 informational.

## 8. Final Owner security decisions (OPEN-DECISIONS §0q)

### 8.1 Exception identifiers (item 1)

**Implemented.** `raiseException` (`apps/api/src/attendance/attendance-exceptions.ts`) gives every new exception a random UUIDv4 (`node:crypto` `randomUUID`) instead of `uuid7(now)`.

**Compatibility review:**

- **Generation paths:** that function is the only application `INSERT INTO attendance_exceptions`. Capture, missing clock-out detection, manual entry, presence, derivation and reconciliation all call it (search of `apps/api/src`). No SQL function or trigger inserts exceptions. Every test fixture already uses `randomUUID()` (v4).
- **Constraints:** `id` is a plain `uuid` primary key with no default and no version check. No foreign key references `attendance_exceptions.id`. The guard trigger forbids changing an id but does not constrain its form. The unique `dedupe_key`, the subject check and the indexes do not involve the id.
- **Ordering and contracts:** the review list orders by `(local_date, id)` and its cursor is `<local_date>.<id>`. The order within a date only needs to be total and stable, which a random id provides. Paging stays exact because the cursor compares the same pair. No code orders or compares exception ids by time. `attendance-read` orders by `created_at, id`. The contract types the id as `z.uuid()`, which accepts any version. The 4.5B-2 day view returns no exception ids.
- **Externally exposed identifiers:** exception `id` (list and detail, every visibility) and the list `nextCursor`. MINIMAL and SCOPED items expose no other exception-derived id. Audit `subject.id` of review actions is not exposed to MINIMAL readers.

**Historical UUIDv7 rows: not fixed. A decision is needed (§0q item 1 boundary).** The exact guard-migration design, prototype results and review are in PR56-EXCEPTION-ID-GUARD-DESIGN.md (OPEN-DECISIONS §0s). Rows created before this change keep their v7 ids. A MINIMAL reader of such a row, and the cursor that follows it, still carries its creation millisecond. Each remedy needs a migration or a contract change:

| Option                                                                                                    | What it does                                                                                                                                                                                                                                                                           | Cost and risk                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **(a) Recommended: a guard migration.** No production deployment exists, so no production row is affected | A migration that **fails** when any `attendance_exceptions.id` has version 7 (`substr(id::text, 15, 1) = '7'`) and otherwise changes nothing. Development databases holding v7 rows are recreated (synthetic data only). After it, every environment provably has no v7 exception ids. | Rewrites nothing; fully reversible (it creates nothing). Blocks deployment onto a database that holds v7 exception rows, which is intended.                  |
| (b) A rewriting migration                                                                                 | In one transaction: assign a fresh v4 id to every v7 row, with the guard's id rule suspended for that statement only, and record each old→new pair in an ORGANIZATION-only audit event so earlier `attendance_exception` audit subjects stay traceable.                                | Rewrites ids (needs the separately approved migration the Owner reserved). Old ids remain in audit rows (not exposed to MINIMAL readers). More moving parts. |
| (c) Hide v7 rows from MINIMAL readers                                                                     | No migration; those Person-level rows disappear for unit-scoped readers.                                                                                                                                                                                                               | **Not recommended:** exceptions would silently drop out of a reviewer's queue ("flagged, not silently discarded"). It is also an authorization change.       |
| (d) Opaque per-response handles                                                                           | A keyed id translation.                                                                                                                                                                                                                                                                | Excluded by §0q item 1 (no new server secret or translation architecture).                                                                                   |

**Tests:**

- `attendance-review.int-spec.ts` "PR #56 item 1" raises three exceptions through `raiseException` with a fixed creation instant. It reads them as a MINIMAL reader (detail, and the list paged one item at a time so that every id also appears in a cursor). It asserts that every exposed id and every cursor id is a well-formed v4 and that the 48-bit prefix a v7 would carry is not within a day of the creation instant.
- Mutation check: with `uuid7(now)` restored the test fails.

### 8.2 Separation of duties for manual attendance entry (item 2)

**Implemented.** `ManualAttendanceService` (`POST /attendance/events`) applies the same D3 link-history rule as review, reusing `self-links.ts` without changes:

- the current-link check stays first, unchanged (`403 SELF_ENTRY`, before anything);
- after the Person is shown reachable (Person row, `attendance.manage` coverage, age protection and authority over the event's date), and under the shared access lock that link changes take exclusively, the account's recorded history and the Person's unattributable records are read:
  - `history` (any Person the account was ever linked to) → `403 SELF_ENTRY` with the usual text;
  - `unverified` → `403 SELF_ENTRY` with the "link history cannot be verified" text;
  - both are audited `access.denied` with `{ required: ["attendance.manage"], where: "self_entry", basis }`, with the subject being the Person;
- a refusal is never given for a Person the caller cannot reach: that stays the generic `404`. Nothing is recorded and no idempotency entry is kept, because the transaction rolls back.

**Other attendance mutation routes:**

| Route                                                                                                | Same bypass?                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /attendance/exceptions/:id/resolve`, `/reopen`, `/bulk-dismiss`                                | No: history rule since §0p.                                                                                                                                                                         |
| `POST /attendance/correction-requests/:id/reject`                                                    | No: history rule since §0p (`SELF_APPROVAL`).                                                                                                                                                       |
| `POST /attendance/events` (manual)                                                                   | Fixed here.                                                                                                                                                                                         |
| `POST /kiosk/actions`, presence confirmation, `POST /me/attendance/correction-requests`, `/withdraw` | Not applicable: these act on the caller's **own** current Person by design (SELF). No other Person can be named.                                                                                    |
| Policies and bindings (`/attendance/policies*`, `/attendance/policy-bindings*`)                      | Not applicable: not Person records. ORGANIZATION `attendance.policies.manage` only.                                                                                                                 |
| Kiosk identity administration (`/attendance/identities/:personId/*`)                                 | No self-action restriction exists on these routes (an administrator may issue a number or PIN for any reachable Person). Reported for information. No change: "do not alter unrelated permissions". |

**Tests:**

- `attendance-administration.int-spec.ts`, "manual entry and account link history", uses the real link and unlink API and a working manual-entry path:
  - currently linked;
  - formerly linked (refused; the same account records for an unrelated Person, `201`);
  - relinked to another Person (both refused, an unrelated Person `201`; relinked again, still refused);
  - unverifiable (a link and, separately, an unlink outside the API → refused for an unrelated Person);
  - an unattributable record (refused for that Person only, another Person `201`);
  - no disclosure (an unreachable Person stays identical to a random id);
  - entry racing an unlink (×3) and entry racing a relink elsewhere (×3): never recorded.
- Mutation check: with only the current link refused, 6 of the 8 fail. The other two are the current-link and non-disclosure cases, which are not expected to depend on it.

### 8.3 Correction-request protected-read audit (item 5)

**Reuse review:** the existing audit table, `AuditService.record`, the shared access-lock transaction and the exception queue's protected-read pattern (§7.2) all apply unchanged. No schema change, no migration and no API response change. One audit action is added to the registry, as for §7.2: `attendance.correction_request.protected_viewed`. The only reviewer read route is `GET /attendance/correction-requests` (there is no detail route). The requester's own routes are not protected reads by a reviewer.

**Implemented:**

- A list page that returns requests of a Person age-protected today is audited **before the response is released**.
- Under the shared access lock, the returned requests are revalidated with current grants and the list's own SQL (D1 coverage on the request's date, age protection).
- One event is then written per protected Person: actor, subject Person, `{ view: "attendance_correction_requests", operation: "list", items: n }`. No request ids, dates, kinds, reasons or times.
- A failed revalidation or audit write is a generic `503 SERVICE_UNAVAILABLE` without data. The response body and its keys are unchanged otherwise.

**Tests:**

- exact minimal metadata (no ids, date, kind or reason in the row);
- adult rows, hidden rows and a refused reader write nothing;
- a failed audit write → `503` without data, then a normal success;
- a grant revoked while the audit transaction waits for the lock → `503`, no row.

**Mutation checks:**

- with the audit skipped, 3 of 3 fail;
- with the revalidation result ignored, the revocation test fails.

### 8.4 Design documents (items 3 and 4)

- Database-maintained link history: **PR56-LINK-HISTORY-DESIGN.md** (design only, no migration).
- Unverifiable accounts: **PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md** (procedure only, existing audited functions; no code).

### 8.5 Performance and review

The paired comparison and the independent review of these changes: BATCH-4.6MIN-A-LOCAL-VERIFICATION §6 and BATCH-4.6MIN-A-SECURITY-REVIEW §6.

### 8.6 Open items after §0q

1. **Historical UUIDv7 exception rows** (§8.1): decision needed. Recommended: option (a), the guard migration. **Approved (§0s, option (i)) and implemented: §10.**
2. **Kiosk identity administration** (review F2): **resolved, §9.1.** Before: number and PIN issuance had no self or history rule. A formerly linked manager could issue a PIN for their former Person. Recommended: apply `selfBasis` to issuance, unlock and restore. Needs an Owner decision, because it changes a permission outside the authorized routes.
3. **Reject response of a protected Person** (review F5): **resolved, §9.2.** Before: it was audited only as `attendance.correction_request.rejected`, with the request as subject. Options: an additional `protected_viewed` row, or the Person in the reject audit. Needs a decision, because it changes the audit contract of a mutation.
4. **Link-history table** (PR56-LINK-HISTORY-DESIGN.md) and **remediation procedure** (PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md): awaiting approval.

## 9. Final security closure (OPEN-DECISIONS §0r)

### 9.1 Kiosk PIN and attendance-number administration (review F2)

**Contract basis.** PERMISSIONS-AND-SCOPES already says "PIN issuance to oneself: Refused; self-service PIN uses the SELF route with password plus TOTP step-up (review F15)". OPEN-DECISIONS 4.2-Q3 lets employees set or reset their own PIN through the step-up flow, but not restore a suspended credential. The change enforces these and extends them to former and unverifiable links. No approved contract or recovery semantics conflict, so no Owner stop was needed.

**Rule** (`src/kiosk/attendance-identities.service.ts`, `authorize`). It applies to the administrator routes `number`, `pin`, `unlock`, `suspend` and `restore`:

1. Current link (`auth.user.personId`) to the Person: `403 SELF_ENTRY`, checked first. A self request reveals nothing.
2. The existing coverage check (`attendance.manage_pins`, ORG or every current assignment for writes), unchanged. A caller without coverage gets the existing `404`/`403`, so the history check cannot be used to probe Persons out of scope.
3. The D3 assessment (`selfBasis(selfLinks, unattributedPersons)`), in the same transaction under the shared access lock taken by link changes. `current`, `history` or `unverified`: `403 SELF_ENTRY`. The detail for `unverified` is a PIN-specific "cannot be verified" text (review R1).

Every refusal is audited after rollback as `access.denied` with `{required: ["attendance.manage_pins"], where: "self_pin_administration", basis}` and the Person as subject. There is no override, including for ORG scope or the Owner. For `pin`, the check runs before the idempotency record, so a refused issuance stores nothing. `GET` and the SELF route `/me/attendance/pin` are unchanged.

**Recovery preserved (tested):**

- another administrator issues, unlocks, suspends or restores;
- the Person sets their own PIN with step-up (`SELF_SET`);
- a formerly linked administrator still administers unrelated Persons.

**Limitations:**

- a sole administrator cannot assign their own attendance number or restore their own credential. A second administrator with `attendance.manage_pins` is required (PERMISSIONS-AND-SCOPES refuses self-issuance; 4.2-Q3 refuses self-restore).
- An account whose history is unverified is refused PIN administration for **every** Person (fail closed). Remediation follows PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md.
- A Person with an unattributable link record cannot have PIN administration by anyone until remediated (§5 of that procedure).

**Tests** (`test/kiosk-authentication.int-spec.ts`, "self-administration and account link history"). 8 new tests:

- currently linked (all five routes refused, identity unchanged, recovery by another admin and self-set);
- formerly linked;
- relinked;
- unverifiable (raw link, silent unlink);
- unattributable record;
- non-disclosure (out of scope, partial coverage);
- issuance racing an unlink (three rounds; the PIN is never set).
- issuance waiting on the access lock while a recorded link commits (refused; added after review R3);
- a refused issuance leaves no idempotency record (review R4).

Existing fixtures now link through `fixtureLink`, which records the audit row the API writes. Raw-SQL links would correctly make those accounts unverified. Mutation checks: with the history reduced to the current link, 5 of the original 7 tests fail; with the shared access lock skipped, the lock test fails.

### 9.2 Protected correction-request rejection (review F5)

In `CorrectionRequestsService.reject`, after the existing `attendance.correction_request.rejected` row (unchanged), the service evaluates `protectedPersonSql` for the request's Person in the same transaction. That runs after the revalidation (`decidable()` under the shared access lock and the row lock). When the Person is protected, it writes one `attendance.correction_request.protected_viewed` row:

- actor;
- subject `{type: "person", id}`;
- details `{view: "attendance_correction_requests", operation: "reject", items: 1}`: no names, dates, reasons or proposals.

If the write fails, the whole rejection rolls back and the response is a generic `503 SERVICE_UNAVAILABLE` with no data. The response shape is unchanged, and no migration was made.

**Tests** (`test/attendance-review.int-spec.ts`, "rejection response (PR #56 F5)"). 4 new tests:

- protected: both rows, minimal details, no leaks;
- adult, missing coverage, stale version and wrong state: no protected row;
- audit-failure trigger: `503`, the request stays SUBMITTED v1 with no `rejected` row, and a retry succeeds;
- grant revoked while waiting on the access lock: refused, and nothing is written.

Mutation checks: with the audit skipped, 3 tests fail; with the failure swallowed, the rollback test fails.

**Remaining gap (not in the §0r scope, recommendation only).** The exception `resolve`, `reopen` and bulk write responses can contain an item of a protected Person. Those reads are audited by the mutation's own event, not by a `protected_viewed` row. Extending the same pattern there needs an Owner decision.

### 9.3 Performance

F2 and F5 change only the identity administration and reject routes, and no gate measures either. Kiosk identify, capture, presence, jobs and derivation are unchanged, so no new paired run was required. The manual-entry overhead of the history check (§0q) is in LOCAL-VERIFICATION §6.1: about +1.5 ms p50 and +5–8 ms p95 in development, not gated. The gates and the development-only deferral are unchanged. No reference-hardware acceptance is claimed.

## 10. Historical exception identifiers: guard migration (OPEN-DECISIONS §0s)

**Owner decision (2026-12-07):** option (i). Implement the reviewed guard migration in PR #56 before merge, limited to the documented design.

**Migration** `20261207120000_attendance_exception_id_check`. It is PR56-EXCEPTION-ID-GUARD-DESIGN.md §5 verbatim (checked mechanically), with comments.

- **One transaction:** `SET LOCAL lock_timeout = '5s'` and `LOCK TABLE attendance_exceptions IN ACCESS EXCLUSIVE MODE`.
- **Pre-check:** a count-only `23514` refusal when any id is not an RFC 4122 v4 id.
- **Constraint:** `ADD CONSTRAINT attendance_exceptions_id_check CHECK (version nibble = 4 AND variant in 8/9/a/b)`.
- **Scope:** no other table, column, trigger, function, index or row changes. No id, audit subject, JSON reference or historical record is rewritten. The Prisma schema is unchanged (CHECK constraints are not modelled; drift stays clean).

**Supporting changes:**

- `apps/api/prisma/checks/attendance-exception-id-guard.sql`: a read-only PostgreSQL check (`constraint_ok`, `non_v4_rows`), used by the runbook and the tests.
- DEPLOYMENT.md §4, D-15 and §9 cover:
  - the pre-deployment checks of application compatibility and database state;
  - the failure and recovery procedure (`23514`, `55P03`, `P3009`, `resolve --rolled-back`);
  - the prohibition of `resolve --applied`;
  - the rule that `api` never rolls back to a build before PR #56.

**Compatibility finding:** Prisma does not stop an older build. `main`'s `migrate status` against a migrated database reports "up to date", and its `deploy` reports "No pending migrations". An older build would start, and every exception insert would fail closed with a generic `500`, writing nothing. The safeguards are the constraint plus the operator checks. **PR #50 and any branch based on `main` before PR #56 must be updated with PR #56 before they run against a migrated database.**

**Tests** (design §13):

- `test/attendance-exception-id-migration.int-spec.ts` (7);
- `src/attendance/attendance-exception-ids.spec.ts` (1 unit);
- `test/attendance-administration.int-spec.ts` generic-500 test (1);
- the existing MINIMAL id and cursor, review, isolation, D3 and protected-Person suites, kept.

Mutation checks are in design §13. Verification: LOCAL-VERIFICATION §8. Review: SECURITY-REVIEW §8.
