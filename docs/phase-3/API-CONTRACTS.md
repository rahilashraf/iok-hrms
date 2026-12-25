# Phase 3 API Contract Proposals

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.** These are approved **contract proposals** (Revision 3); no endpoint exists. §9 lists the Revision 2 additions and §10 the Revision 3 changes; the later section governs. The `/api/v1` conventions apply **[Existing]**
(`docs/API-CONVENTIONS.md`):

- zod contracts in `@iok/contracts`;
- problem-details errors;
- `version` for optimistic concurrency;
- `Idempotency-Key` on creates;
- CSRF on mutations;
- `@RequirePermissions` / `@RequireAnyPermission` pinned by the route-protection test.

**Times.** Inputs use **local date + wall time** (`"2026-11-02"`, `"08:30"`). Responses
include both local fields and instants (ISO 8601 with offset). Clients never supply instants
for templates.

**Errors** (existing codes plus):

| Code                               | When                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `409 SCHEDULE_IMPACT`              | A workforce change would strand duties (counts and earliest date; resolution options)             |
| `422 PUBLICATION_BLOCKED`          | Blocking problems, listed per item                                                                |
| `422 NOT_ELIGIBLE`                 | A substitute or one-off holder fails a blocking rule                                              |
| `422 OVERLAP_UNAUTHORIZED`         | Raised only by publication                                                                        |
| `409 WARNINGS_UNACKNOWLEDGED`      | Warnings present; resend with `acknowledgeWarnings: [codes]`                                      |
| `409 OCCURRENCE_STARTED`           | An ordinary edit of a started duty                                                                |
| `409 OCCURRENCE_ALREADY_SCHEDULED` | An `ADDED_DATE` for a date that already has a non-cancelled duty of the template (Batch 3.1A, D3) |

## 1. Templates

| Method and path                                          | Requirement                                                         | Body / notes                                                                                                                                        | Response                                      | Audit                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- |
| `GET /schedules/templates?programId&assignmentId&status` | `schedules.read` covering                                           | Filtered by the assignment predicate                                                                                                                | List                                          | —                                        |
| `GET /schedules/templates/:id`                           | Same                                                                | Includes the revision list                                                                                                                          | Template                                      | —                                        |
| `POST /schedules/templates`                              | `schedules.manage` covering the assignment's program; not one's own | `{assignmentId, label?, workLocationId?, weekdays, intervalWeeks, anchorDate?, startDate, endDate?, localStartTime, localEndTime, endDayOffset}`    | `201` template (`DRAFT`) + preview of 8 weeks | `schedule.template.created`              |
| `PATCH /schedules/templates/:id`                         | Same                                                                | `{version, …fields, effectiveFrom?, reason}`. On `ACTIVE`: affects future, unstarted, not-detached occurrences (draft revisions); returns conflicts | Template + `{changed, cancelled, conflicts}`  | `schedule.template.changed`              |
| `POST /schedules/templates/:id/activate`                 | Same                                                                | `{version}`; materializes up to the horizon (drafts)                                                                                                | Template + count                              | `.activated`, `occurrences.materialized` |
| `POST /schedules/templates/:id/extend`                   | Same                                                                | `{through}` (≤ today + 26 weeks); idempotent per date                                                                                               | Count                                         | `occurrences.materialized`               |
| `POST /schedules/templates/:id/end`                      | Same                                                                | `{version, endDate, reason}`; cancels later occurrences (draft revisions)                                                                           | Template + count                              | `.ended`                                 |
| `POST /schedules/templates/:id/cancel`                   | Same                                                                | Only if never published                                                                                                                             | Template                                      | `.cancelled`                             |

## 2. Occurrences

| Method and path                                                                     | Requirement                                                          | Body / notes                                                                                                                                                                                                                               | Response                     | Audit                                      |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------ |
| `GET /schedules/occurrences?from&to&programId&personId&assignmentId&status&pending` | `schedules.read` covering                                            | Range ≤ 93 days. Managers get working copies + `pending`; others get published revisions only. Paginated (cursor)                                                                                                                          | Page of occurrence summaries | —                                          |
| `GET /schedules/occurrences/:id`                                                    | Same                                                                 | Published or working (managers), coverage timeline, overlap info, revision list                                                                                                                                                            | Occurrence                   | —                                          |
| `GET /schedules/occurrences/:id/revisions`                                          | Same                                                                 | All revisions in scope                                                                                                                                                                                                                     | List                         | —                                          |
| `POST /schedules/occurrences`                                                       | `schedules.manage` covering; not one's own                           | **One-off:** `{assignmentId, localDate, localStartTime, localEndTime, endDayOffset, label?, workLocationId?, reason, coverageRequirementId?, acknowledgeWarnings?}`. Eligibility rules (ARCHITECTURE §6.4) when it is unscheduled coverage | `201` draft occurrence       | `occurrence.created` (`ONE_OFF`)           |
| `POST /schedules/occurrences/bulk`                                                  | Same                                                                 | `{assignmentId, items: [{localDate, localStartTime, localEndTime, label}] ≤ 200}` (Salah lists, Scenario D) [Decision S23]                                                                                                                 | Counts                       | One event per created occurrence           |
| `PATCH /schedules/occurrences/:id`                                                  | Same                                                                 | `{version, localStartTime?, localEndTime?, endDayOffset?, workLocationId?, label?, reason}`; detaches; `409 OCCURRENCE_STARTED` if started (except Org with `exception: true`) [Decision S24]                                              | Occurrence (draft revision)  | `occurrence.changed`, `exception.recorded` |
| `POST /schedules/occurrences/:id/cancel`                                            | Same                                                                 | `{version, reasonCategory, note?}`                                                                                                                                                                                                         | Occurrence                   | `occurrence.cancelled`                     |
| `POST /schedules/occurrences/:id/discard-change`                                    | Same                                                                 | `{version}`: restores the working copy from the published revision                                                                                                                                                                         | Occurrence                   | `.change_discarded`                        |
| `POST /schedules/assignments/:assignmentId/move-future-duties`                      | `schedules.manage` covering both; `assignments.manage` covering both | `{toAssignmentId, fromDate, reason}`: position change helper [Decision S16]                                                                                                                                                                | Counts                       | `schedule.impact.resolved`                 |

## 3. Publication

