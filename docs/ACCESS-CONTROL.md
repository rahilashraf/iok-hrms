# IOK-HRMS — Access Control

Status: established in Phase 1 / Batch 4; administered from the web app's Roles & Permissions
and user pages since Batch 8 ([`FRONTEND.md`](FRONTEND.md#administration-batch-8)). The source of truth is
[`packages/contracts/src/permissions.ts`](../packages/contracts/src/permissions.ts). The
database copy is seeded by migrations, and an integration test fails if the two differ. The
tables below were generated from that file.

## Model

| Table              | Purpose                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `permissions`      | The catalogue: stable `resource.action` keys, the scopes each is meaningful at, sensitivity, whether it is delegable, and status (`active` = enforced by an endpoint today; `reserved` = used by a later module).                                                                                |
| `roles`            | Built-in roles (`kind = SYSTEM`, stable `key`) and Owner-defined custom roles (`kind = CUSTOM`, `key` null). `grantable_scopes` lists the scopes a role may be granted at. Custom roles can be deactivated (they keep their grants but confer nothing) and reactivated. Roles are never deleted. |
| `role_permissions` | Which permissions a role contains.                                                                                                                                                                                                                                                               |
| `user_role_grants` | A user holds a role at a scope (`ORGANIZATION`, `SELF`; from Batch 2.8 `PROGRAM` and `ASSIGNED_PEOPLE` with `scope_id`; `DEPARTMENT` refused), from `valid_from`, optionally until `valid_until`. Grants are revoked, never deleted. A user may hold several roles.                              |

Database protections (migration `20261103200000_access_control`):

- **Built-in roles** change only through a reviewed migration that sets
  `iok.allow_system_role_change`.
- **Non-delegable permissions** can belong only to the OWNER role.
- **Deletion:** neither roles nor grants can be deleted.
- **Grant shape:** at most one active grant of a role per user and scope, and scope ids must
  match the scope type.
- **Last active Owner:** a trigger refuses any statement that would leave no active Owner.

## Permission catalogue

| Permission                     | Scopes                             | Sensitivity | Delegable           | Status   | Used by                                                                                                                         |
| ------------------------------ | ---------------------------------- | ----------- | ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `roles.read`                   | Org                                | standard    | yes                 | active   | Access control (Phase 1, Batch 4)                                                                                               |
| `roles.manage`                 | Org                                | restricted  | **no (Owner only)** | active   | Access control (Phase 1, Batch 4)                                                                                               |
| `roles.assign`                 | Org                                | restricted  | yes                 | active   | Access control (Phase 1, Batch 4)                                                                                               |
| `grants.read`                  | Org, Self                          | standard    | yes                 | active   | Access control (Phase 1, Batch 4)                                                                                               |
| `audit.read`                   | Org                                | sensitive   | yes                 | active   | Audit log viewer (Phase 1, Batch 9); see [`AUDIT-LOG.md`](AUDIT-LOG.md)                                                         |
| `users.read`                   | Org, Self                          | standard    | yes                 | active   | User directory (Batch 6)                                                                                                        |
| `users.manage`                 | Org                                | restricted  | yes                 | active   | Invitations and resets (Batch 5); user administration and sessions (Batch 6)                                                    |
| `organization.read`            | Org                                | standard    | yes                 | active   | Organization structure (Phase 2, Batch 2.1); see [`ORGANIZATION.md`](ORGANIZATION.md)                                           |
| `organization.manage`          | Org                                | restricted  | yes                 | active   | Organization structure (Phase 2, Batch 2.1): programs, positions, work locations, display/operating names; never legal identity |
| `organization.manage_identity` | Org                                | restricted  | **no (Owner only)** | active   | Protected legal names of the organization and legal employer (Phase 2, Batch 2.1)                                               |
| `settings.read`                | Org                                | standard    | yes                 | reserved | System settings (later phase)                                                                                                   |
| `settings.manage`              | Org                                | restricted  | **no (Owner only)** | reserved | System settings (later phase)                                                                                                   |
| `workforce.read`               | Org, Dept, Program, Assigned, Self | sensitive   | yes                 | active   | People directory, profiles, history (Phase 2, Batch 2.3); only Org covers Persons until 2.5 (Self) and 2.8 (Program, Assigned)  |
| `workforce.manage`             | **Org only** (P32)                 | sensitive   | yes                 | active   | Create and change people (Phase 2, Batch 2.3); see [`PEOPLE.md`](PEOPLE.md)                                                     |
| `workforce.read_protected`     | Org, Program, Assigned, Self       | restricted  | yes                 | active   | Tier 2: date of birth, age verification, personal and emergency contacts (Phase 2, Batch 2.3); reads audited                    |
| `workforce.read_minors`        | Org, Program, Assigned             | sensitive   | yes                 | active   | Tier 3: Persons who are minors or of unknown age (Phase 2, Batch 2.3); also needed to reclassify age                            |
| `assignments.manage`           | Org, Dept, Program                 | standard    | yes                 | active   | Create, correct, transfer, end and cancel assignments (Phase 2, Batch 2.4); only Org covers assignments until 2.8 (Program)     |
| `documents.read`               | Org, Program, Assigned, Self       | sensitive   | yes                 | active   | Workforce documents and qualifications (Phase 2, Batch 2.10); Self only through `/me/documents` in `VISIBLE` categories         |
| `documents.read_restricted`    | **Org only**                       | restricted  | yes                 | active   | Restricted document categories (Phase 2, Batch 2.10; P23); never through Program, Assigned or Self                              |
| `documents.manage`             | Org, Program                       | sensitive   | yes                 | active   | Upload documents and versions, archive, record qualifications (Phase 2, Batch 2.10)                                             |
| `documents.verify`             | Org, Program                       | sensitive   | yes                 | active   | Verify, reject or revoke document versions and qualifications; never one's own (Phase 2, Batch 2.10)                            |
| `schedules.read`               | Org, Dept, Program, Assigned, Self | standard    | yes                 | reserved | Scheduling (Phase 3)                                                                                                            |
| `schedules.manage`             | Org, Dept, Program                 | standard    | yes                 | reserved | Scheduling (Phase 3)                                                                                                            |
| `attendance.read`              | Org, Dept, Program, Assigned, Self | standard    | yes                 | reserved | Attendance (Phase 4)                                                                                                            |
| `attendance.manage`            | Org, Dept, Program, Assigned       | standard    | yes                 | reserved | Attendance (Phase 4)                                                                                                            |
| `attendance.approve`           | Org, Dept, Program, Assigned       | sensitive   | yes                 | reserved | Attendance (Phase 4)                                                                                                            |
| `kiosks.manage`                | Org                                | restricted  | yes                 | reserved | Attendance (Phase 4)                                                                                                            |
| `volunteers.read`              | Org, Dept, Program, Assigned, Self | sensitive   | yes                 | reserved | Volunteers (Phase 5)                                                                                                            |
| `volunteers.manage`            | Org, Dept, Program, Assigned       | sensitive   | yes                 | reserved | Volunteers (Phase 5)                                                                                                            |
| `volunteers.approve`           | Org, Dept, Program, Assigned       | sensitive   | yes                 | reserved | Volunteers (Phase 5)                                                                                                            |
| `compensation.read`            | Org, Self                          | restricted  | yes                 | reserved | Compensation (Phase 6)                                                                                                          |
| `compensation.propose`         | Org                                | restricted  | yes                 | reserved | Compensation (Phase 6)                                                                                                          |
| `compensation.approve`         | Org                                | restricted  | yes                 | reserved | Compensation (Phase 6)                                                                                                          |
| `payroll.prepare`              | Org                                | restricted  | yes                 | reserved | Payroll (Phase 6)                                                                                                               |
| `payroll.approve`              | Org                                | restricted  | yes                 | reserved | Payroll (Phase 6)                                                                                                               |
| `leave.request`                | Self                               | standard    | yes                 | reserved | Leave (Phase 8)                                                                                                                 |
| `leave.read`                   | Org, Dept, Program, Assigned, Self | sensitive   | yes                 | reserved | Leave (Phase 8)                                                                                                                 |
| `leave.approve`                | Org, Dept, Program, Assigned       | sensitive   | yes                 | reserved | Leave (Phase 8)                                                                                                                 |
| `reports.read`                 | Org, Dept, Program                 | sensitive   | yes                 | reserved | Reports (Phase 9)                                                                                                               |

## Built-in roles

Built-in roles are immutable through the API. Owners tailor access with custom roles.

| Role                                | Granted at | Permissions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner** (`OWNER`)                 | Org        | Every organisation-level permission (38 of the 39; only the SELF-only `leave.request` is not held), including the non-delegable `organization.manage_identity`                                                                                                                                                                                                                                                                                                                                    |
| **Administrator** (`ADMIN`)         | Org        | `roles.read`, `roles.assign`, `grants.read`, `users.read`, `users.manage`, `organization.read`, `organization.manage`, `settings.read`, `workforce.read`, `workforce.manage`, `assignments.manage`, `documents.read`, `documents.manage` (non-restricted, P12c), `schedules.read`, `schedules.manage`, `attendance.read`, `attendance.manage`, `attendance.approve`, `kiosks.manage`, `volunteers.read`, `volunteers.manage`, `volunteers.approve`, `leave.read`, `leave.approve`, `reports.read` |
| **Employee** (`EMPLOYEE`)           | Self       | `grants.read`, `users.read`, `workforce.read`, `workforce.read_protected`, `documents.read` (own, `VISIBLE` categories), `schedules.read`, `attendance.read`, `volunteers.read`, `leave.request`, `leave.read`                                                                                                                                                                                                                                                                                    |
| **Payroll Staff** (`PAYROLL_STAFF`) | Org        | `workforce.read`, `compensation.read`, `compensation.propose`, `payroll.prepare`                                                                                                                                                                                                                                                                                                                                                                                                                  |

Deliberate exclusions:

- **Administrator** cannot define roles (`roles.manage` is Owner-only and non-delegable), view
  the audit log (decision Q3), change system settings, or see or approve pay.
- **Administrator** manages ordinary organization structure (`organization.read`,
  `organization.manage`, decision P12a) but can never change protected legal identity:
  `organization.manage_identity` is non-delegable, so only OWNER can hold it.
- **Administrator** and **Payroll Staff** hold `workforce.read` (and Admin `workforce.manage`)
  but neither `workforce.read_protected` nor `workforce.read_minors` (decision P12): they see
  tier-1 data of adult Persons only. Protected details and age-protected Persons need a custom
  role (for example the documented HR Officer or Safeguarding Officer roles), granted by an
  Owner.
- **Employee** holds `workforce.read_protected` at SELF (decision P12b): one's own protected
  details, effective from the Batch 2.5 account link. An Admin may still grant or invite the
  Employee role without holding that permission: the single, approved delegation exception
  below.
- **Payroll Staff** has no approval permission (decision Q5, least privilege).
- **Self-approval:** approvals are additionally protected at run time, so no one approves their
  own work, whatever their roles (see below).

## How a request is authorised

1. The global guard authenticates the session (Batch 3), then checks CSRF.
2. It enforces the route's **declared requirement**. Every authenticated route must declare one:
   - `@RequirePermissions('a', 'b')`: **all** listed permissions, held at a scope covering the
     whole organisation (logical AND);
   - `@RequirePermissionsForResource('a')`: the permission held at _some_ evaluable scope.
     The handler **must** then call `authz.assert(auth, 'a', target)` with the concrete
     resource;
   - `@RequireAnyPermission('a', 'b')` (Phase 2, Batch 2.1): **at least one** listed
     permission at some evaluable scope (logical OR). Only for minimal reference data that
     several modules' forms need (`GET /organization/reference`); every listed permission
     must be ACTIVE (pinned by the route-protection test);
   - `@SelfService()`: any signed-in user, acting on their own account only (sign-out, own
     sessions, own effective access).

   A route with no declaration is refused (`403`): a session alone grants nothing. A test
   pins the declared requirement of every route.

3. A user's **effective grants** are read in one SQL statement per request (cached for that
   request only). Only these count:
   - grants that are unrevoked and currently valid;
   - grants of an _active_ role, at a scope that role may be granted at;
   - permissions _allowed at that scope_.

   Role and grant changes therefore apply **from the next request**, without signing out.

4. A grant authorises a target only if its scope's **resolver** covers it:

   | Scope                         | Behaviour                                                                                                                                                                                                             |
   | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `ORGANIZATION`                | Covers every resource (IOK is one organisation).                                                                                                                                                                      |
   | `SELF`                        | Covers only the actor's own user account and (Batch 2.5) their own linked Person, through `/me/*` only.                                                                                                               |
   | `PROGRAM` (Batch 2.8)         | `scope_id` = an ACTIVE program. Covers that program, Persons with a current or upcoming ACTIVE assignment in it, and those assignments only (P22: nothing after the inclusive end date).                              |
   | `ASSIGNED_PEOPLE` (Batch 2.8) | `scope_id` = the grantee's own live, ACTIVE linked Person. Covers what that Person supervises now: the supervised assignment, or (general supervision, P40) the Person and all their current or upcoming assignments. |
   | `DEPARTMENT`                  | **Inert (decision P35): no resolver, covers nothing**, and cannot be granted (API `400`, database trigger).                                                                                                           |

   Unit-scope resolvers decide from the target's scope facts, loaded once per check in one SQL
   statement; lists use parameterized SQL predicates that must agree with them (parity test).
   Program oversight designations and supervision without a grant confer nothing.

5. Failures return the standard `403 FORBIDDEN` problem. Denials are audited as
   `access.denied`, throttled to once per actor and route per 5 minutes.

## Declaring permissions in future modules

```ts
@Get('people')
@RequirePermissions('workforce.read')            // organisation-wide list
list() { … }

@Get('people/:personId')
@RequirePermissionsForResource('workforce.read') // org, department, program, self…
async get(@CurrentAuth() auth: AuthContext, @ValidatedParams(schema) p: Params) {
  await this.authz.assert(auth, 'workforce.read', { type: 'person', personId: p.personId });
  …
}
```

- **New permissions** are added to `permissions.ts` _and_ in a migration (the catalogue test
  enforces both).
- **Lists:** filter queries by the caller's grants (organisation: everything; department: that
  department; self: own rows). Never fetch everything and filter in memory.
