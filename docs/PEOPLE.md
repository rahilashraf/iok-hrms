# IOK-HRMS — People (Person Core)

Status: backend implemented in Phase 2, Batch 2.3; workforce pages in Batch 2.6
([`phase-2/BATCH-2.6-NOTES.md`](phase-2/BATCH-2.6-NOTES.md)). Design: [`phase-2/ARCHITECTURE.md`](phase-2/ARCHITECTURE.md) §4 and §8,
[`phase-2/API-CONTRACTS.md`](phase-2/API-CONTRACTS.md) §3. Batch notes, staged items and the
open delegation decision: [`phase-2/BATCH-2.3-NOTES.md`](phase-2/BATCH-2.3-NOTES.md).

## Model

One **Person** per human being, with or without an HRMS account (an optional, explicit
one-to-one link, Batch 2.5). Work relationships (engagements and assignments, Batch 2.4) hang off that one Person
across programs, paid and volunteer alike. Nothing is ever deleted.

| Table                       | Tier                                 | Contents                                                                                                                          |
| --------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `persons`                   | 1 (+ age category)                   | Legal given names (one or more; single names supported), optional family and preferred names, required `age_category`, status     |
| `person_protected_details`  | 2                                    | Optional date of birth (P7), age verification (status, method, verifier, time). One row per Person, created with it               |
| `person_contact_points`     | WORK 1, PERSONAL 2                   | Email or phone, normalized (lower-case email; E.164 phone). One active primary per (Person, kind, purpose). Archived, not deleted |
| `person_emergency_contacts` | 2 (third-party data)                 | Name, optional relationship, phone, priority 1–9 (P8). Archived, not deleted                                                      |
| `person_duplicate_reviews`  | Organization only                    | Append-only: candidate id, matched rule identifiers, decision, decider, reason                                                    |
| `workforce_revisions`       | `snapshot` 1, `protected_snapshot` 2 | Append-only record history, one row per change, in the same transaction                                                           |

Not collected in Phase 2 (P9): SIN, home or residential address, banking details, medical or
health information, photographs. No column, contract field or fixture holds them.

## Age protection (P7, P39)

`ageCategory` is required at creation, with no default: `KNOWN_ADULT`, `KNOWN_MINOR` or
`UNKNOWN`. The SQL function `person_age_protected(category, date_of_birth, today)` is the one
predicate every query uses (`today` = the organization's date in America/Toronto, computed by
the API):

| Category      | No date of birth | Date of birth 18 or older on `today`                  | Date of birth under 18 on `today` |
| ------------- | ---------------- | ----------------------------------------------------- | --------------------------------- |
| `KNOWN_ADULT` | adult            | adult                                                 | **protected** (`ageConflict`)     |
| `KNOWN_MINOR` | protected        | **protected** (`ageConflict`; needs reclassification) | protected                         |
| `UNKNOWN`     | protected        | protected                                             | protected                         |

- **Nobody ages out silently.** A `KNOWN_MINOR` stays protected past their 18th birthday until
  someone with `workforce.read_minors` reclassifies them. A 29 February birth reaches 18 on
  1 March in a common year (the later, more protective date).
- **Reclassification** (`POST /people/:id/age-classification`) needs `workforce.manage` and
  `workforce.read_minors` organization-wide, a reason and the version; it is audited. A database
  trigger refuses any other change of `age_category`.
- **Dates of birth** that change (or concern) a protected status need `workforce.read_minors`
  too, so a date can never hide or reveal a record without that authority.
- **Visibility:** age-protected Persons are excluded in SQL from lists and totals, and every
  route answers `404` for them, unless the caller holds `workforce.read_minors`.

## Endpoints (`/api/v1`)