| Method and path                                         | Requirement                              | Body / notes                                                                               | Response                                        | Audit                                          |
| ------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------- | ---------------------------------------------- |
| `GET /schedules/publications/preview?programId&from&to` | `schedules.publish` covering the program | Pending items grouped as added, changed and cancelled, plus blocking problems and warnings | Preview                                         | —                                              |
| `POST /schedules/publications`                          | Same; `Idempotency-Key` required         | `{programId, from, to, occurrenceIds?, acknowledgeWarnings?}`; all or nothing              | `201` publication; or `422 PUBLICATION_BLOCKED` | `schedule.published` or `.publication.blocked` |
| `GET /schedules/publications?programId`                 | `schedules.read` covering the program    | History                                                                                    | List                                            | —                                              |

## 4. Coverage

| Method and path                                         | Requirement                                     | Body / notes                                                                                        | Response                 | Audit                |
| ------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------ | -------------------- |
| `GET /schedules/coverage?programId&from&to&status`      | `schedules.read` covering                       | The board: requirements with covered and uncovered intervals                                        | List                     | —                    |
| `POST /schedules/occurrences/:id/coverage-requirements` | `schedules.manage` covering; not one's own      | `{localStartTime?, localEndTime?, reasonCategory, note?}` (defaults to the whole duty)              | `201` requirement        | `coverage.requested` |
| `POST /schedules/coverage-requirements/:id/cancel`      | Same                                            | `{version, reason}`                                                                                 | Requirement              | `coverage.cancelled` |
| `GET /schedules/coverage-requirements/:id/candidates`   | Same + `workforce.read` covering the candidates | Eligible assignments in the program, with eligibility result, warnings, conflicts and overlap needs | List                     | —                    |
| `POST /schedules/coverage-requirements/:id/assignments` | Same; substitute not oneself                    | `{substituteAssignmentId, localStartTime, localEndTime, payArrangement, acknowledgeWarnings?}`      | `201` coverage (`DRAFT`) | `coverage.assigned`  |
| `POST /schedules/coverage-assignments/:id/release`      | Same                                            | `{version, reasonCategory, note?}` (CONFIRMED → RELEASED)                                           | Coverage                 | `coverage.released`  |
| `POST /schedules/coverage-assignments/:id/cancel`       | Same                                            | DRAFT only                                                                                          | Coverage                 | `coverage.cancelled` |

Coverage assignments are confirmed by publication (§3), with `subject_type = COVERAGE`.

## 5. Overlaps

| Method and path                                                          | Requirement                                                                                                | Body / notes                                                                                                           | Response                       | Audit                |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------ | -------------------- |
| `GET /schedules/overlaps?from&to&programId&personId&status=UNAUTHORIZED` | `schedules.read` covering **both** assignments, else a minimal "busy (other program)" entry [Decision S29] | Detected overlaps                                                                                                      | List                           | —                    |
| `GET /schedules/overlap-authorizations?personId&status`                  | `schedules.read` covering both                                                                             |                                                                                                                        | List                           | —                    |
| `POST /schedules/overlap-authorizations`                                 | `schedules.approve_overlap` covering both programs; not the Person; not a holder                           | `{personId, assignmentAId, assignmentBId, kind, validFrom?, validTo?, occurrenceIds?, compatibilityStatement, reason}` | `201`                          | `overlap.authorized` |
| `POST /schedules/overlap-authorizations/:id/revoke`                      | Same                                                                                                       | `{version, reason}`; lists affected future published overlaps                                                          | Authorization + affected count | `overlap.revoked`    |

## 6. Self service and notifications

| Method and path                                                      | Requirement                          | Notes                                                                                                        |
| -------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `GET /me/schedule?from&to`                                           | SELF `schedules.read`, linked Person | Published duties and coverage duties; covered parts marked with the substitute's display name [Decision S20] |
| `GET /me/notifications?unread`                                       | Signed in, linked Person             | Own notifications only                                                                                       |
| `POST /me/notifications/:id/read`, `POST /me/notifications/read-all` | Same                                 |                                                                                                              |

## 7. Phase 4 contract (read)

| Method and path                                     | Requirement                          | Notes                                                                                                   |
| --------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `GET /schedules/expected-segments?personId&from&to` | `schedules.read` covering the Person | Returns `ExpectedWorkSegment[]` (ARCHITECTURE §14). Range ≤ 31 days. Phase 4 calls the service directly |

## 8. Changed Phase 2 endpoints (Batch 3.2) [Decision S16, S17, S27]

| Endpoint                                                                          | Change                                                                                                                                                                     |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCH /assignments/:id`, `POST /assignments/:id/end`, `…/cancel`, engagement end | New `409 SCHEDULE_IMPACT` (preview). Optional `scheduleResolution` and `impactToken` per R4.3 (Revision 2 supersedes the original `CANCEL_FUTURE`/`OPEN_COVERAGE` options) |
| Assignment transfer (`PATCH` with `programId`)                                    | `409 SCHEDULE_IMPACT`; resolvable with `MOVE_WITH_ASSIGNMENT` and the other R4.5 options                                                                                   |
| `POST /organization/eligibility-requirements`, `PATCH …/:id` (Phase 2)            | New required field `enforcement: BLOCKING \| ADVISORY` (C6, S34)                                                                                                           |
| `POST /organization/programs/:id/deactivate`                                      | Refused with counts while future duties exist                                                                                                                              |

These are the only changes to Phase 2 behaviour. Without schedule data they behave exactly as
today. This is pinned by the existing Phase 2 tests, which must still pass unchanged.

## 9. Revision 2 additions (refinements R1–R7)

### 9.1 Schedule impact (R4) [Decision S36, S37, S41]

| Method and path                                                                                     | Requirement                                                                                             | Notes                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /assignments/:id/schedule-impact?change=END\|CANCEL\|TRANSFER\|START_LATER&date=&toProgramId=` | `assignments.manage` covering it (counts only); item details need `schedules.manage` covering the items | Categories H1, H2, H3, S1 and T, with items, coverage and successor candidates, plus an `impactToken` |

**The resolution body** sent with the Phase 2 change:

```json
{
  "scheduleResolution": {
    "impactToken": "…",
    "uncovered": { "action": "CANCEL" },
    "partlyCovered": {
      "covered": "ATTRIBUTE_TO_SUBSTITUTE",
      "uncovered": { "action": "REASSIGN", "toAssignmentId": "…" }
    },
    "fullyCovered": { "action": "ATTRIBUTE_TO_SUBSTITUTE" },
    "providedCoverage": { "action": "RELEASE" },
    "transfer": { "action": "MOVE_WITH_ASSIGNMENT" },
    "acknowledgeWarnings": ["UNDELIVERABLE_RECIPIENTS"]
  }
}
```

**Errors:**