- **Approvals:** also call `assertNotSelfApproval({ approverUserId, involvedUserIds })`.
  Holding `*.approve` is necessary but never sufficient.

## Administration rules (enforced by the API, `/api/v1/access/*`)

- **Custom roles:**
  - Only users holding `roles.manage` (built-in OWNER only) create, change, deactivate or
    reactivate them.
  - They may contain only delegable permissions the actor holds organisation-wide, and every
    permission must be usable at one of the role's scopes.
  - Changes use optimistic concurrency (`version`, `409` when stale).
- **Grants and revocations** (`roles.assign`) follow symmetric delegation rules:
  - never one's own grants;
  - the OWNER role only by an Owner;
  - otherwise only roles whose every permission (at the grant scope) the actor holds
    organisation-wide. Combining roles can therefore never yield more than the actor has.
  - **SELF-only permissions** (e.g. `leave.request`) are the exception: they reach only the
    grantee's own data, so any `roles.assign` holder may delegate them.
- **Grant constraints:** Owner grants cannot be temporary, and roles cannot be granted to
  deactivated accounts.
- **Fresh authority:** every mutation takes one transaction-scoped advisory lock and re-reads
  the actor's authority inside the transaction, so an actor whose access was just revoked
  cannot complete a change.

### The built-in Employee delegation exception (P12b clarification, approved 2026-11-04)