| Method and route                                                                         | Requirement                                                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /people`                                                                            | `workforce.read` (resource; Org covers Persons in 2.3)                                                      | `q` (name or work email; or an exact employee ID, zero-equivalent, live IDs only), `hasEmployeeId` (`true`/`false`; legacy remediation), `status` (default ACTIVE), `programId`, `positionId`, `workLocationId`, `engagementKind` (2.4), `sort`, `order`, `page`, `pageSize`; visible rows only; each row lists up to 20 current or upcoming assignments |
| `POST /people`                                                                           | `workforce.manage` Org                                                                                      | Idempotency-Key; duplicate detection; `employeeId` required (5–10 digits, ID-1..ID-5; reserved atomically with the Person; `409 ATTENDANCE_NUMBER_UNAVAILABLE` when taken, retired or zero-equivalent); `person` is null when the new Person is hidden from the creator                                                                                  |
| `GET /people/:id`                                                                        | `workforce.read`                                                                                            | Tier 1; `ageCategory`/`ageProtected` only for `read_minors` holders                                                                                                                                                                                                                                                                                      |
| `PATCH /people/:id`                                                                      | `workforce.manage` Org (+ `read_minors` if protected)                                                       | Names; a legal-name change needs a reason                                                                                                                                                                                                                                                                                                                |
| `POST /people/:id/age-classification`                                                    | `workforce.manage` + `workforce.read_minors` Org                                                            | Reason required                                                                                                                                                                                                                                                                                                                                          |
| `POST /people/:id/employee-id`                                                           | `workforce.manage` Org; correcting an existing ID also needs an Owner grant (ID-2); never for oneself       | `{employeeId, version, reason}`; assigns a missing ID (legacy remediation) or corrects one, retiring the old ID for good; audited and in history (EMPLOYEE-ID.md)                                                                                                                                                                                        |
| `POST /people/:id/deactivate`, `/reactivate`                                             | `workforce.manage` Org (+ `read_minors` if protected)                                                       | Reason required; `409` while current or upcoming engagements exist (2.4), or while an unrevoked ASSIGNED_PEOPLE grant is anchored to the Person (2.8 review Q3); `warnings: ['linked_account_active']` when a linked account is not deactivated (2.5)                                                                                                    |
| `GET /people/:id/protected-details`                                                      | `workforce.read_protected` (+ visible)                                                                      | Tier 2; audited (`workforce.person.protected_viewed`)                                                                                                                                                                                                                                                                                                    |
| `PUT /people/:id/protected-details`                                                      | `workforce.manage` + `workforce.read_protected` Org (+ `read_minors` if the status is or becomes protected) | Date of birth, age verification; reason required                                                                                                                                                                                                                                                                                                         |
| `POST /people/:id/contacts`, `PATCH …/:contactId`, `POST …/:contactId/archive`           | `workforce.manage` Org; PERSONAL also `read_protected`                                                      | Kind and purpose never change (archive and add instead)                                                                                                                                                                                                                                                                                                  |
| `POST /people/:id/emergency-contacts`, `PATCH …/:contactId`, `POST …/:contactId/archive` | `workforce.manage` + `workforce.read_protected` Org                                                         | Tier 2                                                                                                                                                                                                                                                                                                                                                   |
| `GET /people/:id/history`                                                                | `workforce.read`                                                                                            | Keyset (`cursor`, `limit` ≤ 100), newest first; tier-2 revisions only for `read_protected` holders (audited)                                                                                                                                                                                                                                             |

The caller's own Person is read through `GET /me/person`, `/me/person/protected-details` and
`/me/assignments` (Batch 2.5, below); no Person is ever matched to an account by email or
name.

## Duplicate detection (P13)

Deterministic and exact: the normalized legal name (Unicode-normalized, accents, case and
punctuation removed; given and family names kept apart), an active work email, or an active work
phone. No fuzzy or similarity matching. Creations sharing any of these keys are serialized with
advisory locks. A match returns `409 POSSIBLE_DUPLICATE` (see
[`API-CONVENTIONS.md`](API-CONVENTIONS.md)); hidden (age-protected) candidates are reported only
as `hiddenCandidates: true`, and no confirmation token is issued until someone who can see them
reviews the request. `hiddenCandidates` is a deliberate, limited disclosure (existence only);
the tradeoff and its tests are described in
[`phase-2/BATCH-2.3-NOTES.md`](phase-2/BATCH-2.3-NOTES.md#privacy-tradeoff-hiddencandidates-reviewed-2026-11-04).
A confirmed creation records one `CONFIRMED_DISTINCT` review per candidate
and the audit event `workforce.person.duplicate_confirmed`.

## Record history

Every change writes a revision in the same transaction: `snapshot` holds tier-1 fields, and
`protected_snapshot` tier-2 fields (date of birth, personal contact values, emergency contacts).
`subject_age_protected` records whether the Person was age-protected before or after the
change. Readers without `workforce.read_protected` never receive tier-2 revisions; readers
without `workforce.read_minors` never receive revisions written while the Person was protected,
even after a later reclassification. Revisions and duplicate reviews are append-only (UPDATE,
DELETE and TRUNCATE are refused by triggers).

## Concurrency

Every mutation: access-control lock (shared) → session and grants re-read → (create: idempotency
key → identity keys) → `persons` row `FOR UPDATE` → protected details → contact points →
emergency contacts. Protected reads and history take the Person row `FOR SHARE`, so a concurrent
reclassification is either seen or waited for. Optimistic `version` checks give `409` on stale
updates.

## Audit

`workforce.person.{created, updated, age_reclassified, deactivated, reactivated,
duplicate_confirmed, protected_viewed, protected_updated}`, `workforce.contact.{created,
updated, archived}`, `workforce.emergency_contact.{created, updated, archived}`. Details hold ids,
field names, categories and decisions only. See [`AUDIT-LOG.md`](AUDIT-LOG.md).

## Engagements and assignments (Batch 2.4)

Decisions P15, P17, P18, P20 and D5; implementation notes and staged items:
[`phase-2/BATCH-2.4-NOTES.md`](phase-2/BATCH-2.4-NOTES.md).

| Table         | Contents                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engagements` | Person, kind (`EMPLOYMENT`, `TEMPORARY_PAID`, `VOLUNTEER`), legal employer (paid kinds only), optional employment category (paid only, P17), start and inclusive end date, end reason (P18), status, version |
| `assignments` | Engagement and Person (composite key), position, program (required, P20), optional work location, kind (`REGULAR`, `SUPPLY_POOL`), dates within the engagement, end reason, status, version                  |