- `409 SCHEDULE_IMPACT`: no resolution was given;
- `409 SCHEDULE_IMPACT_CHANGED`: the token is stale, and a new preview is returned;
- `409 ASSIGNMENT_HAS_STARTED_DUTIES`: a cancel was attempted (S37);
- `422 NOT_ELIGIBLE`: a reassign or successor target is not eligible;
- `403`: the actor is involved (R6).

`Idempotency-Key` is required whenever a resolution is sent.

### 9.2 Duty groups (R1) [Decision S33]

| Method and path                                | Requirement                             | Notes                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /schedules/duty-groups`                  | `schedules.manage` covering the program | `{programId, kind, label, localDate, requiredStaff?, occurrenceIds[]}`                                                                   |
| `PATCH /schedules/duty-groups/:id`             | Same                                    | Add or remove members (same program and date), label, required staff                                                                     |
| `POST /schedules/duty-group-templates`         | Same                                    | `{programId, kind, label, requiredStaff?, templateIds[]}`                                                                                |
| `GET /schedules/duty-groups?programId&from&to` | `schedules.read` covering               | Members are filtered by the assignment predicate; staffing is counted from visible members plus a hidden-member count only for org scope |

### 9.3 Salah timetable (R7) [Decision S40]

| Method and path                                                | Requirement                                        | Notes                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/series/timetable?programId&seriesKeys&from&to` | `schedules.read` covering                          | Grid data (working and published)                                                                                                                                                                                                                     |
| `PUT /schedules/series/timetable`                              | `schedules.manage` covering every named assignment | `{programId, from, to, items: [{localDate, seriesKey, assignmentId?, localStartTime, label?}] ≤ 1000}`. An item with no time cancels that cell. Idempotent upsert on (assignment, seriesKey, localDate); returns a diff summary; draft revisions only |

The earlier `POST /schedules/occurrences/bulk` (≤ 200) remains, for non-series one-offs.

### 9.4 Self-involvement (R6) [Decision S39]

| Method and path                                        | Requirement                              | Notes                                                                                                                  |
| ------------------------------------------------------ | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/publications/awaiting-other-publisher` | `schedules.publish` (any covering scope) | Self-prepared or self-involved items pending a different publisher; excludes the caller's own                          |
| `POST /schedules/publications`                         | (unchanged path)                         | New option `excludeSelfInvolved: true`; otherwise self-involved items give `422 PUBLICATION_BLOCKED` (`SELF_INVOLVED`) |

### 9.5 Notifications (R5) [Decision S38]

- **Publication preview, publication result and coverage responses** gain
  `undeliverable: {count, people: [{personId, displayName}]}`, limited to Persons the caller
  covers. With `users.read`, a `reason` (`NO_ACCOUNT`, `ACCOUNT_UNAVAILABLE`) is added per
  person.
- **Warning code `UNDELIVERABLE_RECIPIENTS`** must be acknowledged.
- **`GET /me/notifications`** returns notifications addressed to the caller's linked Person.

### 9.6 New error codes

- `409 COVERAGE_OUTSIDE_DUTY`: an edit would leave a requirement or coverage outside the duty
  (R2).
- `409 SCHEDULE_IMPACT_CHANGED`.
- `409 ASSIGNMENT_HAS_STARTED_DUTIES`.
- `422 PUBLICATION_BLOCKED` with the reasons `SELF_INVOLVED` and `SAFEGUARDING_REQUIREMENT_UNMET`
  (R3, S35).

## 10. Revision 3 changes (`ARCHITECTURE-CLARIFICATIONS.md` R10–R14)

### 10.1 Eligibility classification and activation (R11) [Decision S34, S43]

| Method and path                                                    | Requirement                                                                                                                                                                                                                     | Notes                                                                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /organization/eligibility-requirements/classification-report` | `organization.read`                                                                                                                                                                                                             | Per requirement: classification, applicability, affected assignment count, unmet count (today and on future duty dates), blocked-if-blocking duty count. Counts only; drill-down respects the reader's coverage |
| `POST /organization/eligibility-requirements/:id/classify`         | `organization.manage` for `UNCLASSIFIED` → `BLOCKING` and `ADVISORY` → `BLOCKING`; **`organization.manage_safeguarding`** (Owner only) for `BLOCKING` → `ADVISORY` and, since R-1 (2026-11-12), for `UNCLASSIFIED` → `ADVISORY` | `{version, enforcement, reason}`; audited `organization.eligibility_requirement.classified`                                                                                                                     |
| `GET /organization/scheduling-eligibility`                         | `organization.read` or `schedules.read`                                                                                                                                                                                         | State: `NOT_ACTIVE` (with unclassified count) or `ACTIVE` (when, by whom)                                                                                                                                       |
| `POST /organization/scheduling-eligibility/activate`               | **`organization.manage_safeguarding`**                                                                                                                                                                                          | `{reason, confirmation: "ENFORCE ELIGIBILITY", expectedBlockedDuties}`; refused while anything is unclassified or the counts differ; one-way; audited                                                           |

**Error codes:**

- `422 NOT_ELIGIBLE` gains the reasons `REQUIREMENT_UNCLASSIFIED` and
  `SAFEGUARDING_REQUIREMENT_UNMET`;
- `409 CLASSIFICATION_INCOMPLETE`;
- `409 ACTIVATION_COUNTS_CHANGED`.

### 10.2 Coverage requests (R12) [Decision S42]

| Method and path                                         | Requirement                                | Notes                                                                                                                                |
| ------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /schedules/occurrences/:id/coverage-requirements` | (unchanged)                                | New field `releaseState: "EXPLORING" \| "RELEASED"`, default **`EXPLORING`**                                                         |
| `POST /schedules/coverage-requirements/:id/release`     | `schedules.manage`; not self-involved (R6) | `{version, reasonCategory, note?}`: `EXPLORING` → `RELEASED` (pending until published)                                               |
| `POST /schedules/coverage-requirements/:id/withdraw`    | Same                                       | From `EXPLORING`: immediate. From published `RELEASED`: "reinstate the holder", needs no confirmed coverage, pending until published |
| `POST /schedules/coverage-requirements/:id/assignments` | (unchanged)                                | New `status: "PROPOSED" \| "DRAFT"`; `DRAFT` (to be confirmed by publication) needs a `RELEASED` requirement                         |

### 10.3 Responsibility slots and timetable (R13) [Decision S40]

| Method and path                                     | Requirement                                                         | Notes                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/slots?programId&seriesKeys&from&to` | `schedules.read` covering the program                               | **Deferred (owner decision 3.1B-D1, 2026-11-10); not implemented.** Slots with holders (holders filtered by the assignment predicate). Revisit point below                                                                                                                                                                   |
| `PUT /schedules/series/timetable`                   | `schedules.manage` covering the program and every holder assignment | **Body replaced:** `{programId, from, to, cells: [{localDate, seriesKey, congregationKey?, localStartTime, localEndTime?, workLocationId?, holderMode?, holders: [{assignmentId, localStartTime?, localEndTime?}], cancelled?}] ≤ 1000}`. Upsert by slot key; reassignments cancel and succeed; idempotent; returns the diff |
| `PATCH /schedules/slots/:id`                        | Same                                                                | **Deferred (owner decision 3.1B-D1, 2026-11-10); not implemented.** Time, location, mode, holders for one slot (same semantics as a timetable cell). Revisit point below                                                                                                                                                     |

