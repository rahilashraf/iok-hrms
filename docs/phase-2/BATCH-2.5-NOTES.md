# Phase 2, Batch 2.5 — Implementation Notes

Scope: the account-linking backend (authorized 2026-11-04): migrations, contracts, the link
service, suggestions, SELF coverage of the linked Person, own-record endpoints, User and Person
detail integration, tests and documentation. No frontend pages. Design: ARCHITECTURE §4.6 and
§4.7, API-CONTRACTS §3–§4, DATA-MODEL §4.4. Module reference:
[`../PEOPLE.md`](../PEOPLE.md#account-links-batch-25).

## The relationship

A **User** is an authentication identity; a **Person** is the personnel identity. They are
separate rows joined by an optional, explicit one-to-one link, `users.person_id`:

- one account links to at most one Person, and one Person to at most one account (unique
  index `users_person_id_key`);
- either may exist without the other; existing Phase 1 accounts are all unlinked;
- linking and unlinking are explicit administrator actions with a reason. Nothing is ever
  matched automatically: no account is created for a Person, no Person for an invitation, and
  no record is shared because an email matches;
- linking changes no role, grant, engagement, assignment or employment state. The account's
  own permissions stay authoritative.

## What was built

- **Migrations** (DATA-MODEL §4.4):
  - `20261108120000_account_unlinked_reason`: `grant_revocation_reason` gains
    `ACCOUNT_UNLINKED`, in its own migration so the value is committed before anything uses
    it. No revocation history is rewritten;
  - `20261108130000_user_person_link`: `users.person_id uuid NULL`, no default, **no
    backfill**; `users_person_id_key` (unique); `users_person_id_fkey` → `persons(id)`
    `ON DELETE RESTRICT ON UPDATE RESTRICT`; and a defence-in-depth trigger,
    `users_person_link_guard`: a new link needs an ACTIVE Person (read `FOR SHARE`) and a
    non-deactivated account, and an account is never re-pointed directly from one Person to
    another (unlink first, so the unlink clean-up always runs). Unlinking is never blocked by
    the database; the API decides who may do it.
- **Contracts** (`@iok/contracts` `account-link.ts`; extensions in `people.ts`, `users.ts`,
  `access.ts`, `audit.ts`): strict link and unlink requests, explicit responses, suggestions,
  own-assignments, `UserDetail.person`, `PersonDetail.account`, `PersonSummary.hasAccount`,
  the `hasAccount` directory filter, the `ACCOUNT_UNLINKED` revocation reason.
- **API** (`apps/api/src/workforce`): `AccountLinkService` + `AccountLinkController`,
  `SelfService` + `SelfController`; `SelfScopeResolver` extended; the session now carries the
  account's `personId`; `PeopleService` and `UsersService` integration.
- **Labels** for the new audit actions and the "Ended by unlinking" grant state in the
  existing web views (no new page).
- **Backup rehearsal** extended to the link column, its index, trigger and enum value.

## Endpoints (`/api/v1`)

| Route                                      | Requirement                                                                        | Notes                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /people/:id/account-link/suggestions` | `workforce.manage` + `users.read` Org; Person visible                              | `{items: [{userId, displayName, email, status, matchedOn}]}`, at most 20; read-only                                             |
| `POST /people/:id/account-link`            | `workforce.manage` + `users.manage` Org; account control; Person visible; not self | `{userId, personVersion, userVersion, reason}` → `{person, user}`                                                               |
| `POST /people/:id/account-link/remove`     | Same                                                                               | `{personVersion, userVersion, reason}` → `{person, user, revokedGrantCount}`. The account is the one linked; never named        |
| `GET /me/person`                           | `workforce.read` covering the caller's linked Person (SELF or wider)               | Tier-1 own profile with engagements and assignments; no age fields; `404` when unlinked                                         |
| `GET /me/person/protected-details`         | `workforce.read_protected` covering it                                             | Own tier-2 data; **not audited**; `404` when unlinked                                                                           |
| `GET /me/assignments`                      | `workforce.read` covering it                                                       | `{items}`: own current and upcoming assignments, each with its engagement (`id, kind, startDate, endDate`); `404` when unlinked |
| `GET /users/:id` (existing)                | Unchanged                                                                          | Adds `person: {id, displayName} \| null`; null unless the caller can read that Person                                           |
| `GET /people/:id` (existing)               | Unchanged                                                                          | Adds `account: {hasAccount, user?: {id, displayName, status}}`; `user` only for `users.read` Org                                |
| `GET /people` (existing)                   | Unchanged                                                                          | Items gain `hasAccount`; filter `hasAccount=true\|false`. No other account data                                                 |
| `POST /people/:id/deactivate` (existing)   | Unchanged                                                                          | `warnings: ['linked_account_active']` when a non-deactivated account is linked; the account is not changed                      |

## Contract reconciliation (for review)

| Item                                                                                    | Contract text                              | Implemented                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Suggestions and own assignments lists                                                   | A bare array                               | `{items: [...]}`, the envelope every list in Phase 2 uses (Batch 2.4 engagements did the same)                                                                                                                                                                                                                                                                                        |
| Link and unlink `person`, `user`                                                        | Unspecified shapes                         | `person: {id, displayName, status, version}`, `user: {id, email, displayName, status, personId, version}`: tier 1 only, with the new versions for the next request                                                                                                                                                                                                                    |
| SELF coverage of `/people/:id`, `/people/:id/*`, `/engagements/:id`, `/assignments/:id` | `Cov(person)` (SELF covers the own Person) | **Decided (IOK, 2026-11-04):** SELF reaches the own Person only through `/me/*` in Batch 2.5. The `/people…`, `/engagements…` and `/assignments…` routes stay organization-scoped (as in 2.3 and 2.4), so own-record history and record ids are not exposed through them. Widening needs a separate decision (additive: the resolver already supports it); recorded in `DECISIONS.md` |
| `/me/assignments` supervisors' names                                                    | Included                                   | Not yet: supervision is Batch 2.7. The response is compatible with adding a `supervisors` field                                                                                                                                                                                                                                                                                       |
| `linked_account_active` warning                                                         | "Linked account active"                    | Raised when the linked account is not DEACTIVATED (ACTIVE or INVITED)                                                                                                                                                                                                                                                                                                                 |

## Link rules (all inside one transaction)

1. **Lock order:** access-control lock **EXCLUSIVE** → the account row (`FOR UPDATE`) → the
   Person row (`FOR UPDATE`) → the Person's current account, if any → that account's
   identity-dependent grants (by id). Person mutations (Batch 2.3) take the access lock SHARED
   first, so no lock-order inversion is possible: everything waits at the access lock.
2. **Re-checked under the lock** (`AccessMutations`): the actor's session and account,
   MFA for the authority actually held, organization-wide `workforce.manage` and
   `users.manage`.
3. **Person visibility:** `workforce.read` organization-wide and, for an age-protected Person,
   `workforce.read_minors`. Hidden and nonexistent Persons are the same `404`, checked before
   anything about the account is revealed.
4. **No self-link:** the account is not the actor's, and the Person is not the one the actor's
   account is linked to (re-read in the transaction). `403`, audited
   `access.escalation_blocked` with `reason: own_account_link`. Owners included.
5. **Account control:** the Phase 1 rule (`AccountControl.assertControls`): the actor must be
   able to grant every role the account holds or is invited with (for a deactivated account,
   the roles it held when deactivated). So only an Owner links or unlinks an Owner, and an
   Admin cannot link Payroll Staff. The P12b exception is unchanged and not widened: it
   applies only to the built-in EMPLOYEE role at SELF scope, so an Admin can link Employees.
6. **States:** the account is INVITED or ACTIVE (never silently activated); the Person is
   ACTIVE (not INACTIVE or MERGED). `409`.
7. **Uniqueness:** the same pair, an account already linked, or a Person already linked:
   `409`. The unique index and the trigger back this up on any path.
8. **Versions:** both must match (`409` if stale); both are bumped. Bumping the account
   version voids pending MFA challenges (Phase 1).
9. **Reason:** required, 1–1,000 characters, redacted before storage.
10. **Writes:** the link, both versions, a tier-1 Person revision (`account_linked`, the
    usual Person snapshot only: no account id or email), and `workforce.account.linked` with
    actor, account, Person, operation and previous/resulting link state. All or nothing.

**Unlink** applies rules 1–5, 8 and 9, then revokes every unrevoked ASSIGNED_PEOPLE grant of
the account (and, defensively, any ASSIGNED_PEOPLE grant anchored to the Person) with
`revocation_reason = ACCOUNT_UNLINKED` and one `access.grant.revoked` event each, clears the
link, bumps both versions, writes the `account_unlinked` revision and
`workforce.account.unlinked` (with the revoked grant ids), atomically. Nothing else changes:
the account stays active with its other grants, sessions and password; the Person keeps its
records; no history is removed. ASSIGNED_PEOPLE scope resolution is still Batch 2.8; the tests
create inert ASSIGNED_PEOPLE grants with SQL fixtures (custom roles grantable at that scope).

## SELF access

- **Identity:** the session lookup reads `users.person_id` with the account on every request
  (`AuthenticatedUser.personId`). `SelfScopeResolver` covers a Person target only when it
  equals that id. No email, name, invitation or contact value is ever used. Unlinked: no
  Person is covered.
- **Permissions decide:** the link grants nothing. `workforce.read` SELF covers the own
  profile and assignments; `workforce.read_protected` SELF covers the own protected details;
  a wider grant (e.g. ORGANIZATION) also covers them. Without the permission: `403`.
- **Age protection:** never hides a Person's own record from themselves (a linked minor sees
  their own profile, protected details and assignments). It still hides every other
  protected Person; the own-record routes can only reach the caller's own Person.
- **No stale identity:** `/me/*` run under the access-control lock SHARED and re-read the
  link, session, MFA and grants in the transaction. An unlink (EXCLUSIVE) either commits
  first, so the read answers `404`, or waits for the read to finish. Tested both ways.
- **Read-only:** no self-editing, contact changes, uploads or verification (Phase 8).
- **Not audited:** reading one's own protected details. Privileged reads of other people's
  protected details stay audited (P31).

## Suggestion privacy

- Exact matches only: an ACTIVE email contact of the Person equal to the account email
  (contacts are stored lower-case; `users.email` is citext, so the comparison is
  case-insensitive). No names, phones, partial emails, display names or similarity.
- Work emails for every authorized caller; personal emails only with
  `workforce.read_protected` organization-wide (the personal value is never returned to a
  caller without it, and its existence is not hinted).
- Only unlinked, non-deactivated accounts; at most 20, work matches first.
- Projection: `userId, displayName, email, status, matchedOn`. Never credentials, MFA state,
  sessions or tokens. A suggestion is not a verified identity match and links nothing.

## Concurrency (tested, `test/account-link-concurrency.int-spec.ts`)

1. Two administrators link one account to two Persons, 2. two accounts to one Person, and 3.
   the same pair twice: exactly one `200`, the rest `409`, one link. 4. An account
   deactivation, 5. a Person deactivation and 6. a role change (the account becoming Owner) in
   progress: the link waits, then fails (`409`, `409`, `403`). 7. The actor's grant revoked
   after authorization: `403`, nothing linked. 8. An unlink waits for an in-flight own-record
   read, and an own-record read waits for an in-flight unlink; the next read is `404`. 9. Unlink
   racing an account edit at the same version: exactly one wins. 10. Unlink while an
   identity-dependent grant is being created: it waits, then revokes both grants; the duplicate
   unlink is `409`; no partial revocation; the unrelated EMPLOYEE grant remains.

## Acceptance and tests

- **A8** (`test/account-link.int-spec.ts`): link via an exact suggestion, own record, unlink,
  `404` after; refusals (self-link, own Person, Owner and Payroll accounts by an Admin,
  deactivated account, inactive and merged Persons, hidden minor and unknown-age Persons,
  double links, stale versions, missing reason, malformed ids, missing permissions, revoked
  session, missing MFA), each without partial change; suggestions and privacy; SELF for a
  linked minor; the link alone grants nothing; deactivation warning; direct SQL refusals.
- **Migrations** (`test/account-link-migration.int-spec.ts`): fresh install and idempotent
  redeploy; upgrade from a populated Batch 2.4 database leaves every account unlinked and
  every account, grant, role, permission, Person and engagement fingerprint unchanged; the new
  enum value is usable afterwards; no drift.
- **Performance** (`test/account-link-performance.int-spec.ts`): 5,000 Persons and accounts,
  half linked, with minors and unknown-age Persons: suggestions, `hasAccount` pages and user
  detail in 12–22 ms locally; `EXPLAIN` uses `users_person_id_key`, `users_email_key` and
  `person_contact_points_person_idx` (no sequential scan of users); hidden Persons excluded
  from totals.
- Existing suites updated only for intended changes: route pins (6 routes), the `hasAccount`
  filter now accepted, `/me/person` and `/me/assignments` now answering `404` (instead of
  `ROUTE_NOT_FOUND`) for an unlinked Employee.

## Not in this batch

Frontend pages (2.6); supervision and supervisors' names (2.7); PROGRAM and ASSIGNED_PEOPLE
scope resolution and the scoped-grant API (2.8); self-editing (Phase 8); merge (2.12). No
automatic matching or linking, registration changes, or account/Person creation from the
other side.