| Method and route                                 | Requirement                                             | Notes                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /people/:id/engagements`                    | `workforce.read` (+ visible Person)                     | Nested assignments and derived `phase`; `includeCancelled`                                                                                                                                |
| `POST /people/:id/engagements`                   | `workforce.manage` Org (+ `read_minors` if protected)   | Idempotency-Key; same-kind overlap → `409 POSSIBLE_DUPLICATE` until `concurrentJustification`                                                                                             |
| `GET /engagements/:id`, `PATCH /engagements/:id` | read: `workforce.read`; correct: `workforce.manage` Org | Correction: `{version, startDate?, endDate?, employmentCategory?, concurrentJustification?, reason}`; containment enforced; a date change that still overlaps needs a fresh justification |
| `POST /engagements/:id/end`, `/cancel`           | `workforce.manage` Org                                  | End cascades to running assignments (`endedAssignmentIds`); cancel refused once an assignment has started                                                                                 |
| `GET /assignments`                               | `workforce.read`                                        | `programId`, `positionId`, `workLocationId`, `kind`, `phase`, `sort` (`startDate`, `person`, `program`), `order`, `page`, `pageSize` ≤ 100                                                |
| `POST /engagements/:id/assignments`              | `assignments.manage` Org                                | Idempotency-Key; exact duplicate → `409 POSSIBLE_DUPLICATE` until `duplicateJustification`                                                                                                |
| `GET /assignments/:id`, `PATCH /assignments/:id` | read: `workforce.read`; change: `assignments.manage`    | A program change is a transfer (both programs must be covered)                                                                                                                            |
| `POST /assignments/:id/end`, `/cancel`           | `assignments.manage` Org                                | `{version, endDate, endReasonCategory, reason}` / `{version, reason}`                                                                                                                     |

The Person profile includes `engagements[]` with their assignments, and the history includes
engagement and assignment revisions (tier 1). Age-protected Persons' work stays hidden without
`workforce.read_minors` (`404`, excluded from lists before counting). Every mutation follows
the lock order access lock → session and grants → Person → engagement → assignments, and the
database enforces containment, immutability and no deletion on any path.

## Account links (Batch 2.5)

An account (`users`) and a Person are linked explicitly, at most one to one
(`users.person_id`, unique). Details, rules and tests:
[`phase-2/BATCH-2.5-NOTES.md`](phase-2/BATCH-2.5-NOTES.md).

| Method and route                           | Requirement                                                                                                  | Notes                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /people/:id/account-link/suggestions` | `workforce.manage` + `users.read` Org; Person visible                                                        | Exact email matches only (personal emails need `read_protected` Org); unlinked, not deactivated                                                                                                 |
| `POST /people/:id/account-link`            | `workforce.manage` + `users.manage` + `workforce.read_protected` Org (B13-1); account control; not one's own | `{userId, personVersion, userVersion, reason}`; exclusive access lock; both versions bumped. B13-8: ends the account's sessions and stops an untrusted password; response `security` says which |
| `POST /people/:id/account-link/remove`     | Same                                                                                                         | `{personVersion, userVersion, reason}`; revokes identity-dependent grants (`ACCOUNT_UNLINKED`)                                                                                                  |
| `GET /me/person`                           | `workforce.read` covering the caller's linked Person (SELF or wider)                                         | Own tier-1 profile, engagements and assignments; `404` if unlinked                                                                                                                              |
| `GET /me/person/protected-details`         | `workforce.read_protected` covering it                                                                       | Own tier-2 data; audited (B13-1, P31; no values)                                                                                                                                                |
| `GET /me/assignments`                      | `workforce.read` covering it                                                                                 | Own current and upcoming assignments with their engagement                                                                                                                                      |