**Error codes:**

- `409 SLOT_HOLDER_LIMIT` (`SINGLE` slot with two holders);
- `422 SUB_INTERVAL_OUTSIDE_SLOT`;
- `409 CONFLICT` with one fixed, generic detail when a change touches a slot that has a holder
  outside the caller's manageable scope (owner decision 3.1B-D6; see below).

**Standalone slot endpoints (3.1B-D1):** the two `/schedules/slots` routes above are deferred.
Until they exist, the timetable routes are the only slot API: `GET /schedules/series/timetable`
(optionally narrowed by `seriesKeys`) reads slots, and a one-cell `PUT` changes one slot with the
same semantics. **Revisit point:** the owner authorization of **Batch 3.6** (timetable grid UI),
the first consumer that could need per-slot routes; if 3.6 does not need them, they are recorded
as not required at the **Batch 3.8** acceptance review. Adding them later is additive (no
migration; same service rules).

§9.3's `items` body is superseded by the Revision 3 `cells` body above.

## Batch 3.1B as implemented (owner decisions of 2026-11-10)

`GET` and `PUT /schedules/series/timetable` are implemented as in §10.3 (contracts in
`packages/contracts/src/schedules.ts` are normative). The owner decisions on PR #28:

| Decision   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1         | `GET /schedules/slots` and `PATCH /schedules/slots/:id` deferred (revisit point in §10.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| D5         | The timetable never changes a slot that has started (`409 OCCURRENCE_STARTED`); no backfill flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D6         | A cell that would change a slot (holders, time, location, mode, cancellation) which has a live holder outside the caller's manageable scope is refused with `409 CONFLICT` and one fixed detail that names no cell, slot, holder, count or reason; the whole save is rolled back. Nothing is changed partly. A cell equal to the caller's own view (the holders they can see) is `UNCHANGED`. Each refusal is audited (`access.denied`)                                                                                                                                                                                                                                         |
| D8         | `reason` required; `localEndTime` required for a new slot, else the slot's; a new slot is `SINGLE` unless stated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D10        | `PUT` is an upsert of the named cells; slots not named are unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D12        | One audit event per changed slot (`schedule.slot.created`, `changed`, `cancelled`) naming every added, removed, reassigned (from/to) and retimed duty with its assignment id, plus a `schedule.timetable.saved` summary; all share the request's correlation id with the revision rows                                                                                                                                                                                                                                                                                                                                                                                          |
| R-M3       | **Organization-managed slots (option 2).** Cells take `management?: PROGRAM \| ORGANIZATION` (omitted: keep; new slot `PROGRAM`); slots return `management`. Only organization-scope working authority (`schedules.manage` at organization scope + organization-wide `workforce.read`) creates, classifies, declassifies or changes an `ORGANIZATION` slot: anyone else gets `403 FORBIDDEN` with one fixed detail, whoever holds the slot (audited `timetable:organization_managed`). An age-protected holder in a `PROGRAM` slot is `400 VALIDATION_FAILED` at the holder's path (shown only to callers who can see the Person) and refused by the database at commit (`409`) |
| L-1, RM3-C | `POST /schedules/occurrences/:id/cancel` refuses a slot duty whose **slot** has not started (`409 CONFLICT`: change it through the timetable), with or without `exception`. Once the slot has started (also for a JOINT holder's later sub-interval duty), a slot duty is cancelled only as the 3.1A exception (`exception: true`, organization scope, not one's own; for an `ORGANIZATION` slot also organization-wide `workforce.read`); otherwise `409 OCCURRENCE_STARTED` or `403`. `PATCH` refuses every slot duty (SM5; revisit in 3.2)                                                                                                                                   |

### Phase 2 age corrections (RM3-A, 2026-11-10)

| Route                                 | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /people/:id/age-classification` | Optional `slotResolution: "CLASSIFY_ORGANIZATION"`. If the change makes the Person age-protected while they hold live duties in live, not-started `PROGRAM` slots: without it `409 SLOT_CLASSIFICATION_REQUIRED` (fixed detail; nothing changed); with it those slots become `ORGANIZATION` in the same transaction (slot revisions with the correction's reason; `schedule.slot.changed` with `cause: age_correction`; the Person's audit event lists `classifiedSlots`) |
| `PUT /people/:id/protected-details`   | The same, for a date of birth that makes the Person protected. `slotResolution` alone is not a change (`400`)                                                                                                                                                                                                                                                                                                                                                             |
| Both                                  | Permissions unchanged (`workforce.manage` + `workforce.read_minors`; protected details also `workforce.read_protected`). A concurrent conflict found at commit is also `409 SLOT_CLASSIFICATION_REQUIRED`                                                                                                                                                                                                                                                                 |

## Batch 3.1A as implemented (owner decisions of 2026-11-09)

The rows above are the Phase 3 design. Batch 3.1A implements the template and occurrence
routes with these approved refinements (`packages/contracts/src/schedules.ts` is normative):

| Route                                             | Batch 3.1A request and rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /schedules/occurrences`                     | `{assignmentId, localDate, localStartTime, localEndTime, endDayOffset?, label?, workLocationId?, templateId?, backfill?, reason}`. **D3 `templateId` (`ADDED_DATE`):** the template must be draft or active, the date within its dates and **outside its recurrence rule** (a rule date is `400` even before materialization); a date with a non-cancelled duty of the template is `409 OCCURRENCE_ALREADY_SCHEDULED`; an individually cancelled or detached date is `409 CONFLICT` (not restored). **D5:** a duty that would already have started needs `backfill: true` (`409 OCCURRENCE_STARTED` otherwise), organization scope and not one's own assignment (`403`, audited); recorded as a `CORRECTION` revision |
| `POST /schedules/occurrences/bulk`                | `{assignmentId, items[≤ 200], workLocationId?, backfill?, reason}`; `workLocationId` (nullable) applies to every item, default the assignment's; `occurrenceIds` in chronological order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /schedules/occurrences/:id/cancel`          | `{version, reasonCategory, reason, exception?}`; **D2** `reasonCategory` ∈ `ILLNESS`, `ABSENCE`, `SCHEDULE_CHANGE`, `PROGRAM_CHANGE`, `ASSIGNMENT_ENDED`, `ENTERED_IN_ERROR`, `OTHER` (required) plus the required free-text `reason`; both stored and audited                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Every write                                       | **I4:** a duty's work location (explicit or defaulted) must be active and linked to the program on the duty's date (`400`); materialization and template regeneration skip and report such dates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Phase 2 lifecycle changes (`409 SCHEDULE_IMPACT`) | **I1:** the `scheduleImpact` counts and earliest date are included only when the caller's `schedules.read` covers every affected assignment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Batch 3.2 as implemented (owner decisions of 2026-11-10)

The publication and impact contracts are in `packages/contracts/src/schedules.ts` and
`work.ts`; details and the confirmation list are in
[`BATCH-3.2-NOTES.md`](BATCH-3.2-NOTES.md). Differences from §3, §8 and §9 above:

- **§3 Publication:** `POST /schedules/publications` also accepts `excludeSelfInvolved` (§9.4).
  Blocking problems in 3.2 are `SELF_INVOLVED`, `PUBLISHED_OVERLAP` and `NOT_PENDING`
  (`SAFEGUARDING_REQUIREMENT_UNMET` arrives with eligibility in 3.4); warnings are
  `SELF_PREPARED` and `STARTED_DUTY_CHANGE` (`409 WARNINGS_UNACKNOWLEDGED`;
  `UNDELIVERABLE_RECIPIENTS` arrives in 3.5). Problems and warnings are returned in the
  problem extensions `publicationProblems` and `publicationWarnings`. A publication has a
  `kind`: `MANUAL`, `IMPACT_RESOLUTION` or `DISCARD`.
- **§2 discard-change:** body `{version, exception?, reason?}` (an exception needs a reason);
  refused for slot duties.
- **§8, §9.1 Impact:** `scheduleResolution` is `{impactToken, uncovered?, transfer?,
slotDuties?}`; `uncovered` and `slotDuties` are `CANCEL` or `REASSIGN {toAssignmentId}`;
  `transfer` is `MOVE_WITH_ASSIGNMENT`. The coverage fields (`partlyCovered`, `fullyCovered`,
  `providedCoverage`) and `acknowledgeWarnings` are not accepted until 3.4/3.5 (`400`). The
  `409 SCHEDULE_IMPACT` extension gains `impactToken` (only for callers who may resolve) and
  `startedOccurrences`. The preview's categories H2, H3 and S1 are always empty in 3.2.
- **New:** `POST /schedules/assignments/:id/move-future-duties` `{version, toAssignmentId,
fromDate, reason}` with `Idempotency-Key` → `{moved: [{from, to}], publicationId}`.
- **Program deactivation** is refused (`409 CONFLICT`) while future duties exist (C3).

## Batch 3.3 as implemented (owner decisions of 2026-11-11)

See [`BATCH-3.3-NOTES.md`](BATCH-3.3-NOTES.md) (O1–O4, P33-1…P33-12). Differences from the
tables above:

- `GET /schedules/overlaps` adds `view=WORKING|PUBLISHED` (default `WORKING`), `limit` (≤ 500)
  and `cursor`; the range is at most 93 days. Each item has sides `a` and `b`, each
  `{visibility: 'FULL', occurrenceId, assignmentId, programId, localDate, startAt, endAt, label,
workLocationId}` or `{visibility: 'BUSY'}`; `overlapStartAt`/`overlapEndAt` are the
  overlapping portion; `authorizationId` and `differentLocations` are `null` unless both sides
  are visible. `BUSY` is returned only to a caller who manages the visible side (P33-7).
- **Read audit of BUSY disclosures (D-5, pre-production; no request, response or status
  change).** When a response carries busy time from a duty or coverage the caller cannot read
  (`schedules.read` over its assignment with its frozen program, and age protection), the API
  writes **one** `schedule.busy.disclosed` audit event per request: actor, `subject` the Person
  when exactly one Person is disclosed, and `details` `{view, persons, busyIntervals, personIds
(at most 25, sorted), personIdsOmitted}` plus the request's own ids (`overlapView`;
  `authorizationId`; `requirementId`; `coverageId`). Never times, names, labels, locations, or
  the hidden records' ids or programs. Routes: `GET /schedules/overlaps` (`BUSY` sides on the
  returned page, `view: overlaps`), `POST /schedules/overlap-authorizations/:id/revoke`
  (`BUSY` sides in `affected`, `overlap_revoke`), `GET /schedules/coverage-requirements/:id/candidates`
  (`coverage_candidates`), and the coverage responses that carry `conflicts`: request create,
  release and withdraw (`coverage_request`) and coverage create, stage, release and cancel
  (`coverage_assignment`; only the returned coverage counts), and
  `GET /schedules/assignments/:id/move-future-duties/preview` (`move_preview`, with `assignmentId`
  and `toAssignmentId`): a moved duty's `OVERLAP_UNAUTHORIZED` or `OVERLAP_DIFFERENT_LOCATIONS`
  held reason says the Person is busy at that time in another assignment; each such overlap with
  a duty or coverage the caller cannot read is one busy interval. **Not audited (Owner D-5 scope
  decision, 2026-12-25):** counts limited to the changed assignment's own duties (and the
  coverage it provides) in assignment-change responses: `GET /assignments/:id/schedule-impact`,
  the `scheduleImpact` of `409 SCHEDULE_IMPACT`, `SCHEDULE_IMPACT_CHANGED` and
  `ASSIGNMENT_HAS_STARTED_DUTIES`, the resolved Phase 2 change, and the move itself (its response
  carries no held reasons). In-scope-only and empty results write nothing. **Fail closed:** the
  event is written before the response is released (in the mutation's transaction where there
  is one); if it cannot be written the request fails with the generic `500` and nothing is
  returned or committed. An idempotent replay returns the stored response without a new event.