Delegation (granting, revoking, inviting and account control) requires the actor to hold every
permission of the role organization-wide, except SELF-only permissions. There is exactly one
further exception: **`workforce.read_protected` in the built-in EMPLOYEE role at SELF scope**
(`BUILT_IN_SELF_GRANT_EXCEPTIONS`, `apps/api/src/access/delegation.ts`). It is keyed on the
built-in role key (the database ties a role key to `kind = SYSTEM`; built-in roles change only by
migration), so it never applies to a custom role, another built-in role, another scope or a
custom-role definition, and an Admin granting Employees gains no protected access. Self-grants,
Owner delegation, session re-checks and MFA are unchanged.

### Last active Owner

1. **Rules:** only an Owner can remove an Owner, and nobody can remove themselves, so the API
   can never remove the last Owner sequentially.
2. **Concurrency:** two Owners revoking each other at once are serialised by the advisory
   lock. The second finds it is no longer an Owner and is refused.
3. **Database trigger:** refuses any revocation or account deactivation that would leave no
   active Owner, whatever the code path (including Batch 6 deactivation and future emergency
   recovery).

### Invitations and resets

Invitations carry **intended** grants and follow the same delegation rules when created,
revoked and reissued, and are **re-authorised at acceptance** against the inviter's authority
at that moment. Issuing a password reset requires the actor to be able to grant every role the
target holds. Details: [`ACCOUNTS.md`](ACCOUNTS.md).