The profile (`GET /people/:id`) reports `account: {hasAccount}` to every reader and the
account's id, display name and status only to `users.read` organization-wide holders; the
directory reports `hasAccount` and filters on it. Age protection never hides a Person's own
record from themselves, and nothing else.

## Supervision and program oversight (Batch 2.7)

Who supervises whom, and who coordinates or supervises a program, as effective-dated records
that **confer no access** (P21, P33, P41, P45). Details, rules and tests:
[`phase-2/BATCH-2.7-NOTES.md`](phase-2/BATCH-2.7-NOTES.md).

| Method and route                                  | Requirement                                                        | Notes                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `GET`/`POST /assignments/:id/supervision`         | `workforce.read` / `assignments.manage` covering the assignment    | Assignment supervision; same-program mutual supervision refused (P41) |
| `GET`/`POST /people/:id/supervision`              | `workforce.read` / `assignments.manage` organization-wide          | General supervision; overlapping cycles refused (P41)                 |
| `POST /supervision/:id/end`, `/cancel`            | As creation                                                        | Never extended; cancelled rows kept                                   |
| `GET`/`POST /organization/programs/:id/oversight` | `organization.read` or `workforce.read` / `assignments.manage` Org | COORDINATOR or SUPERVISOR designations (informational)                |
| `POST /oversight/:id/end`, `/cancel`              | `assignments.manage` organization-wide                             | As above                                                              |

Nobody records, ends or cancels a relationship or designation involving their own linked
Person (`403`, audited). Supervisors and designated Persons must be ACTIVE with a current
engagement (P33). Ending or cancelling an assignment ends or cancels its supervision in the
same transaction; a Person with open relationships cannot be deactivated.

## Program and supervisor scopes (Batch 2.8)

From Batch 2.8, `workforce.read`, `workforce.read_minors`, `workforce.read_protected` and
`assignments.manage` may be held at PROGRAM or ASSIGNED_PEOPLE scope (decisions P40, P22).
Details, rules and tests: [`phase-2/BATCH-2.8-NOTES.md`](phase-2/BATCH-2.8-NOTES.md).

- **Reads** are narrowed to covered assignments everywhere: directory (rows, totals, search and
  summaries), profile (engagements shown only through covered assignments), engagements,
  assignment list and detail (`primarySupervisor`), supervision (assignment supervision of
  covered assignments; an anchor's own general relationships), oversight (programs the reader
  covers) and history (Person, work contacts and covered work only; assignment and assignment
  supervision revisions only in the assignment's current program context, and a transfer's
  reason withheld: Batch 2.8 review Q1, Q2). Supervisors and designated Persons are named only
  when the reader covers them (or they are the reader's own Person), and supervision that ended
  before the assignment's latest transfer is hidden (review R1, R7). Cancelled records stay
  organization-only.
- **Age protection:** an age-protected Person needs `read_minors` covering them as well.
- **Protected details:** readable with `read_protected` covering the Person (audited); writes
  stay organization-wide.
- **Changes:** assignments (create, correct, transfer with both programs covered, end, cancel)
  and assignment supervision under PROGRAM scope; reinstating ended work, Persons, engagements,
  general supervision and oversight stay organization-wide.
- Hidden records are `404` exactly like missing ones.
