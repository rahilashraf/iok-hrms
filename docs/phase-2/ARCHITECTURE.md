# Phase 2 Architecture and Design — Organization & Workforce

Status: **proposal for review.** Labels are explained in [`README.md`](README.md):

- **[Confirmed]**, **[Existing]** and **[Proposal]** mark where each statement comes from.
- **[Decision Pn]** refers to an open decision in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md).

Companion documents:

- [`DATA-MODEL.md`](DATA-MODEL.md): tables and constraints;
- [`API-CONTRACTS.md`](API-CONTRACTS.md): endpoints;
- [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md): access.

## 1. Phase 1 audit: what Phase 2 extends and must preserve

### 1.1 Guarantees that must not change [Existing]

| Guarantee                                                                                                                                 | Where                                                  | Phase 2 obligation                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deny by default: every route declares a requirement; a pinned test lists them                                                             | `access-decorators.ts`, `route-protection.int-spec.ts` | Every new route declares one; the pinned list is extended, never loosened                                                                                                                |
| Effective grants read fresh per request (one SQL statement); revocation applies from the next request                                     | `AuthorizationService.loadGrants`                      | Unchanged; scope coverage also reads fresh data per request                                                                                                                              |
| Scopes without a resolver cover nothing (fail closed)                                                                                     | `AuthorizationService.resolverFor`                     | New resolvers are added; unknown scopes still cover nothing                                                                                                                              |
| Delegation: no self-grants; only an Owner grants Owner; a role is granted only if every permission is held by the actor organization-wide | `delegation.ts`                                        | **Unchanged.** Scoped grants are also issued only by organization-wide `roles.assign` holders (see [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md#6-delegation-and-escalation)) |
| Account control: administering an account requires being able to grant every role it holds                                                | `account-control.ts`                                   | Reused for linking and unlinking a Person and an account                                                                                                                                 |
| Last active Owner protected by API rules, an advisory lock and a database trigger                                                         | migration `20261103200000_access_control`              | Untouched                                                                                                                                                                                |
| Built-in roles immutable through the API; changed only by a reviewed migration                                                            | trigger + `iok.allow_system_role_change`               | Any built-in role change is an explicit, separately approved migration                                                                                                                   |
| MFA is required for any non-SELF grant                                                                                                    | `mfa-policy.ts`                                        | **Automatic consequence:** anyone given a department, program or supervisor scope must enroll Google Authenticator                                                                       |
| Append-only audit log; redacted details; no secrets                                                                                       | `audit_events` triggers, `AuditService`                | New actions are catalogued for the viewer (`audit-actions.spec.ts` forces this). No personal values go into `details`, only field names                                                  |
| Optimistic concurrency (`version`, `409`) and the access-control advisory lock                                                            | `AccessMutations`                                      | Reused, with a documented lock order for workforce tables                                                                                                                                |
| Web forwarder: allowlisted methods and headers, `no-store`, 1 MB body limit                                                               | `apps/web/src/lib/server/forward.ts`                   | Document uploads need a route-specific body limit and an allowlisted `Content-Disposition` response header (Batch 2.9)                                                                   |
| Synthetic data only; no secrets in Git                                                                                                    | gitleaks in CI                                         | Unchanged; all fixtures synthetic                                                                                                                                                        |

### 1.2 Structures Phase 2 must extend [Existing → Proposal]

| Structure                                                           | Today                                                                       | Phase 2 change                                                                                                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope_type` enum                                                   | Already has `DEPARTMENT`, `PROGRAM`, `ASSIGNED_PEOPLE`                      | No enum change                                                                                                                                     |
| `ACTIVE_SCOPE_TYPES` and `activeScopeTypeSchema` (`@iok/contracts`) | `ORGANIZATION`, `SELF`                                                      | Gains the three unit scopes in Batch 2.7 only, when their resolvers exist                                                                          |
| `ResourceTarget` union                                              | `organization`, `user`, `department`, `program`, `person`                   | Adds `engagement`, `assignment` and `document` targets. A target carries only its id; the resolver loads its facts                                 |
| `ScopeResolver` interface                                           | `covers(grant, target, actor)`                                              | Adds `listPredicate(grant, subject)`, returning a SQL fragment for list filtering (§6.3)                                                           |
| `SelfScopeResolver`                                                 | Covers the actor's user account                                             | Also covers the actor's linked Person and that Person's records                                                                                    |
| `user_role_grants.scope_id`                                         | No foreign key (tables did not exist); CHECK: unit scopes carry an id       | Insert/update trigger validates that the id references an existing row of the right kind (§6.4). Still no FK, because the reference is polymorphic |
| `users`                                                             | No `person_id`                                                              | `person_id uuid NULL UNIQUE REFERENCES persons(id)` (§3.6)                                                                                         |
| `grant_revocation_reason` enum                                      | `REVOKED`, `ACCOUNT_DEACTIVATED`                                            | Adds `ACCOUNT_UNLINKED` (ASSIGNED_PEOPLE grants end when the account's Person link is removed)                                                     |
| `invitation_roles`                                                  | Primary key `(invitation, role, scope_type)`; no scope id                   | **Unchanged in Phase 2** [Decision P11]: invitations stay at ORGANIZATION/SELF; scoped roles are granted after activation                          |
| Permission catalogue (`permissions.ts`, migrations, catalogue test) | Workforce permissions RESERVED                                              | Activated per batch; new keys added (see [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md))                                                 |
| Built-in roles                                                      | OWNER = every ORG permission; ADMIN, EMPLOYEE and PAYROLL_STAFF fixed lists | OWNER automatically gains new ORG permissions (by migration). ADMIN additions are [Decision P12]. EMPLOYEE and PAYROLL_STAFF are unchanged         |
| `GET /access/me`                                                    | Permissions with scopes                                                     | Unchanged shape; scoped entries now appear                                                                                                         |
| `GET /users/:id`                                                    | Account detail                                                              | Adds `person: {id, displayName} \| null`, shown only when the caller also holds `workforce.read` covering that Person                              |
| `ERROR_CODES`                                                       | 20 codes                                                                    | Adds `POSSIBLE_DUPLICATE` (§3.7); other conflicts use `CONFLICT` with a safe `detail`                                                              |
| Audit viewer action catalogue                                       | Phase 1 actions                                                             | Adds every `organization.*` and `workforce.*` action                                                                                               |
| Web navigation                                                      | "Workforce: Arrives in Phase 2" (disabled)                                  | Enabled per batch. "Organization" joins the Administration group                                                                                   |
| Lock-order documentation                                            | access lock → users → …                                                     | Extended in [`DATA-MODEL.md`](DATA-MODEL.md#7-concurrency-and-lock-order)                                                                          |

### 1.3 Gaps found in the Phase 1 model that Phase 2 must close [Proposal]

1. **Payroll Staff would see too much.**
   - **Today:** the built-in PAYROLL_STAFF role holds `workforce.read` organization-wide. The
     catalogue calls that permission "View people, engagements and assignments".
   - **Problem:** if `workforce.read` also exposed dates of birth, personal contacts,
     emergency contacts, documents and minors' records, Payroll Staff would get all of them.
   - **Fix:** Phase 2 splits those into separately permissioned tiers (§3.3), which
     PAYROLL_STAFF does not hold.

     This keeps the confirmed rule "Payroll Staff has read-only profile access" **[Confirmed]**
     without changing the built-in role.
2. **Self-administration through linking.**
   - **Problem:** linking an account to a Person changes what SELF covers. In Phase 6 that
     would include one's own compensation. An actor linking their own account to someone
     else's Person would be an escalation path.
   - **Fix:** linking is therefore treated like a role grant: no self-linking, account control
     required, and audited (§3.6).
3. **The supervisor designation is not itself access.**
   - **Problem:** if naming someone a supervisor conferred access automatically, anyone with
     `assignments.manage` could create access.
   - **Fix:** access requires an explicit ASSIGNED_PEOPLE grant, and nobody may designate
     themselves (§6.5).

## 2. Organization structure

### 2.1 Entities

| Entity                | Purpose                                                                                            | Key rules                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Organization**      | The single IOK operating organization: display name, time zone (`America/Toronto` **[Confirmed]**) | Singleton row (a database guard prevents a second). Edited by `organization.manage`                                               |
| **LegalEmployer**     | A legal entity that employs paid staff (payroll, accounting, T4s later)                            | **No seeds** [Decision P1]. Required on paid engagements **[Confirmed: "required for applicable paid employment"]**               |
| **Department**        | An administrative unit, optionally nested (`parentDepartmentId`)                                   | Hierarchy is for display and grouping only in Phase 2. Scope coverage is exact, not inherited [Decision P4]. Cycles are prevented |
| **Program**           | An educational, religious or community offering (for example School, Weekend School, Hifdh)        | No seeds [Decision P2]. Independent of departments                                                                                |
| **DepartmentProgram** | An effective-dated association between a department and a program                                  | Informational and for filtering. **Never widens access** (§6.2)                                                                   |
| **Position**          | A job or role title, for example "Teacher", "Imam", "Office Administrator"                         | Not tied to one department (one "Teacher" position is used across programs). Optional free-text `category` [Decision P3]          |
| **WorkLocation**      | A physical site where work happens (address, time zone)                                            | See §2.3 for the name                                                                                                             |

All of them are **deactivated, never deleted** (`status ACTIVE | INACTIVE`):

- Deactivating one is refused while active assignments, engagements or scoped grants
  reference it (`409` with counts).
- Reactivation is allowed.
- Each change bumps `version` and writes an audit event.

### 2.2 Representing IOK's programs without assuming a hierarchy [Proposal]

The specification says Departments, Programs and DepartmentProgram "support useful associations
without rigid hierarchy" **[Confirmed]**. No hierarchy is seeded.

**One possible configuration.** IOK chooses the real one [Decision P2]:

| Real-world unit    | One possible representation                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| IOK Islamic School | Department "Islamic School"; program "Full-Time School" associated with it                                                          |
| IOK Masjid         | Department "Masjid"; programs "Daily Salah", "Jumu'ah" associated with it                                                           |
| Weekend School     | Program "Weekend School", associated with the "Islamic School" department or with a separate "Education" department, as IOK prefers |
| Full-Time Hifdh    | Program "Full-Time Hifdh", associated with whichever department administers it                                                      |
| A future program   | Add a program; associate it with zero or more departments; no code change                                                           |

**Why this works for any final hierarchy:**

- **Each assignment names a department and/or a program directly.** So a teacher's School
  assignment (department Islamic School, program Full-Time School) and their Hifdh assignment
  (program Full-Time Hifdh) carry their own unit references.
- **Access follows those references.** A Hifdh program coordinator sees the Hifdh assignment,
  not the School one (§6).
- **Restructuring later** (for example making Weekend School a department) means re-associating
  rows and ending or starting assignments with new dates. History is preserved, and nothing is
  hardcoded.

### 2.3 Location naming [Proposal]

`HRMS-SPEC.md` uses `Location`. In the code, "location" already means something else:

- `ValidationLocation` and the `location` field of validation errors in `@iok/contracts`
  (`body | query | params`);
- the HTTP `Location` header.

A bare `Location` model and a `locationId` field would therefore be ambiguous in contracts,
logs and UI code.

**Proposal:**

- name the entity **`WorkLocation`**: table `work_locations`, field `workLocationId`, routes
  `/organization/work-locations`;
- the UI label is **"Work locations"**, matching the Phase 2 authorization's wording;
- it is physical sites only. Remote or off-site work has `workLocationId = null`;
- Phase 4 kiosks reference `workLocationId`;
- **spec deviation:** a naming change only, recorded once approved [Decision P5].

### 2.4 Multiple legal employers without multiple organizations

- **Engagements carry the employer.** A legal employer is a property of a paid **engagement**,
  not of a department, program or person.
- **Consequences:**
  - one person can be employed by two legal employers at once (two EMPLOYMENT engagements);
  - one department can contain staff of different employers;
  - payroll (Phase 6) groups by employer through pay groups, not through the organization
    tree.
- **No tenant concept.** There are no organization ids on business tables and no row-level
  tenancy [Decision P6].

## 3. Person model

### 3.1 One identity, many relationships [Confirmed]

A **Person** is one human being, with or without an HRMS account. A Person is never duplicated
for a second program, role or engagement.

| Part of a Person          | What it holds                   |
| ------------------------- | ------------------------------- |
| Engagements               | Their relationships with IOK    |
| Assignments               | Their work, through engagements |
| Supervision               | Supervisors per assignment      |
| Contacts                  | Contact points                  |
| Documents, qualifications | Their records                   |
| Account                   | At most one linked `User`       |

### 3.2 Fields and data minimization [Proposal]

**Directory profile** (tier 1, readable with `workforce.read`):

| Field               | Notes                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `legalGivenNames`   | Required. Supports multiple given names                                                                                      |
| `legalFamilyName`   | Optional (people with a single name)                                                                                         |
| `preferredName`     | Optional. Shown in the UI where set                                                                                          |
| `displayName`       | Derived: preferred name, else given + family names. Not stored separately; a search expression index is built over the names |
| `status`            | `ACTIVE`, `INACTIVE` or `MERGED` (record status, not employment status, which comes from engagements)                        |
| Work contact points | Work email and work phone                                                                                                    |
| `hasAccount`        | Boolean, plus an account summary only for callers allowed to see users                                                       |
| `isMinor`           | Derived (§3.4). Exposed only as a protection marker to callers who can see minors                                            |

**Protected details** (tier 2, need `workforce.read_protected`):

| Field                    | Notes                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `dateOfBirth`            | Optional [Decision P7]. Collected only if IOK confirms the need (minors' protection, later payroll) |
| Personal email and phone | Optional                                                                                            |
| Emergency contacts       | Optional [Decision P8]. These are third parties' data: name, relationship, phone                    |
| `minorDeclared`          | Lets staff mark a minor without recording a date of birth                                           |

**Not collected in Phase 2 (explicitly excluded):**

- **Out of Phase 2:** home address, health information and banking details.
- **SIN:** not collected, and not to be added without a separate privacy decision (Phase 6)
  [Decision P9].
- **Other sensitive categories:** religion-related or ethnicity data, and photos.

The audit redactor already masks SIN-like values in free text.

### 3.3 Information tiers [Proposal]

| Tier                 | Content                                                                                                                                                | Read permission (covering the Person)                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| 1. Directory profile | Names, record status, work contacts, engagement and assignment summaries within the reader's scope                                                     | `workforce.read`                                                              |
| 2. Protected details | Date of birth, personal contacts, emergency contacts, minor declaration                                                                                | `workforce.read_protected` (new)                                              |
| 3. Minors            | Any Person who is a minor is **excluded from every list and detail response** unless the reader also holds `workforce.read_minors` (new) covering them | `workforce.read_minors`                                                       |
| 4. Documents         | Document metadata and content                                                                                                                          | `documents.read`; restricted categories also need `documents.read_restricted` |

**Self access.** A SELF-scoped reader sees their own record at every tier, including their
own protected details and documents (the data subject's own data). Self-editing is deferred to
Phase 8 [Decision P10].

Protected details are served by a **separate endpoint**. They are never embedded in the
profile response. So:

- each read is a deliberate action;
- each read is audited (`workforce.person.protected_viewed`);
- the default profile page never loads them.

### 3.4 Minors [Proposal]

- **When a Person counts as a minor** (`isMinor`):
  - `minorDeclared = true`; or
  - their date of birth places them under the age of majority (18 in Ontario
    [Decision P7]).

  This is evaluated at query time, so protection lifts automatically at majority, with no
  background job.

- **Protection.** Minors are filtered out in SQL for readers without `workforce.read_minors`
  covering them. The API answers `404`, never `403`, so their existence is not revealed.
- **No volunteer decisions.** No student-volunteer eligibility, OSSD or certificate logic is
  introduced in Phase 2 **[Confirmed scope]**.

### 3.5 History [Proposal]

There are two kinds of history, and they are kept distinct:

| Kind                  | Question it answers                           | Mechanism                                                                                                                                                                                        |
| --------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Effective history** | "When was this true in the world?"            | Engagements, assignments, supervision, associations and qualifications carry `startDate`/`endDate`. Ending sets an end date; it never deletes. Corrections create a new revision                 |
| **Record history**    | "Who changed our records, when, and to what?" | `workforce_revisions`: an append-only snapshot table written in the same transaction as each change (protected fields in a separate column), plus a minimal audit event (field names, no values) |

- **Access to record history.** Record history may contain personal data, so it lives in the
  workforce schema under workforce permissions, **not** in the audit log. Readers get only the
  tiers they are allowed.
- **Spec alignment.** This matches "Preserve historical policy versions" and "Historical
  records" **[Confirmed]** without copying personal data into `audit_events`, which the audit
  conventions forbid **[Existing]**.

### 3.6 Linking a Person to a User account [Proposal]

**Schema** (in the batch that introduces linking, 2.5):

- `ALTER TABLE users ADD COLUMN person_id uuid NULL`;
- a unique index on `person_id`;
- `REFERENCES persons(id) ON DELETE RESTRICT`.

**Safety of the migration:**

- **Existing accounts are untouched:** every existing user keeps `person_id = NULL`, and there
  is no backfill.
- **Cheap to apply:** adding a nullable column without a default is a metadata-only change, and
  the foreign key validates instantly on an all-null column.
- **No behaviour change:** no Phase 1 query reads the column until linking ships.

**Never automatic** **[Confirmed]**:

- nothing is linked by a name match;
- an exact email match between an unlinked active account and the Person's work or personal
  email is only offered as a **suggestion**, which an authorized administrator must confirm.

**Link rules:** all must hold, checked under the access-control lock.

1. **Permissions:** the actor holds `workforce.manage` and `users.manage`, both
   organization-wide.
2. **Account control:** the actor has control of the account (can grant every role it holds).
   So only an Owner can link an Owner's account.
3. **No self-link:** the actor is not the account being linked, and is not the Person being
   linked.
4. **Account state:** the account is `INVITED` or `ACTIVE`, not `DEACTIVATED`.
5. **Person state:** the Person is `ACTIVE`, not `MERGED`.
6. **No existing link:** neither side is already linked. Re-linking is unlink followed by link,
   two audited actions.
7. **Reason:** required.
8. **Version check:** both `users.version` and `persons.version` are checked (`409` if stale)
   and bumped. Bumping `users.version` voids any pending MFA challenge, consistent with "account
   changes void challenges" **[Existing]**.

**Unlink:**

- Same rules 1–3 and 7–8.
- In the same transaction, the account's ASSIGNED_PEOPLE grants are revoked with reason
  `ACCOUNT_UNLINKED`, because they were anchored to that Person.
- SELF coverage of the Person ends on the next request.

**Audit:** `workforce.account.linked` and `workforce.account.unlinked`, with userId, personId
and reason.

**Why this level of protection:** the link decides what SELF means. From Phase 6 that includes
one's own compensation, and from Phase 4 one's own attendance.

### 3.7 Duplicate detection and reconciliation [Proposal]

**Detection** at creation and at a name or contact change. It is deterministic, with no
fuzzy-match extension by default [Decision P13]. A candidate is an existing non-merged Person
with:

- the same normalized full legal name (case-, accent- and whitespace-insensitive); or
- an identical normalized email or phone contact; or
- the same date of birth plus the same family name.

**Flow:**

1. `POST /people` finds candidates and returns `409 POSSIBLE_DUPLICATE`, listing each
   candidate's summary and which rule matched, plus a single-use, 10-minute
   `duplicateConfirmationToken` bound to the payload hash. Creating a Person requires
   organization scope, so the creator can see every candidate.
2. The administrator either opens the existing Person and adds an engagement there, or
   resubmits with the token to confirm a genuinely different person.
3. Confirmed creations are recorded with the candidates in `person_duplicate_reviews` (status
   `CONFIRMED_DISTINCT`), so the decision is auditable.

**Reconciliation (merge)** [Decision P14], `workforce.merge`, organization-wide, restricted:

- **What a merge does:** merges a _source_ Person into a _target_, in one transaction under
  locks:
  1. moves engagements (with their assignments), contacts, documents, qualifications and
     supervision where the source is the supervisor;
  2. sets the source to `status = MERGED` with `mergedIntoPersonId`;
  3. writes revisions for every moved row and one `workforce.person.merged` audit event.
- **Refused when:**
  - both Persons are linked to different accounts (unlink one first);
  - the source is the actor's own Person or the target's account is the actor's;
  - the merge would create a forbidden overlap, for example two volunteer engagements
    [Decision P15].
- **No automatic unmerge.** Reversal is a manual, audited correction; the revisions make it
  traceable.
- **Merged records stay readable**, through history only, for organization-scope readers.

### 3.8 Status and deactivation [Proposal]

- **`INACTIVE`** hides a Person from default directory views.
  - It requires no current or upcoming engagement (`409` otherwise: end the engagements first).
  - A linked account is **not** deactivated automatically. Account lifecycle stays in the
    Users module.
  - The page shows a warning when the linked account is still active, and an administrator
    deactivates it separately.
- **`MERGED`** is terminal.
- **Nothing is deleted.** Legal retention and erasure rules are [Decision P16].

## 4. Engagement model

### 4.1 Definition [Confirmed + Proposal]

An **Engagement** is a relationship between a Person and IOK under which work is done:

| Kind             | Paid | Legal employer | Typical use                                                          |
| ---------------- | ---- | -------------- | -------------------------------------------------------------------- |
| `EMPLOYMENT`     | Yes  | Required       | Permanent or contract staff: teacher, Imam, office staff             |
| `TEMPORARY_PAID` | Yes  | Required       | Casual, temporary and supply-only staff with no permanent employment |
| `VOLUNTEER`      | No   | None           | Regular, occasional, walk-in and student volunteers                  |

The kinds are as in `HRMS-SPEC.md` **[Confirmed]**.

**Optional `employmentCategory` for paid kinds:** `FULL_TIME`, `PART_TIME`, `FIXED_TERM` or
`CASUAL` [Decision P17]. It is descriptive only, with no rules attached in Phase 2.

### 4.2 Supply teaching [Proposal]

"Supply" is **work**, not a separate kind of relationship. It is modelled on the **assignment**:
`assignmentKind = SUPPLY_POOL` means available to be assigned cover (Phase 3 schedules the actual
occurrences).

| Situation                                                 | Engagements                                                    | Assignments                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Supply-only teacher                                       | `TEMPORARY_PAID`                                               | `SUPPLY_POOL`, Teacher, School                                                              |
| Permanent teacher who also does supply, covered by salary | `EMPLOYMENT`                                                   | `REGULAR` Teacher, School; plus `SUPPLY_POOL` Teacher, School under the **same** engagement |
| Permanent teacher who also does paid supply               | `EMPLOYMENT` and `TEMPORARY_PAID` (same or different employer) | `REGULAR` under EMPLOYMENT; `SUPPLY_POOL` under TEMPORARY_PAID                              |

How supply is paid (hourly, daily, per shift, or included in salary) is a **compensation**
question for Phase 6 **[Confirmed: supply compensation types]**. Phase 2 only records which
engagement the supply assignment belongs to, which is enough for Phase 6 to attach the
agreement.

### 4.3 Dates and status [Proposal]

- **Calendar dates, not timestamps.** `startDate` and an optional inclusive `endDate` are
  `date`s, interpreted in the organization's time zone, because engagements begin and end on
  calendar days.
  - Role grants, by contrast, use timestamps, because access needs exact instants **[Existing]**.
- **Stored status:**
  - `ACTIVE`;
  - `CANCELLED` (entered in error: kept, but excluded from every computation).
- **Lifecycle phase is derived, never stored:** `UPCOMING` (start > today), `CURRENT`, or
  `ENDED` (end < today). No background job is needed, consistent with the decision not to add
  a worker **[Confirmed]**.
- **Ending an engagement:**
  - set `endDate` and `endReasonCategory` (`COMPLETED`, `RESIGNED`, `ENDED_BY_ORGANIZATION`
    or `OTHER`) [Decision P18], plus a reason for the audit trail;
  - its open assignments and supervision rows are ended on the same date, in the same
    transaction.
- **Corrections** (for example a wrong start date) use `PATCH` with `version` and a required
  reason, and create a revision.

### 4.4 Concurrency of engagements [Confirmed + Proposal]

- **Allowed:** concurrent engagements of different kinds, or with different legal employers,
  including paid plus volunteer **[Confirmed]**.
- **Refused** [Proposal, Decision P15]: two non-cancelled engagements of the **same kind and
  same legal employer** for one Person with overlapping dates (a likely duplicate). This
  includes two overlapping VOLUNTEER engagements.
  - **Enforced** in the application under a `persons` row lock.
  - **Database backstop:** an exclusion constraint, which needs the `btree_gist` extension
    [Decision P19].

### 4.5 How engagements differ from other concepts

| Concept                | What it answers                                                                          | Phase           |
| ---------------------- | ---------------------------------------------------------------------------------------- | --------------- |
| Engagement             | _Under what relationship_ (and which legal employer) does this person work or volunteer? | 2               |
| Assignment             | _What work, where, for which unit, and under whom?_                                      | 2               |
| Compensation agreement | _How is this engagement or assignment paid?_ (rates, pay type)                           | 6               |
| User account           | _Can this person sign in, and what may they do in the HRMS?_                             | 1 (linked in 2) |

Phase 2 stores **no** rates, salaries, pay types or pay calculations **[Confirmed]**. A volunteer
engagement can never later carry pay: the Phase 6 agreement will be validated against the
engagement kind.

## 5. Assignments

### 5.1 Fields [Proposal]

| Field                       | Notes                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `engagementId`, `personId`  | `personId` is denormalized for indexing. A composite foreign key `(engagementId, personId)` guarantees consistency |
| `kind`                      | `REGULAR` or `SUPPLY_POOL` (§4.2)                                                                                  |
| `positionId`                | Required, active position                                                                                          |
| `departmentId`, `programId` | At least one is required [Decision P20]. Both may be set                                                           |
| `workLocationId`            | Optional primary work location                                                                                     |
| `startDate`, `endDate`      | Must lie within the engagement's dates (database trigger plus API check)                                           |
| `status`                    | `ACTIVE` or `CANCELLED`; phase derived as for engagements                                                          |
| `endReasonCategory`         | When ended                                                                                                         |

### 5.2 Overlaps [Confirmed]

- **No global prohibition:** a Person may hold any number of overlapping assignments, across
  engagements, departments and programs.
- **Phase 3 owns overlap control:** standing, temporary or one-time overlap authorizations and
  physical-compatibility warnings.
- **What Phase 2 keeps for Phase 3:** stable assignment ids, the person, unit, position, work
  location and effective dates. That is everything an `OverlapAuthorization(assignmentPair,
validFrom, validTo)` needs to reference.
- **Exact duplicates are prevented** [Proposal]: the same engagement, position, department,
  program and kind with overlapping dates is refused.

### 5.3 What Phase 2 does **not** add [Confirmed]

Phase 2 adds none of the following:

- schedules, recurrence or occurrences;
- attendance mode or attendance policy;
- breaks, FTE or hours;
- pay type.

Phase 4 resolves attendance policy from assignment overrides, then position, then department,
then organization defaults. Phase 2's `positionId`, `departmentId` and assignment `id` are
exactly the keys that precedence needs.

## 6. Supervisors and scoped permissions

The full matrices are in [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md). This section
explains the design.

### 6.1 Supervision [Proposal]

- **Assignment-level supervision.** `assignment_supervisors(assignmentId, supervisorPersonId,
role PRIMARY | ADDITIONAL, startDate, endDate, status)`.
  - Supervision is per **assignment**, because one person can have different supervisors for
    School and for Hifdh.
  - **Spec deviation:** `SupervisorRelationship(personId, supervisorPersonId)` is replaced by
    assignment-level supervision [Decision P21].
- **Rules:**
  - at most one current PRIMARY supervisor per assignment;
  - a supervisor must be an `ACTIVE` Person with a current engagement;
  - a Person can never supervise their own assignment (database trigger);
  - **an actor cannot add or remove themselves as a supervisor** (separation of duties,
    §6.5).
- **Supervisors are Persons, not accounts.** A supervisor without an HRMS account is valid as
  a record. They simply have no system access until an account is linked and granted.

### 6.2 Scope semantics [Proposal]

A grant's scope covers a target as follows. Everything is evaluated against **current or
upcoming** effective records [Decision P22]: end date null or ≥ today, status ACTIVE.

| Scope (`scope_id`)                          | Covers a **Person** when…                                                                                         | Covers an **Assignment** when…             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `ORGANIZATION` (none)                       | Always                                                                                                            | Always                                     |
| `DEPARTMENT` (department id)                | The Person has a current or upcoming assignment whose `departmentId` = scope id                                   | Its `departmentId` = scope id              |
| `PROGRAM` (program id)                      | The Person has a current or upcoming assignment whose `programId` = scope id                                      | Its `programId` = scope id                 |
| `ASSIGNED_PEOPLE` (grantee's own person id) | The Person has a current or upcoming assignment with a current supervision row naming the grantee's linked Person | That assignment has such a supervision row |
| `SELF` (none)                               | The Person is the actor's linked Person                                                                           | It belongs to the actor's linked Person    |

What these rules mean:

- **Coverage is exact.**
  - Department hierarchy does **not** cascade (no access to child departments)
    [Decision P4].
  - DepartmentProgram associations do **not** widen access: a department grant does not cover
    program-only assignments.
- **Field narrowing for scoped readers.** A scoped reader of a covered Person sees:
  - the directory profile;
  - **only the assignments their scope covers**;
  - the engagements those assignments belong to (kind, dates, employer).

  The Person's other assignments are not shown. ORGANIZATION and SELF readers see everything
  they are permitted.

- **Engagement and document targets** inherit coverage from their Person, with the field
  narrowing above. Restricted document categories never pass through a unit scope [Decision P23].
- **ASSIGNED_PEOPLE anchoring.** `scope_id` is the grantee's **own Person id**, and coverage
  additionally requires `users.person_id = scope_id` at evaluation time. If the account is
  unlinked or relinked, the grant covers nothing (and is revoked, §3.6). This satisfies the
  existing CHECK ("unit scopes always carry a scope id") without changing it.

### 6.3 How scope resolution is implemented [Proposal]

1. **Single resource.**
   - **Facts:** `authz.assert(auth, permission, target)` loads the target's _scope facts_
     once per request in one SQL statement: the department ids, program ids and supervisor
     person ids of the relevant current assignments, and the minor flag.
   - **Check:** each grant's resolver checks membership against those facts.
   - **Cache:** facts are cached per request, like grants.
2. **Lists.**
   - **Predicate:** each resolver implements `listPredicate(grant, subject)`, returning a
     parameterized `Prisma.Sql` fragment, for example:

     ```sql
     EXISTS (SELECT 1 FROM assignments a
             WHERE a.person_id = p.id AND a.department_id = $1 AND <current>)
     ```

   - **Combining grants:**
     - grants holding the permission are OR'ed;
     - ORGANIZATION gives `TRUE`;
     - no grant gives `FALSE`, and the result is empty, not an error.
   - **Minors:** the minor filter is AND'ed in unless `workforce.read_minors` covers.
   - **Never in memory:** nothing is fetched and then filtered **[Existing convention]**.
3. **Parity test** (the key safeguard).
   - **Setup:** a randomized, seeded fixture generator builds people, engagements, assignments,
     supervision, minors and grants of every scope.
   - **Assertion:** for every (grant set × permission × person), `listPredicate` inclusion must
     equal `covers`, and SELF coverage must match `users.person_id`.
   - **Effect:** any divergence between list and detail authorization fails CI.
4. **Mutations** check coverage **inside the transaction, under the row locks**, against the
   **old and the new** state.
   - Moving an assignment from department A to B requires coverage of A (current) and B (new).
   - So a department manager can neither pull people in from units they don't control nor push
     them out of reach.
5. **Fail closed.**
   - An unknown scope type, a missing scope row, an inactive department or program (no current
     assignments), or a grant whose `scope_id` doesn't match its type all cover nothing.
   - A resolver error is a `500` and is never treated as allow.

### 6.4 Scoped grants [Proposal]

- **Granting:** `POST /access/grants` accepts `scopeType` DEPARTMENT, PROGRAM or ASSIGNED_PEOPLE
  with `scopeId` from Batch 2.7.
- **Validation** (API and a database trigger on `user_role_grants`):
  - DEPARTMENT and PROGRAM: the `scope_id` refers to an existing **active** row;
  - ASSIGNED_PEOPLE: `scope_id` equals the grantee's `users.person_id`, so the grantee must be
    linked first.
- **Roles:**
  - The role must list the scope in `grantableScopes`. Built-in roles stay ORG/SELF only, so
    scoped access comes from **custom roles** that the Owner defines, for example "Department
    Lead", "Program Coordinator" or "Supervisor".
  - Phase 2 seeds **no** such roles [Decision P24]; documented templates are provided instead.
- **Deactivating a unit** is refused while unrevoked grants are scoped to it (`409` with the
  count). The Owner revokes them explicitly.
- **Effective dating and revocation** use the existing `validFrom`/`validUntil`/`revokedAt`
  **[Existing]** and apply from the next request.
- **Multi-role accounts:** coverage is the union of grants **[Existing]**. A person may be an
  Employee (SELF), a Program Coordinator (PROGRAM: Hifdh) and a Supervisor (ASSIGNED_PEOPLE) at
  the same time.

### 6.5 Escalation analysis [Proposal]

| Attempt                                                                         | Prevented by                                                                                                                    |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Department manager grants themselves wider access                               | Grants need organization-wide `roles.assign` plus the unchanged delegation rules; self-grants are refused                       |
| Manager moves a person from another department into theirs                      | Mutations need coverage of both the old and the new unit                                                                        |
| Manager names themselves supervisor of someone to gain ASSIGNED_PEOPLE access   | Self-designation is refused. Supervision alone confers nothing; the ASSIGNED_PEOPLE grant is a separate, organization-level act |
| Admin links their own account to another Person (Phase 6: see that pay as SELF) | No self-linking; account control; audit                                                                                         |
| Payroll Staff reads dates of birth, emergency contacts, documents or minors     | Separate permissions that PAYROLL_STAFF does not hold                                                                           |
| Scoped reader enumerates people outside their scope by id                       | `404` for uncovered or minor targets (existence not revealed)                                                                   |
| A stale grant to an inactive department                                         | No current assignments means it covers nothing; deactivation requires revoking grants first                                     |
| Account unlinked but ASSIGNED_PEOPLE grant remains                              | Revoked in the same transaction; the resolver also requires `users.person_id = scope_id`                                        |
| Merging Persons to inherit someone's link                                       | Refused when the Persons are linked to different accounts, or involve the actor's own Person or account                         |

### 6.6 Payroll Staff [Confirmed + Proposal]

- **Confirmed:** read-only profile access; no approval rights.
- **Gets (unchanged built-in role):**
  - `workforce.read` organization-wide: tier 1 profile, engagements (including the legal
    employer), assignments and supervision.
- **Does not get:**
  - protected details, minors, documents, merge or link;
  - any write to workforce records.
- **Phase 6 needs** (address and date of birth for payroll) are a separate decision then
  [Decision P25].

## 7. Workforce documents and eligibility

### 7.1 Model [Proposal]

| Entity                     | Purpose                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DocumentCategory`         | Configurable, for example "Employment contract", "Teaching certificate", "Police check". Flags: `restricted` (needs `documents.read_restricted`), `requiresExpiry`. No seeded categories [Decision P26]                  |
| `WorkforceDocument`        | Logical document for a Person: category, title, status (`ACTIVE` or `ARCHIVED`)                                                                                                                                          |
| `WorkforceDocumentVersion` | Immutable file version: opaque storage key, SHA-256, size, media type, sanitized original filename, issued and expiry dates, uploader. Verification fields (status, verifier, time, note) are the only updatable columns |
| `QualificationType`        | Configurable, for example "Ontario Certified Teacher", "First Aid", "Vulnerable Sector Check". Optional default validity                                                                                                 |
| `PersonQualification`      | A Person holds a qualification: issued, expires, verification status, optional evidence document                                                                                                                         |
| `EligibilityRequirement`   | "Assignments matching X require qualification Y": applies to position, department, program and/or engagement kind                                                                                                        |

**Eligibility is derived, not stored.**

- **How:** a Person meets a requirement when they hold a VERIFIED, unexpired
  `PersonQualification` of the required type. The result is computed at read time.
- **Why:** this avoids stale stored results without a background job.
- **Spec deviation:** `PersonEligibility` becomes a derived view [Decision P27].
- **Phase 2 limits:** Phase 2 **displays** unmet or expiring requirements only. It does **not**
  block assignments, schedules or attendance (later phases decide enforcement). It makes **no**
  student-volunteer eligibility decisions and generates **no** certificates **[Confirmed]**.

### 7.2 Storage [Proposal; provider is Decision P28]

- **Metadata and authorization in PostgreSQL. Content in an object store** behind a
  `DocumentStore` interface: `put(stream) → key`, `get(key) → stream`, `exists(key)`.
  - There is **no delete** in Phase 2: archiving keeps versions, and retention is
    [Decision P16].
  - **Adapters:** local filesystem (development; a git-ignored folder), in-memory (tests), and
    an S3-compatible adapter once IOK chooses a provider and data residency (for example a
    Canadian region).
- **Upload through the API** (not presigned browser URLs). Authorization, validation and audit
  then stay in one place.
  - **Size and type:** maximum 10 MB [Decision P29]; PDF, JPEG and PNG only.
  - **Content checks:** the content type is verified by magic bytes; the filename is
    sanitized; the server generates the key (no user input in keys).
  - **Duplicates:** the same SHA-256 as the current version is refused.
- **Download** is streamed through the API with:
  - `Content-Disposition: attachment`;
  - `X-Content-Type-Options: nosniff`;
  - `Cache-Control: no-store`.

  It is never rendered inline in the app. Every download is audited
  (`workforce.document.downloaded`).

- **Web forwarder changes** (Batch 2.9):
  - a larger body limit for the upload route only;
  - `Content-Disposition` added to the response-header allowlist for the download route only.
- **Encryption and scanning:**
  - **At rest:** provider encryption. Optional application-level envelope encryption with a key
    separate from `MFA_ENCRYPTION_KEY` [Decision P30].
  - **Malware scanning:** none is available without an external service, so versions are
    stored with `scanStatus = NOT_SCANNED` and are only ever downloaded as attachments
    [Decision P30].
- **Backups:** object storage needs its own backup and retention plan. `BACKUP-RECOVERY.md` is
  extended in Batch 2.9.

### 7.3 Verification [Proposal]

- **Who:** `documents.verify` covering the Person.
- **Separation of duties:**
  - the uploader of a version cannot verify that version;
  - a Person cannot verify their own documents or qualifications. This reuses
    `assertNotSelfApproval` **[Existing]**.
- **Statuses:** `UNVERIFIED`, `VERIFIED` or `REJECTED` (reason required). `EXPIRED` is derived
  from `expiresOn`.
- **Approval binding:** a verification is tied to the exact version id. A new version starts
  unverified, consistent with "approval links exact subject revision" **[Confirmed]**.

## 8. Frontend architecture

Everything uses the Batch 7–10 design system **[Existing]**:

- tokens in `globals.css`;
- `Dialog`, `ApiErrorAlert`, tables from 768 px and cards below, URL-held list state;
- server-side page guards (UX only);
- "No early success";
- the axe suite extended to every new page.

None of the pages below is implemented in this task.

### 8.1 Navigation [Proposal]

- **Workforce** (main navigation, enabled):
  - **Directory** — `workforce.read` at any scope other than SELF;
  - **My team** — ASSIGNED_PEOPLE, DEPARTMENT or PROGRAM `workforce.read`; a pre-filtered
    directory;
  - **My record** — SELF `workforce.read` and a linked Person.
- **Administration → Organization** — `organization.read` organization-wide:
  - Departments, Programs, Positions, Work locations, Legal employers;
  - Document categories, Qualifications & requirements.
- **Administration → Duplicate review** — `workforce.merge`.

### 8.2 Pages [Proposal]

| Route                                                               | Kind            | Content                                                                                                              | Guard (UX only; the API decides)                            |
| ------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `/organization`                                                     | Admin           | Overview cards with counts per entity; links                                                                         | `organization.read` (organization)                          |
| `/organization/departments`                                         | Admin           | Indented tree list, status filter, create/edit dialogs, linked programs                                              | `organization.read`; edit needs `organization.manage`       |
| `/organization/programs`                                            | Admin           | List, associations with departments (effective-dated)                                                                | Same                                                        |
| `/organization/positions`                                           | Admin           | List, category filter                                                                                                | Same                                                        |
| `/organization/work-locations`                                      | Admin           | List with address and time zone                                                                                      | Same                                                        |
| `/organization/legal-employers`                                     | Admin           | List                                                                                                                 | Same                                                        |
| `/organization/document-categories`, `/organization/qualifications` | Admin           | Categories, qualification types, eligibility requirements                                                            | Same                                                        |
| `/workforce`                                                        | Admin or scoped | Directory: search, filters (unit, position, engagement kind, record status, has account), table or cards, pagination | `workforce.read` (non-SELF)                                 |
| `/workforce/people/new`                                             | Admin           | Create Person with the duplicate-review step, then optional first engagement and assignment                          | `workforce.manage` (organization)                           |
| `/workforce/people/[id]`                                            | Admin or scoped | Tabs below                                                                                                           | `workforce.read` covering (the API returns `404` otherwise) |
| `/workforce/duplicates`                                             | Admin           | Pending reviews; merge wizard (compare, confirm, reason)                                                             | `workforce.merge`                                           |
| `/me/record`                                                        | Employee        | Read-only own profile, engagements, assignments, supervisors, own documents and qualifications                       | SELF `workforce.read` + linked                              |

**Person page tabs:**

| Tab                            | Content                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**                   | Names, status, work contacts, current assignments summary, account badge                                                                  |
| **Engagements & assignments**  | Timeline grouped by engagement, with UPCOMING, CURRENT and ENDED badges. Add, end, cancel and correct dialogs. Supervisors per assignment |
| **Personal details**           | Protected. Collapsed until "Show protected details" is pressed, which calls the audited endpoint                                          |
| **Documents & qualifications** | Restricted categories hidden unless permitted. Upload (progress, type and size validation), versions, verify and reject                   |
| **Account**                    | Link or unlink an account, with suggestions by exact email. Visible to holders of `users.manage` + `workforce.manage`                     |
| **History**                    | Record revisions, newest first, tier-filtered                                                                                             |

### 8.3 Self-service boundaries [Proposal]

Employees (SELF):

- **May view their own:**
  - profile;
  - protected details;
  - engagements and assignments, including supervisor names;
  - documents and qualifications (including restricted categories about themselves, unless IOK
    decides otherwise [Decision P23]).
- **May not:**
  - edit anything in Phase 2 (self-service edits are Phase 8 [Decision P10]);
  - see other people, except their supervisors' names on their own assignments.

### 8.4 New UI building blocks [Proposal]

- a date input with the organization time zone note;
- an effective-period badge;
- a tree list (keyboard accessible);
- a "protected section" reveal pattern;
- a file upload field with an accessible progress bar;
- a timeline list;
- a comparison table for merges.

Every one is checked by axe and keyboard tests.