### Account administration

Editing, deactivating or reactivating an account, administering its sessions or resetting its
password requires **control of the account**: the actor must be able to grant every role it
holds (unrevoked grants, pending invitation roles; for a deactivated account, the roles it held
when deactivated). Deactivation revokes all grants (`revocation_reason = ACCOUNT_DEACTIVATED`);
reactivation restores none. Details: [`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md).

Every access mutation also re-checks, under the lock, that the actor's session and account are
still active, so a sign-out, session revocation or deactivation that commits after the request
was authenticated stops it. It also re-checks MFA assurance against the fresh grants (Batch 6b:
any non-SELF access requires a session that proved the second factor; see [`MFA.md`](MFA.md)).

### Shared mode for organization and workforce changes (Phase 2)

Organization changes (Batch 2.1, and workforce changes from later batches) take the same
advisory lock in **shared** mode and re-read the actor's authority inside the transaction.
They do not block one another, but they never interleave with an access-control mutation,
which takes the lock exclusively: a revocation either commits first (and the change is
refused) or waits until the change commits.

### People: coverage and age protection (Phase 2, Batch 2.3)

- **Coverage.** ORGANIZATION grants cover every Person. From Batch 2.8, PROGRAM and
  ASSIGNED_PEOPLE grants cover Persons as in the table above, and every read is narrowed to the
  covered assignments (engagements, supervision and history included; `PEOPLE.md`). SELF covers
  one's own Person through `/me/*` only: an Employee's directory is empty.
- **Age protection under scopes (Batch 2.8).** An age-protected Person is visible only when
  `workforce.read_minors` covers them too (organization, or the same kind of unit coverage).
- **Age protection.** One SQL function, `person_age_protected(category, date_of_birth, today)`,
  decides whether a Person is age-protected; `today` is the organization's date
  (America/Toronto) computed by the API. Every list, detail, history and mutation uses it,
  through a single visibility predicate applied in SQL before counting and paging.
- **Hidden targets.** A Person the caller may not see (age-protected without
  `workforce.read_minors`) is `404 NOT_FOUND` on every route, exactly like a missing one, and
  never counted. `403` is returned only when the Person is visible but the operation is not
  allowed, or when the route's permission is not held at all (whatever the target).
- **Mutations.** Every Person change runs with the access-control lock in shared mode, re-reads
  the actor's session and grants in the transaction, locks the Person row and re-evaluates
  visibility under that lock. Details: [`PEOPLE.md`](PEOPLE.md).

### Lock order

access-control advisory lock → `users` → `invitations` / `password_reset_tokens` /
`totp_credentials` / `recovery_codes` / `mfa_challenges` → `password_credentials` → `sessions` →
`roles` / `user_role_grants`. Invitation creation,
revocation, reissue and acceptance, password-reset issue, the Owner bootstrap and every user
administration mutation take the access-control lock first. Batch 6 operations that both deactivate a user and touch grants must take
the access-control lock first.

## Audit events

| Action                                              | When                                                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `access.role.created` / `access.role.updated`       | With the added and removed permissions and changed fields                                                                                |
| `access.role.deactivated` / `access.role.activated` | With a required reason                                                                                                                   |
| `access.grant.created` / `access.grant.revoked`     | With role, scope and reason (`viaDeactivation` when ended by a deactivation)                                                             |
| `access.denied`                                     | A request lacking a permission (throttled), or authority revoked mid-operation                                                           |
| `access.escalation_blocked`                         | Self-grant, non-Owner granting Owner, exceeding own permissions, non-delegable permission in a custom role, or modifying a built-in role |
| `access.last_owner_blocked`                         | An attempt that would remove the last active Owner                                                                                       |

State changes and their audit rows commit atomically. Refusals are audited after the rollback,
so they are never lost.

## Deferred

| Item                                                                             | When                       |
| -------------------------------------------------------------------------------- | -------------------------- |
| Department, program and assigned-people scope resolvers, `scope_id` foreign keys | Phase 2 (Batch 2.8)        |
| The SELF → Person link (`users.person_id`) and `GET /me/person*`                 | Phase 2 (Batch 2.5)        |
| Emergency Owner recovery (Owner bootstrap was Batch 5)                           | Later, separately designed |
| Settings                                                                         | Later phase                |
| Business approvals using `assertNotSelfApproval`                                 | Phases 4–6 and 8           |

## Account links and SELF (Phase 2, Batch 2.5)

- `users.person_id` links an account to at most one Person (and a Person to at most one
  account). It is set and cleared only by `POST /people/:id/account-link` and
  `…/account-link/remove`: organization-wide `workforce.manage`, `users.manage` and (decision
  B13-1, approved 2026-11-08) `workforce.read_protected`, **account
  control** (the same rule as every other account operation: the actor must be able to grant
  every role the account holds), never on one's own account or own Person (audited
  `access.escalation_blocked`, `own_account_link`), under the access-control lock held
  **exclusively**. See [`phase-2/BATCH-2.5-NOTES.md`](phase-2/BATCH-2.5-NOTES.md). Because a
  link decides whose protected details and self-visible documents an account reads through
  `/me`, only someone already allowed to read protected details organization-wide (an Owner, or
  an HR Officer custom role) may make or remove one; ordinary Administrators cannot (security
  finding H1, closed in Batch 2.13). Successful `/me/person/protected-details` reads are audited
  (`workforce.person.protected_viewed`, `view: self_protected_details`, no values).
- **Recovering a linked account (decision B13-6, approved 2026-11-08).** For an account linked to
  a Person, password reset, MFA reset, reactivation, invitation reissue and a new invitation for
  its email (which would reuse the pending account) also require
  organization-wide `workforce.read_protected` (`AccountControl.assertRecoveryAuthority`). Linking
  revokes pending reset links and expires a pending invitation link. The delivery of recovery links
  is not production-ready for linked accounts (B13-7: verified-channel delivery required;
  `USER-ADMINISTRATION.md`). Each such recovery must record how identity was verified (B13-7,
  enforced).
- **Linking and pre-link credentials (decision B13-8, approved 2026-11-08).** Linking ends every
  session of the account and stops a password whose provenance is not trusted (not set through a
  link from someone with organization-wide `workforce.read_protected`). A database CHECK forbids a
  linked account with a usable untrusted password.
- **Permission dependencies (decision B13-4, approved 2026-11-08).** A role holding
  `workforce.manage` must also hold `workforce.read` (`PERMISSION_DEPENDENCIES` in
  `packages/contracts/src/permissions.ts`). Role creation and every role edit are refused (`400`)
  otherwise. A custom role created before the rule confers **no** `workforce.manage` until an
  Owner adds `workforce.read` or removes `workforce.manage`; nothing is added automatically.
  To find such roles before deployment:
  `SELECT r.name FROM roles r JOIN role_permissions m ON m.role_id = r.id AND m.permission_key = 'workforce.manage' WHERE NOT EXISTS (SELECT 1 FROM role_permissions x WHERE x.role_id = r.id AND x.permission_key = 'workforce.read');`
- **SELF** covers the actor's own account (Phase 1) and, from Batch 2.5, the Person their
  account is linked to: `users.person_id`, read with the session on every request and
  re-read inside own-record transactions. Never an email, name or contact match. A link
  grants nothing by itself; the account's SELF (or wider) grants decide what it can read.
  **Decided for Batch 2.5:** SELF reaches the own Person only through `/me/*`; the
  `/people…`, `/engagements…` and `/assignments…` routes stay organization-scoped
  (`DECISIONS.md`).
- Unlinking revokes identity-dependent grants (ASSIGNED_PEOPLE) with the revocation reason
  `ACCOUNT_UNLINKED`, in the same transaction. Other grants are untouched. From Batch 2.8 the
  database refuses to unlink while such a grant is unrevoked, and a revoked grant is never
  revived, so relinking restores nothing.
- Deactivating (or merging) a Person is refused (`409`, and by a database trigger) while an
  unrevoked, unexpired ASSIGNED_PEOPLE grant is anchored to them. Nothing is revoked
  automatically: an account administrator revokes the grant first (Phase 1 account-control
  rules apply), so reactivation restores nothing (Batch 2.8 review Q3).

## Scoped grants (Phase 2, Batch 2.8)

- `POST /access/grants` accepts `ORGANIZATION`, `SELF`, `PROGRAM` (with `scopeId`, an ACTIVE
  program) and `ASSIGNED_PEOPLE` (the anchor is derived from the grantee's own live link; a
  different `scopeId` is `400`, an unlinked account `409`). `DEPARTMENT` is `400`.
- Unchanged: organization-wide `roles.assign`, the delegation rules (the actor must hold every
  permission of the role, effective at the grant scope, organization-wide), no self-grants,
  account control, last-Owner protection, audit, revocation. MFA is required for any non-SELF
  grant.
- Custom roles may list `PROGRAM` and `ASSIGNED_PEOPLE` in `grantableScopes`; a permission is
  effective only at scopes it allows, so organization-only permissions never apply at a unit
  scope. Invitations still offer only `ORGANIZATION` and `SELF` (decision P11).
- `user_role_grants_scope_ref` (database) enforces the same anchors on every path; program
  deactivation is refused while an unrevoked PROGRAM grant names the program.
- `/access/me` and the user grant list carry `scopeLabel` (program name, or "People they
  supervise"). The recommended custom roles are documented, not seeded (decision P24).
- The P12b exception (built-in EMPLOYEE at SELF may carry `workforce.read_protected`) is
  unchanged; it is what lets an Admin link and unlink Employee accounts.
- **Administration UI (Batch 2.9).** The grant dialog offers PROGRAM (active-program picker)
  and ASSIGNED_PEOPLE ("People they supervise", only for an account whose linked Person the
  administrator can see); the role editor shows and preserves every grantable scope and saves
  only changed fields, which removes the Batch 2.8 limitation that saving a role dropped its
  unit scopes.

## Documents and qualifications (Phase 2, Batch 2.10)

- **Permissions:** `documents.read` (Org, Program, Assigned, Self), `documents.read_restricted`
  (Org), `documents.manage` (Org, Program), `documents.verify` (Org, Program). OWNER holds all
  four; ADMIN `documents.read` and `documents.manage` (P12c); EMPLOYEE `documents.read` (SELF,
  through `/me/documents` only, `VISIBLE` categories). The built-in EMPLOYEE/SELF delegation
  exception covers `documents.read` too.
- **Coverage** is decided in SQL (`apps/api/src/documents/document-access.ts`): restricted
  categories only organization-wide with `documents.read_restricted`; program and supervisor
  scopes see assignment-linked documents through the assignment (transfer-protected) and
  person-level documents only for `programVisible` categories; age protection applies.
- **Separation of duties:** never the uploader, the Person, the qualification's creator or the
  decided version's author (`access.escalation_blocked`, `self_verification`).
- Details: `docs/phase-2/BATCH-2.10-NOTES.md`.

## Workforce pages (Phase 2, Batch 2.6)

The workforce navigation and controls follow effective permissions only (never role names):
the directory and assignment list need organization-wide `workforce.read`; My Record any
`workforce.read` (the `/me/*` routes decide); management controls need the matching
organization-wide permission (`workforce.manage`, `assignments.manage`, `workforce.read_protected`,
`workforce.read_minors`, `users.read`/`users.manage` and `workforce.read_protected` for links). Hiding a control is a
convenience: the API authorizes every request. See
[`phase-2/BATCH-2.6-NOTES.md`](phase-2/BATCH-2.6-NOTES.md).