- `GET /schedules/overlap-authorizations` filters by `personId`, `assignmentId` and `state`
  (`ACTIVE`, `EXPIRED`, `REVOKED`; P33-10); paginated by `cursor`.
- `POST /schedules/overlap-authorizations`: `occurrenceIds` (2–50) only for `ONE_TIME`;
  `validFrom`+`validTo` for `TEMPORARY`; optional `validFrom` for `STANDING`. `Idempotency-Key`
  optional. Duplicates `409 CONFLICT` (O4).
- `POST /schedules/overlap-authorizations/:id/revoke` returns
  `{authorization, affected: {count, overlaps}}`, `overlaps` projected for the caller.
- Publication: `OVERLAP_UNAUTHORIZED` is a problem of `422 PUBLICATION_BLOCKED` (P33-3), and
  `OVERLAP_DIFFERENT_LOCATIONS` a warning (P33-4). The standalone `422 OVERLAP_UNAUTHORIZED`
  row above is not used.
- Audit: `schedule.overlap.authorized`, `schedule.overlap.revoked` (P33-9).
- Owner acceptance review (P33-15): each authorization carries `approvalDetails`
  (`FULL` | `WITHHELD`). When `WITHHELD`, `compatibilityStatement`, `reason`, `approvedById`,
  `revokedById` and `revokeReason` are `null`. They are `FULL` only for callers with
  `schedules.approve_overlap` covering both recorded programs (organization scope counts).

