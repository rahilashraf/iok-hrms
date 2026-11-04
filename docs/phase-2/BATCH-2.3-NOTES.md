# Phase 2, Batch 2.3 — Implementation Notes

Scope: the Person core backend (authorized 2026-11-04): database, contracts, authorization,
integration tests and documentation. No frontend pages. The module reference is
[`../PEOPLE.md`](../PEOPLE.md).

## What was built

- **Migration** `20261106120000_person_core`:
  - tables `persons`, `person_protected_details`, `person_contact_points`,
    `person_emergency_contacts`, `person_duplicate_reviews`, `workforce_revisions` and their
    enums;
  - CHECK constraints (names, merge state, verification pairing, contact formats, archive
    state, rule identifiers, revision shape), a partial unique index (one active primary per
    Person, kind and purpose), foreign keys `ON DELETE RESTRICT`;
  - triggers: no delete or truncate of people records; append-only revisions and duplicate
    reviews; the age category changes only through reclassification; a contact's kind,
    purpose and owner never change; archived rows are frozen; no future date of birth;
  - `person_age_protected(category, date_of_birth, today)`, the single age predicate, and
    `person_display_name(…)` with a sort index;
  - catalogue: `workforce.read` and `workforce.manage` ACTIVE (`manage` narrowed to
    ORGANIZATION, P32); new `workforce.read_protected` and `workforce.read_minors` (ACTIVE);
    OWNER gains both new keys; EMPLOYEE gains `workforce.read_protected` (SELF) in
    `20261106130000_employee_self_protected_details`. ADMIN and PAYROLL_STAFF are unchanged.
- **Contracts** (`@iok/contracts` `people.ts`): strict tiered request and response schemas,
  normalization (email, E.164 phone), tier-2 and excluded field lists, `POSSIBLE_DUPLICATE`
  problem extension.
- **API** (`apps/api/src/workforce`): `PeopleService` and `PeopleController` (16 routes), the
  duplicate-confirmation token, the name key and the TypeScript mirror of the age predicate.
- **Labels** for the new audit actions and the `workforce` audit area in the existing audit
  viewer (no new page).
- **Backup rehearsal** extended to the new tables, triggers and age function.

## Contract reconciliation (staged, not fabricated)

| Contract item (API-CONTRACTS §3)                                                | Batch 2.3                                                                                                                                    | Arrives with |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Directory filters `programId`, `positionId`, `workLocationId`, `engagementKind` | Rejected with `400` (strict query), never silently ignored                                                                                   | 2.4          |
| Directory filter `supervisedByMe`                                               | Rejected (`400`)                                                                                                                             | 2.7          |
| Directory filter and field `hasAccount`; profile `account`                      | Rejected / omitted                                                                                                                           | 2.5          |
| Directory `assignments[]`; profile `engagements[]`, `assignments[]`             | Omitted (no such data yet)                                                                                                                   | 2.4          |
| Deactivation `409` with current or upcoming engagements                         | No engagements exist; Batch 2.4 must add this guard to `setStatus` (and a DB trigger)                                                        | 2.4          |
| `warnings: ['linked_account_active']`                                           | Always `[]`                                                                                                                                  | 2.5          |
| `GET /me/person`, `GET /me/person/protected-details`                            | **Not registered**: they need `users.person_id`. No email or name matching is used as a substitute                                           | 2.5          |
| Duplicate rules "personal email or phone", "date of birth and family name"      | Not applicable at creation (creation takes no personal contacts or date of birth). The duplicate-review page (2.12) may add them             | 2.12         |
| `POST /people` `201 {person}`                                                   | `{id, person}`; `person` is `null` when the new Person is age-protected and the creator cannot see it (no names echoed or stored for replay) | —            |
| Duplicate confirmation "with a justification"                                   | `duplicateConfirmationReason` added next to the token (required together)                                                                    | —            |
| Protected-details response "new effective age status"                           | `effectiveAge {ageCategory, ageProtected, ageConflict}` (tier 2 only)                                                                        | —            |
| `GET /people/:id/protected-details` requirement `read_protected` Cov(person)    | The Person must also be visible (`workforce.read` + age predicate); otherwise `404`                                                          | —            |
| `GET /organization/reference` "Any" incl. `workforce.read`                      | Unchanged (`organization.read` only): no Batch 2.3 consumer; revisit with the 2.6 frontend                                                   | 2.6          |