## Batch 3.4A as implemented (owner decisions of 2026-11-11)

See [`BATCH-3.4A-NOTES.md`](BATCH-3.4A-NOTES.md). §10.1 is implemented, with these details:

- `POST /organization/eligibility-requirements/:id/classify` takes `{version, enforcement, reason}`. It is the only route that changes `enforcement`, and the same value returns `409`.
- The classification report has counts only, with no drill-down yet (P34A-9). The counts are `null`, with `countsWithheld: true`, unless the caller has organization-wide `documents.read` (P34A-17).
- `GET /organization/scheduling-eligibility` accepts a non-SELF grant of `organization.read` or `schedules.read`. It returns `{state, unclassified, activatedAt, activatedById, pendingCounts}`:
  - the activator is returned only with organization-wide `organization.read`;
  - the counts are returned only to `organization.manage_safeguarding` holders, and only before activation (P34A-10).
- `POST /organization/eligibility-requirements/:id/end` of a `BLOCKING` or unclassified requirement also needs `organization.manage_safeguarding` (P34A-15).
- Activation echoes `expectedBlockedDuties: {blockedPublishedDuties, blockedWorkingDuties}`.
- `422 PUBLICATION_BLOCKED` gains the problems `SAFEGUARDING_REQUIREMENT_UNMET` and `REQUIREMENT_UNCLASSIFIED`, each with a `requirementId`. Warnings gain `ELIGIBILITY_ADVISORY_UNMET` and `QUALIFICATION_EXPIRING`.
- Publications record `eligibilityEnforcement`, and the preview lists `eligibility` findings.
- `POST /schedules/occurrences`, `/bulk` and publish accept `eligibilityAcknowledgementReason`, which is required when an eligibility warning is acknowledged (P34A-16).
- `POST /schedules/occurrences` and `/bulk` accept `acknowledgeWarnings`. `422 NOT_ELIGIBLE` carries `eligibilityFindings`, which hold the requirement, the type name, the classification and an outcome, and never qualification ids.

## Batch 3.4B as implemented (supply coverage; R12, Q2–Q4)

The full reconciliation of §4 with §10.2 and Q2–Q4 is in [`BATCH-3.4B-NOTES.md`](BATCH-3.4B-NOTES.md) §2. In summary:

| Route                                                                               | Access (route / in transaction)                                         | Notes                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /schedules/coverage?programId&from&to&state&limit&cursor`                      | `schedules.read` / the duty is visible                                  | Working readers see the working state; other readers see the published state only (P34B-18). `state` is `EXPLORING`, `RELEASED`, `OPEN`, `PARTIALLY_COVERED` or `COVERED`. At most 200 per page. |
| `POST /schedules/occurrences/:id/coverage-requirements`                             | `schedules.manage` / working access to the duty                         | `releaseState` defaults to `EXPLORING`; `RELEASED` is never by the holder. Accepts `Idempotency-Key`.                                                                                            |
| `POST /schedules/coverage-requirements/:id/release`                                 | same; never by the holder                                               | `EXPLORING` → `RELEASED`, pending.                                                                                                                                                               |
| `POST /schedules/coverage-requirements/:id/withdraw` and `…/cancel` (alias, P34B-2) | same                                                                    | Immediate, or a pending reinstatement. Refused while `DRAFT` or `CONFIRMED` coverage remains.                                                                                                    |
| `GET /schedules/coverage-requirements/:id/candidates`                               | `schedules.manage` / working access to the duty and to each candidate   | Eligibility, availability (I5) and busy times (S29).                                                                                                                                             |
| `POST /schedules/coverage-requirements/:id/assignments`                             | `schedules.manage` / also working access to the substitute's assignment | `PROPOSED` or `DRAFT`. Returns `201` with the coverage. Accepts `Idempotency-Key`.                                                                                                               |
| `POST /schedules/coverage-assignments/:id/stage`                                    | same                                                                    | Q2: `PROPOSED` → `DRAFT`, re-checked now.                                                                                                                                                        |
| `POST /schedules/coverage-assignments/:id/release`                                  | same; never by the holder or the substitute                             | Q4: pending until published.                                                                                                                                                                     |
| `POST /schedules/coverage-assignments/:id/cancel`                                   | same                                                                    | `PROPOSED` or `DRAFT` only.                                                                                                                                                                      |

**Changed endpoints:**

- **Publication** (preview and publish) has new subject types `COVERAGE_REQUIREMENT` and `COVERAGE`, which publish in their duty's unit.
  - New problems: `COVERAGE_REQUIREMENT_NOT_RELEASED` and `NOT_ELIGIBLE_SUBSTITUTE`. The existing `SELF_INVOLVED`, `PUBLISHED_OVERLAP`, `OVERLAP_UNAUTHORIZED`, `SAFEGUARDING_REQUIREMENT_UNMET` and `REQUIREMENT_UNCLASSIFIED` can now carry `subjectType: COVERAGE`.
  - New warning: `POSITION_DIFFERENT`. Acknowledging it needs `eligibilityAcknowledgementReason`.
- **`POST /schedules/overlap-authorizations`** accepts `coverageIds` (Q3). Responses list `coverage`.
- **`scheduleResolution`** accepts `partlyCovered`, `fullyCovered` and `providedCoverage` (R4.3). The impact preview lists H2, H3 and S1 with their counts; S1 items carry `coverageId`.
- **New error:** `409 COVERAGE_OUTSIDE_DUTY`.
- **New problem extensions:** `coverageRefusals` and `coverageWarnings`.
- **New permission:** `schedules.read_coverage_terms`, granted to OWNER and ADMIN.
- **`POST /schedules/occurrences/:id/discard-change`** (3.2) now returns `409 CONFLICT` for a duty whose pending cancellation cascaded to published coverage (P34B-20).
- **Pagination cursors** on `GET /schedules/coverage` and `…/candidates` are opaque. A cursor the API did not issue (an impossible date, a malformed UUID, a NUL character or an over-long name) is `400 VALIDATION_FAILED` on `cursor`.

## Batch 3.5 as implemented (notifications and expected work; S20, S21, S26, S38, R5, R12.3)

Reconciliation and choices: [`BATCH-3.5-NOTES.md`](BATCH-3.5-NOTES.md) (P35-1 to P35-17).

**New endpoints:**

| Method and path                                     | Requirement                                                | Notes                                                                                                                                                                                                             |
| --------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me/schedule?from&to`                          | SELF `schedules.read` covering the currently linked Person | Published state only; ≤ 93 days; ORIGINAL items with `expected`, `coveredBy` (display names) and `released`; COVERAGE items with `coveringFor`. Age-protected colleagues' names withheld (P35-7). Unlinked: `404` |
| `GET /me/notifications?unread&limit&cursor`         | Signed in (self-service); the currently linked Person      | Newest first, `(created_at, id)` cursor, `unreadCount`. Read notifications older than 180 days are hidden, never deleted (S26). Details only with SELF `schedules.read` (`detailsWithheld`)                       |
| `POST /me/notifications/:id/read`                   | Same                                                       | Idempotent (the first read time is kept); another Person's id or a missing one: the same `404`                                                                                                                    |
| `POST /me/notifications/read-all`                   | Same                                                       | `{ marked, unreadCount }`                                                                                                                                                                                         |
| `GET /schedules/expected-segments?personId&from&to` | `schedules.read` covering the Person                       | `ExpectedWorkSegment[]` (ARCHITECTURE §14.1), ≤ 31 days by attribution date; filtered per assignment; `UNCOVERED` only for the requested Person's duties; `coverSoughtDisclosed`; hidden Person `404` (P35-14)    |

**Changed endpoints:**

- **Publication preview and result** gain `undeliverable: {count, people: [{personId, displayName, reason?}]}`.
- **New warning:** `UNDELIVERABLE_RECIPIENTS`. It is acknowledged in `acknowledgeWarnings` and re-checked after writing (P35-10). The `409 WARNINGS_UNACKNOWLEDGED` problem carries `undeliverable`.
- **Coverage request and coverage views** gain `undeliverable`. It is filled for working readers and `null` for everyone else (P35-12).
- **`scheduleResolution` and `move-future-duties`** accept `acknowledgeWarnings: ["UNDELIVERABLE_RECIPIENTS"]` and refuse without it when people the caller covers would not see the notice (P35-11). The impact preview gains `undeliverable`.
- **No new permission.**

## Batch 3.6 as implemented (scheduling UI; G7 publication preview token, owner decision of 2026-11-16)

Reconciliation, gaps and choices: [`BATCH-3.6-NOTES.md`](BATCH-3.6-NOTES.md). The UI uses only the endpoints above. G7 is the one contract change:

- **`GET /schedules/publications/preview`** gains `previewToken`: `pp1.` followed by 43 base64url characters. It is HMAC-SHA-256, keyed by HKDF of the server secret with its own label, over the caller, the program and range, and everything the preview shows: the items with their revisions and fields, the blocking problems, the warnings, the eligibility findings, the enforcement state, the self-involved count and the undeliverable recipients. These are canonicalized, so ordering does not matter. The token is opaque and reveals nothing. It covers only the caller's authorized set; withheld units are never part of it.
- **P38C-L2 (production control, Owner decision 2026-12-25):** `GET /schedules/publications/preview` is limited per authenticated user and per route with the approved preview values (default 10 per minute and one in progress; `PREVIEW_RATE_LIMIT_MAX`, `PREVIEW_RATE_LIMIT_WINDOW_MS`, `PREVIEW_CONCURRENCY_MAX`). Over the limit: the existing `429 RATE_LIMITED` problem with `Retry-After` (the window's remaining seconds, or 1 while a preview of the same user is still running), after the permission guard and validation and before the preview's own reads; nothing is written. `POST /schedules/publications` is not limited beyond the global limit. No request or response schema changes ([`SECURITY-OPERATIONS.md`](../SECURITY-OPERATIONS.md#rate-limiting)).
- **`POST /schedules/publications`** requires `previewToken`. A missing or malformed token gives `400 VALIDATION_FAILED`.
  - Under its locks, after the final re-read of the pending set, the server recomputes the preview of the whole authorized set and compares tokens in constant time. Any difference gives **`409 PUBLICATION_PREVIEW_STALE`**: nothing is published, the transaction rolls back, and a `schedule.publication.preview_stale` audit record (program and range only) is written. The token is never regenerated for the caller.
  - Different program, range or caller: stale.
  - `occurrenceIds` and `excludeSelfInvolved` narrow within the previewed set.
  - Every existing check still follows the token check: blocks, warning acknowledgements and reasons, self-involvement, eligibility and safeguarding, overlaps and undeliverable recipients.
- **Idempotency:** the token is part of the request body.
  - The same key and the same body replay the stored publication.
  - A spent token under a new key is stale.
  - The same key with a different token is `409 CONFLICT`.
- **Other publications are unchanged.** Discard, impact resolutions and move-future-duties do not take a preview token. They publish only what their own authorized operation changes, in its transaction, under their own checks (versions; the impact token, R4.2). No request field exempts a manual publication from the token.
- **New error code:** `PUBLICATION_PREVIEW_STALE` (409). No new permission. No migration.
- **Approved deferred enhancements (not implemented):**
  - G1: a non-mutating template dry-run preview.
  - G2: position and location filters on the occurrence API.
- **Kept deferred:** G4, the separate responsibility-slot endpoints (3.1B-D1).

## Batch 3.8C as implemented (Owner decisions D-2, D-4; 2026-11-16)

See [`BATCH-3.8C-NOTES.md`](BATCH-3.8C-NOTES.md) §0 (reconciliation) and OPEN-DECISIONS §19.

### Move future duties: preview, token and templates (D-2)

- **New:** `GET /schedules/assignments/:id/move-future-duties/preview?toAssignmentId=&fromDate=`.
  - Authorization is the move's own: `schedules.manage` working access to both assignments, the same Person, an ACTIVE destination, and never the caller's own duties (R6). A minor's assignments are hidden (`404`) without age-protection access. Refusals are audited as before.
  - It is **non-mutating**. It runs the move itself in a transaction, under the same exclusive access lock, and always rolls it back. Nothing is written: no duties, templates, publications, notifications, audit success events or idempotency rows. The one exception is the D-5 read audit: when a moved duty's `OVERLAP_*` held reason comes from a duty or coverage the caller cannot read, one `schedule.busy.disclosed` event (`view: move_preview`) is written after the rollback and before the response (fail closed; see Batch 3.3, read audit of BUSY disclosures).
  - The response (`moveFutureDutiesPreviewSchema`) contains:
    - the source assignment's `version`, and `templateCutoff` = `max(fromDate − 1, today)`;
    - `canMove`, and `blockers` (`SLOT_DUTY`, `COVERAGE_REQUEST`, `OUTSIDE_DESTINATION`, each with its duty ids);
    - `duties`: each moved duty, whether it is published now, and its outcome (`PUBLISHED`, or `DRAFT` with `heldReasons`);
    - `notMoved`: started duties dated on or after `fromDate`;
    - `templates`: for each, `END` (with the new `endDate`) or `CANCEL`, its DRAFT `successor` (start and end dates, and whether the work location is carried) or `null`, and `notCarried` periods outside the destination;
    - `eligibilityEnforcement`, and `eligibility` findings of the moved duties on the destination;
    - `undeliverable` and `acknowledgementsRequired`;
    - `previewToken`: `mp1.` followed by an HMAC. It is `null` when `canMove` is false.
- **P38C-L2 (production control, values approved by the Owner 2026-12-25):** this preview and `GET /assignments/:id/schedule-impact` are limited per authenticated user and per route (default 10 per minute and one in progress; `PREVIEW_RATE_LIMIT_MAX`, `PREVIEW_RATE_LIMIT_WINDOW_MS`, `PREVIEW_CONCURRENCY_MAX`). Over the limit: the existing `429 RATE_LIMITED` problem with `Retry-After`, before any lock or write. The move itself is not limited beyond the global limit. No request or response schema changes ([`SECURITY-OPERATIONS.md`](../SECURITY-OPERATIONS.md#rate-limiting)).
- **Changed:** `POST /schedules/assignments/:id/move-future-duties` requires `previewToken`. Other checks, before the token check:
  - the idempotency replay check comes first: the same key and body return the stored result, even after the token is consumed;
  - then the version check, and then the blockers, each `409 CONFLICT` with an explanation.
  - **The token check:** the token is recomputed from the move's own outcome inside its transaction, under its locks. Any difference gives **`409 MOVE_PREVIEW_STALE`** and rolls the whole move back.
  - The `UNDELIVERABLE_RECIPIENTS` acknowledgement (P35-11) is checked after the token.
  - The response gains `templates: [{from, to}]` (`to` is null when no successor is created).
  - The same key with a different body is `409 CONFLICT`. A consumed token under a new key is stale.
- **Templates:** each source template whose dates reach past the cut-off is ended at the cut-off. An ACTIVE template becomes ENDED; a DRAFT one stays a draft with the new end date. A template that starts after the cut-off is cancelled. Each gets a **DRAFT** successor on the destination assignment, which:
  - is in the destination's program, with the same weekdays, interval, anchor and wall times;
  - keeps the work location only within the same program;
  - starts after the source's last materialized date, so a later activation cannot duplicate a moved duty;
  - is never activated or materialized by the move.

  Provenance is recorded in both templates' revision snapshots (`copiedFromTemplateId`, `movedToTemplateId`) and in the `schedule.duties.moved` audit event (`templates`).

- **Unchanged:** the P35-11 publish-on-move behaviour, the P32-10/F1 successor publication rule (D-11), and the P34B-8 coverage refusal.
- **New error code:** `MOVE_PREVIEW_STALE` (409). No new permission. **No migration.**

### Eligibility activation preflight (D-4)

- `POST /organization/scheduling-eligibility/activate` is refused with **`409 ISSUE_DATES_REQUIRED`** while relevant qualification records have no issue date. A record is relevant when it:
  - is an ACTIVE qualification;
  - is of a type that an in-force BLOCKING requirement uses;
  - is held by a Person with a current or future ACTIVE assignment to which that requirement applies.
- This check comes after the unclassified check and before the count echo. The extension `unknownIssueDates` gives `{count, qualifications: [{qualificationId, personId, qualificationTypeName, requirementIds}]}` (at most 200). Nothing is changed. The remedy is an ordinary qualification correction (`PATCH /qualifications/:id` with `issuedOn`).
- `GET /organization/eligibility-requirements/classification-report` gains `issueDatesUnknown`. It is a count, or `null` when counts are withheld from the caller.
- No issue date becomes mandatory anywhere else. Enforcement is not activated by this batch.
- **New error code:** `ISSUE_DATES_REQUIRED` (409).

### Transfer resolutions: one field per duty (P38C-T2 = Option B, Owner approval 2026-11-17)

**No schema change.** The resolution rule is clarified as the Owner approved it:

- A duty outside the new dates, or any duty when `transfer` is not sent, uses its coverage field: `uncovered` (H1), `partlyCovered` (H2) or `fullyCovered` (H3).
- A duty affected only by a transfer, when `transfer: MOVE_WITH_ASSIGNMENT` is sent, is recreated on the same assignment in the new program, and its coverage is superseded. A responsibility-slot duty uses `slotDuties` instead, which is then required, even when `uncovered` is also sent.
- **Stricter validation (`400 VALIDATION_FAILED`):**
  - with `transfer`, a field that would resolve no duty is refused (`uncovered`, `partlyCovered`, `fullyCovered`, `slotDuties`);
  - `slotDuties` is accepted only with `transfer`.

  Such fields were previously ignored.

- **Cancellation categories:** `PROGRAM_CHANGE` for transfer-only duties, `ASSIGNMENT_ENDED` for duties outside the new dates.
- **The DRAFT template copy** starts after the last materialized date whenever `transfer` is sent (P38C-T1).

### Program transfer template copies (P38C-T1 correction, 2026-11-17)

- **No contract change.** When a transfer resolution moves the duties (since P38C-T2 = Option B: whenever `transfer: MOVE_WITH_ASSIGNMENT` is sent), each template's DRAFT copy starts the day after the source template's last materialized date. Those dates already exist as moved duties, so a later activation cannot create them twice.
- **No copy is left:** the resolution's counts and record show END or CANCEL instead of a copy.
- **Other resolutions** keep the approved copy dates (P32-13).