Refinement of the data model: `workforce_revisions.subject_age_protected` (not in the proposal)
keeps revisions written while a Person was age-protected hidden from readers without
`workforce.read_minors` after a later reclassification (acceptance criterion F).

## P12b and the delegation rule (resolved: approved clarification, 2026-11-04)

**Conflict found.** P12b (EMPLOYEE gains `workforce.read_protected` at SELF), P12 (ADMIN must not
hold it) and the Phase 1 delegation rule (the actor must hold every non-SELF-only permission of a
role organization-wide) together stopped Admins from granting or inviting Employees: 11 Phase 1
tests failed when the membership was first added.

**Resolution approved by IOK:** a narrowly scoped exception, implemented as
`BUILT_IN_SELF_GRANT_EXCEPTIONS = { EMPLOYEE: ['workforce.read_protected'] }` in
`apps/api/src/access/delegation.ts`, used by the shared `checkDelegation` (direct grants and
revocations, invitation creation and acceptance, account control):

- only the **built-in** EMPLOYEE role (by its key; the database ties a key to `kind = SYSTEM`, and
  built-in roles change only by a reviewed migration), only at **SELF** scope, only for a
  permission the code-defined EMPLOYEE role contains and that is listed in the exception;
- custom roles (including copies of the Employee role), other built-in roles, other scopes and
  custom-role definitions (`assertCanDefine`) are unaffected;
- self-grants, Owner-only delegation, session and MFA re-checks and built-in-role integrity are
  unchanged.

The membership is added by its own migration, `20261106130000_employee_self_protected_details`,
through the protected built-in-role mechanism (`iok.allow_system_role_change`). ADMIN and
PAYROLL_STAFF do not hold the permission. It has no effect until Batch 2.5 links accounts to
Persons; no linking or `/me/person*` endpoint exists in this batch.

**Regression tests:** `src/access/delegation.spec.ts` (unit: the exact exception, other scopes,
custom roles, other built-in roles, an altered Employee role, organization-wide rules, self-grant,
Owner) and `test/employee-delegation.int-spec.ts` (API: Admin grants, invites and administers
Employees; no wider scope or PROGRAM scope; custom SELF and organization roles refused for
grants and invitations; Admins cannot define roles; the built-in role cannot be altered; Admin
gains no protected access; the Employee cannot reach another Person's protected data; no
`/me/person`). The Phase 1 delegation suites pass unchanged.

## Security acceptance (Batch 2.3)

| Criterion                                                              | Evidence                                                                                                                      |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A. Admin cannot retrieve a minor or unknown-age Person                 | `people.int-spec.ts` (directory, detail, history, mutations → `404`; totals exclude them)                                     |
| B. Admin cannot retrieve date of birth, personal or emergency contacts | Protected route `403`; tier-1 responses scanned; contract tier test                                                           |
| C. Payroll Staff gets no protected details through any route           | Payroll on every people route (`403`/`404`), tier-1 responses only                                                            |
| D. Totals, search and paging reveal no hidden Person                   | Directory test (totals, page beyond, search by a hidden name)                                                                 |
| E. Age classification cannot be downgraded by an unrelated update      | Contract (no `ageCategory` on PATCH), DB trigger, DOB rules need `read_minors`                                                |
| F. Historical protected information stays protected                    | History tests: removed date of birth stays in protected snapshots only; protected-era revisions hidden after reclassification |
| G. Duplicate detection never reveals unauthorized candidates           | `hiddenCandidates` without ids, names or token                                                                                |
| H. Privileged mutations use current grants and session                 | `people-concurrency.int-spec.ts`: revocation and session end mid-request; exclusive-lock wait                                 |
| I. Account and Person stay independent                                 | No `users.person_id`; no `/me/person`; Persons created without accounts                                                       |
| J. Existing features keep working                                      | Full integration (Phase 1, 2.1), web unit and Playwright suites                                                               |

## Not in this batch

Engagements, assignments, the account link, supervision, program-scoped management, scheduling,
attendance, kiosks, volunteer hours, documents, qualifications, payroll, QuickBooks, self-service
edits, Person merging, any frontend page, deployment, and any real personnel data.
