# Phase 2 Architecture — Organization & Workforce (Revision 2)

Status: **approved architecture baseline (2026-11-04) for the decisions recorded in
[`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §1 and §3; later-batch decisions remain open. Nothing is
implemented.**

Labels used in this document:

- **[Confirmed]** — from the specification, the decision log, or IOK's approved clarification
  of 2026-11-04;
- **[Existing]** — Phase 1 behaviour already in `main`;
- **[Proposal]** — awaiting approval;
- **[Decision Pn]** — an open decision in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md).

Revision 2 incorporates IOK's review of Revision 1 (`2f349a9`). What changed and why is listed
in [`DESIGN-REVIEW-SUMMARY.md`](DESIGN-REVIEW-SUMMARY.md).

## 0. Approved organizational clarification [Confirmed]

Recorded in `DECISIONS.md` and `HRMS-SPEC.md` §2:

1. **One organization:** Institute of Knowledge Foundation (IOK). No multi-tenant
   infrastructure.
2. **One legal employer:** Institute of Knowledge Foundation is the sole current legal employer
   of paid personnel. Programs are not legal employers.
3. **Programs are the primary operational units:** configurable records; example names are not
   hardcoded.
4. **Departments are optional.** Nothing may require a department.
5. **Staff may work across multiple programs** with a single Person identity.
6. **One employment engagement may contain assignments in several programs.**
7. **Programs do not create separate employment relationships.**

## 1. Phase 1 audit

### 1.1 Guarantees Phase 2 must preserve [Existing]

| Guarantee                                                                                                                 | Implementation                                         | Phase 2 obligation                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication, Google Authenticator MFA, activation, recovery                                                            | `auth/*`, `identity/*`, `mfa-policy.ts`                | Untouched. **Consequence:** any PROGRAM or ASSIGNED_PEOPLE grant is non-SELF, so its holder must use MFA                                       |
| Deny by default; every route declares a requirement; the declarations are pinned by a test                                | `access-decorators.ts`, `route-protection.int-spec.ts` | Every new route declares one. One new decorator, `@RequireAnyPermission`, is added and also pinned                                             |
| Effective-dated grants, read fresh per request                                                                            | `AuthorizationService.loadGrants`                      | Unchanged; scope facts are also read fresh per request                                                                                         |
| Scopes without a resolver cover nothing                                                                                   | `resolverFor`                                          | PROGRAM and ASSIGNED_PEOPLE resolvers are added. DEPARTMENT stays unresolved, covering nothing, unless departments are approved [Decision P35] |
| Delegation safeguards (no self-grant; only an Owner grants Owner; the actor must hold every permission organization-wide) | `delegation.ts`                                        | **Unchanged**, including for scoped grants                                                                                                     |
| Account control                                                                                                           | `account-control.ts`                                   | Reused for account linking                                                                                                                     |
| Session revocation                                                                                                        | `sessions`                                             | Unchanged. Workforce changes never need a session revocation, because access is re-evaluated on every request                                  |
| Last active Owner protection                                                                                              | Trigger, advisory lock, API rules                      | Untouched                                                                                                                                      |
| Audit log is append-only and redacted                                                                                     | `audit_events` triggers, `AuditService`                | New actions are catalogued. `details` holds field names and ids only                                                                           |
| Optimistic concurrency                                                                                                    | `version` columns, `409`                               | On every new mutable row                                                                                                                       |
| Secure API forwarding                                                                                                     | `forward.ts` allowlists, 1 MB limit                    | Upload and download routes get route-specific exceptions only (Batch 2.10)                                                                     |
| Sensitive-value redaction                                                                                                 | `redactFreeText`                                       | Applied to reasons and revision notes                                                                                                          |
| Production configuration validation                                                                                       | `env.schema.ts`, `instrumentation.ts`                  | Extended: production refuses local document storage (§9.3)                                                                                     |

### 1.2 Structures Phase 2 extends

| Structure                    | Phase 2 change                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `ScopeType` enum             | No change. It already contains PROGRAM, ASSIGNED_PEOPLE and DEPARTMENT                                                                      |
| `ACTIVE_SCOPE_TYPES`         | `+ PROGRAM, ASSIGNED_PEOPLE` in Batch 2.8. `DEPARTMENT` is added only if departments are approved                                           |
| `ResourceTarget`             | `+ engagement`, `assignment`, `supervision`, `document`, `qualification`. The `department` member is unused unless departments are approved |
| `ScopeResolver`              | `+ listPredicate()`, so list filtering and single-resource checks share one definition (§8.4)                                               |
| `SelfScopeResolver`          | Also covers the actor's linked Person (Batch 2.5)                                                                                           |
| `users`                      | `+ person_id` (nullable, unique, foreign key)                                                                                               |
| `user_role_grants`           | A scope-reference trigger; a partial index on `(scope_type, scope_id)`                                                                      |
| `grant_revocation_reason`    | `+ ACCOUNT_UNLINKED`                                                                                                                        |
| `invitation_roles`           | Unchanged [Decision P11]                                                                                                                    |
| Permission catalogue         | 3 reserved keys activated; 10 new keys (one Owner-only) (see [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md))                      |
| Access-control advisory lock | Workforce mutations that change scope membership take it in **shared** mode. Grant changes keep taking it **exclusively** (§8.6)            |
| `ERROR_CODES`                | `+ POSSIBLE_DUPLICATE`                                                                                                                      |
| Web navigation               | Workforce is enabled; Administration gains Programs, Positions, Work locations and Legal employer                                           |

### 1.3 Gaps closed by the design

1. **Payroll Staff profile access.**
   - **Today:** the built-in role holds `workforce.read` organization-wide.
   - **Fix:** sensitive tiers get separate permissions (§4.3), so payroll keeps basic profile
     access only **[Confirmed: read-only profile access]**.
2. **Linking defines SELF.**
   - **Why it matters:** linking an account to a Person decides what SELF means.
   - **Fix:** linking is treated like a privilege change (§4.6).
3. **Supervision is not permission.**
   - **Why it matters:** if a designation gave access, anyone who can designate could create
     access.
   - **Fix:** designations never confer access (§7).

## 2. Organization and programs

### 2.1 Entities

| Entity                                                                        | Status                                    | Purpose and rules                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Organization**                                                              | Phase 2 (2.1)                             | Singleton row, seeded by migration. **Protected:** legal name "Institute of Knowledge Foundation" **[Confirmed]**, time zone `America/Toronto` **[Confirmed]**. **Ordinary:** display name and short name. See §2.5                                                                                                                                                                                                    |
| **LegalEmployer**                                                             | Phase 2 (2.1)                             | **One seeded row:** legal name "Institute of Knowledge Foundation" **[Confirmed]**. Paid engagements reference it (§5.1). The table supports more rows in the future, but Phase 2 has no create or deactivate endpoint and the UI shows a single "Legal employer" page [Decision P36]. The last active legal employer cannot be deactivated. **Protected:** legal name and status. **Ordinary:** operating name (§2.5) |
| **Program**                                                                   | Phase 2 (2.1)                             | First-class, configurable: name, optional code, optional description, status, optional operational start and end dates (informational), optional work locations. **No seeded programs**; IOK enters IOK Masjid, IOK Islamic School, Weekend School, Full-Time Hifdh and others through the UI **[Confirmed: not hardcoded]**                                                                                           |
| **ProgramWorkLocation**                                                       | Phase 2 (2.1)                             | Optional many-to-many between programs and the work locations where they operate (informational; never affects access) [Decision P38]                                                                                                                                                                                                                                                                                  |
| **Position**                                                                  | Phase 2 (2.1)                             | Job or role title (Teacher, Imam, Office Administrator, Volunteer Helper…). Not tied to a program, so one "Teacher" position serves every program. Optional free-text category [Decision P3]                                                                                                                                                                                                                           |
| **WorkLocation**                                                              | Phase 2 (2.1)                             | A physical site (name and address). All sites use the organization time zone [Decision P47]                                                                                                                                                                                                                                                                                                                            |
| **Program association** ("Weekend School is administered through IOK Masjid") | **Deferred** [Decision P37]               | Not needed for any Phase 2 workflow. If IOK wants it recorded, a simple effective-dated `program_associations(program, related_program, relationship = ADMINISTERED_BY)` is added later. It is informational and never widens access. No hierarchy is introduced                                                                                                                                                       |
| **Department**                                                                | **Deferred (recommended)** [Decision P35] | See §2.3                                                                                                                                                                                                                                                                                                                                                                                                               |

Reference records are **deactivated, never deleted**:

- Deactivating one is refused (`409`, with counts) while current or upcoming assignments,
  engagements or scoped grants reference it.
- Every change bumps `version`, writes a revision and writes an audit event.

### 2.2 Representing IOK's programs [Proposal]

| Real-world unit                                                                        | Representation                                                                                                                    |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| IOK Islamic School                                                                     | Program (configured by IOK)                                                                                                       |
| IOK Masjid                                                                             | Program                                                                                                                           |
| Weekend School                                                                         | Program. That it is administered through IOK Masjid is not modelled in Phase 2 [Decision P37]; it stays its own workforce program |
| Full-Time Hifdh                                                                        | Program                                                                                                                           |
| A future educational, religious, administrative or community unit                      | A new program record; no code change                                                                                              |
| Organization-wide work (for example executive or office roles not tied to one program) | A program IOK creates for it (for example "IOK Administration"), or a nullable program [Decision P20]                             |

**Access follows each assignment's own program.** A School manager therefore sees a teacher's
School assignment but not their Weekend School or Masjid assignments (§7).

### 2.3 Departments: evaluated and recommended for deferral [Decision P35]

| Option                     | Effect                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Defer (recommended)** | No `departments` table, API, UI or `department_id` column in Phase 2. The DEPARTMENT scope stays in the enum with no resolver, so it covers nothing (it already does today). The application works with no department concept at all, which satisfies "must operate completely without a single Department record" structurally |
| B. Minimal hidden support  | Table, API and a nullable `assignments.department_id`, with the UI disabled. This costs a migration, endpoints, tests, a resolver and a parity test for something that is unused                                                                                                                                                |

**Future introduction (Option A) is additive:**

1. create the `departments` table;
2. add a nullable `assignments.department_id` column (a metadata-only change);
3. register a DEPARTMENT resolver;
4. activate DEPARTMENT in `ACTIVE_SCOPE_TYPES`.

No existing data changes. The spec's `Department` entity is retained as optional
(`HRMS-SPEC.md` §3, updated with the approved clarification).

### 2.4 Single-organization invariants (organization ids re-evaluated) [Decision P6]

**Recommendation:** one `organizations` row. **No `organization_id` columns** on workforce or
reference tables.

| Aspect                        | Analysis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Benefits                      | No redundant foreign keys or tenant predicates; no "wrong tenant" class of bug; simpler queries, indexes and contracts; matches "not multi-tenant SaaS" **[Confirmed]**                                                                                                                                                                                                                                                                                                                                                                                                 |
| Limitations                   | The schema cannot hold a second organization. Reports cannot group by organization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Future migration              | If IOK ever needed a second organization (unlikely, and not planned): add a nullable `organization_id`, backfill it with the singleton id in one statement per table, set it `NOT NULL` with a foreign key, then add tenant predicates. This is mechanical, but touches every query, so it would be a deliberate project, not a hidden cost now                                                                                                                                                                                                                         |
| How the invariant is enforced | (1) `organizations` has a `singleton` boolean column with a CHECK that it is true and a unique index, so a second row is impossible. (2) No API accepts an organization id. (3) Organization-scoped data is implicitly IOK's. (4) The legal identity used for payroll lives on `legal_employers`, which engagements reference explicitly, so no organization id is needed for pay. (5) The ORGANIZATION scope keeps meaning "all of IOK" **[Existing]**. (6) Inserting, deleting or re-keying the row is refused by a database guard outside reviewed migrations (§2.5) |

### 2.5 Protected organizational identity [Approved safeguard, 2026-11-04]

Legal identity is kept distinct from editable display and operating names. Ordinary organizational
administration (ADMIN, `organization.manage`) can never change it.

| Field                                                                                                                     | Class                                                                              | Who may change it                                          | How                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations.legal_name`                                                                                                | **Protected identity**                                                             | OWNER only (`organization.manage_identity`, non-delegable) | `PUT /organization/identity`: reason + typed confirmation of the new legal name; audited with old and new values (legal names of organizations are not personal data) |
| `legal_employers.legal_name`                                                                                              | **Protected identity**                                                             | OWNER only (`organization.manage_identity`)                | `PUT /organization/legal-employers/:id/identity`: same safeguards                                                                                                     |
| `legal_employers.status`, creating another legal employer                                                                 | **Protected identity**                                                             | Nobody through the API in Phase 2 [Decision P36]           | Reviewed migration only                                                                                                                                               |
| `organizations.timezone`                                                                                                  | **Security-sensitive setting** (drives every effective-date and scope computation) | Nobody through the API                                     | Reviewed migration only                                                                                                                                               |
| `organizations` singleton (`id`, `singleton`), inserting or deleting the row                                              | **Invariant**                                                                      | Nobody                                                     | Database guard; reviewed migration only                                                                                                                               |
| `organizations.display_name`, `short_name`; `legal_employers.operating_name`                                              | Ordinary                                                                           | `organization.manage` (OWNER, ADMIN)                       | `PATCH` with `version` (+ reason for the operating name)                                                                                                              |
| Programs, positions, work locations, program–location links; later document categories, qualification types, requirements | Ordinary configuration                                                             | `organization.manage`                                      | As in [`API-CONTRACTS.md`](API-CONTRACTS.md) §2                                                                                                                       |

**Layers of protection:**

1. **Contracts.** The ordinary `PATCH` schemas are strict and do not accept `legalName`,
   `timezone` or `status`. Sending them returns `400 VALIDATION_FAILED`.
2. **Permission.** `organization.manage_identity` is **non-delegable**.
   - The existing database rule means only the built-in OWNER role can hold it **[Existing]**.
   - So it can never be added to ADMIN or to a custom role, and no grant can confer it to a
     non-Owner.
   - Owners always use MFA **[Existing]**.
3. **Database (defence in depth).** Triggers on `organizations` and `legal_employers` reject:
   - changes to protected columns unless the transaction has set
     `iok.allow_legal_identity_change` (set locally only by the two Owner identity handlers);
   - time-zone changes and inserts or deletes unless `iok.allow_organization_settings_change`
     is set (reviewed migrations only).

   This follows the Phase 1 `iok.allow_system_role_change` pattern **[Existing]**. It guards
   against accidental code paths and ad-hoc SQL. It is not a defence against a compromised
   database owner.

4. **Audit.** `organization.identity_changed` and `organization.legal_employer.identity_changed`
   record the old and new values, the reason and the actor. Refusals are audited as
   `access.denied`.

## 3. Locations and naming [Decision P5, spec deviation D1]

- **The entity is `WorkLocation`** (table `work_locations`, field `workLocationId`; UI label
  "Work locations").
- **Why:** `location` is already used in `@iok/contracts` for validation error locations
  (`ValidationLocation`: body, query, params), and `Location` is an HTTP header. That is a
  genuine, if minor, ambiguity in contracts and logs.
- **Scope:** physical sites only. Remote or unspecified work has `workLocationId = null`.

## 4. Person

### 4.1 One identity [Confirmed]

One Person per human being, with or without an HRMS account. A Person may teach at IOK Islamic
School, teach Weekend School, do supply work, volunteer for IOK Masjid and supervise others, as
engagements and assignments of **one** record.

### 4.2 Minimal fields [Proposal]

| Field                                 | Tier                  | Notes                                                                                |
| ------------------------------------- | --------------------- | ------------------------------------------------------------------------------------ |
| `legalGivenNames`, `legalFamilyName?` | 1                     | Supports people with a single name                                                   |
| `preferredName?`                      | 1                     | The display name is derived (preferred name, else legal names)                       |
| `status`                              | 1                     | `ACTIVE`, `INACTIVE` or `MERGED` (record status; work status comes from engagements) |
| Work email and work phone             | 1                     | `person_contact_points` with purpose WORK                                            |
| `ageCategory`                         | — (drives protection) | `KNOWN_ADULT`, `KNOWN_MINOR` or `UNKNOWN`, chosen explicitly at creation (§4.4)      |
| `ageVerification`                     | 2                     | `UNVERIFIED` or `VERIFIED` (method, by whom, when)                                   |
| `dateOfBirth?`                        | 2                     | Only where needed [Decision P7]                                                      |
| Personal email and phone              | 2                     | Optional                                                                             |
| Emergency contacts                    | 2                     | Optional, minimal [Decision P8]                                                      |
| Linked account                        | 1 (summary)           | `hasAccount`. Account details only with `users.read` organization-wide               |

**Not collected in Phase 2** [Decision P9]: SIN, home address, banking, medical or health
information, and photographs. They are excluded from schemas, contracts, the UI and fixtures.

### 4.3 Information tiers [Proposal]

| Tier                              | Content                                                                                | Permission (covering the Person or record)                             |
| --------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1. Directory                      | Names, record status, work contacts, the program assignments the reader is entitled to | `workforce.read`                                                       |
| 2. Protected personal information | Date of birth, age verification, personal contacts, emergency contacts                 | `workforce.read_protected` (served by its own endpoint; reads audited) |
| 3. Age-protected records          | **Every** response about a Person whose effective age status is minor **or unknown**   | `workforce.read_minors`, in addition to the tier needed for the data   |
| 4. Workforce documents            | Metadata and content of non-restricted categories; qualifications                      | `documents.read`                                                       |
| 5. Restricted documents           | Categories marked restricted (for example a police vulnerable-sector check)            | `documents.read_restricted` (organization-wide only)                   |

- **No response mixes tiers.**
  - Contracts tag every field with its tier.
  - A contract test fails if a tier-2 field name appears in a tier-1 schema.
  - Field-level classification is the "privacy classification" of the model.
- **Self access:** see §4.7.

### 4.4 Age classification and minors [Proposal, Decision P7/P39]

The design separates five facts:

| Fact             | Storage                                                                                                                                                      | Notes                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Date of birth    | `person_protected_details.date_of_birth` (optional)                                                                                                          | Not collected for every worker                                           |
| Age category     | `persons.age_category`: `KNOWN_ADULT`, `KNOWN_MINOR` or `UNKNOWN`                                                                                            | **Required at creation.** No default, so the creator decides consciously |
| Age verification | `person_protected_details.age_verification_status` (`UNVERIFIED` or `VERIFIED`), plus method (`DOCUMENT_SIGHTED`, `DECLARATION`, `OTHER`), verifier and time | A declaration is not verification                                        |
| Known minor      | `KNOWN_MINOR`, or a date of birth under 18                                                                                                                   |                                                                          |
| Unknown age      | `UNKNOWN`, with no date of birth                                                                                                                             | **Treated as protected**                                                 |

**Effective age status** is evaluated at query time, in SQL, with the organization's
date-of-today parameter:

- **With a date of birth:** minor if under 18 [Decision P7], else adult.
  - If the date of birth contradicts the category (for example `KNOWN_ADULT` with a date of
    birth under 18), the **more protective** answer wins and the record is flagged
    `ageConflict` for review.
- **Without a date of birth:** `KNOWN_ADULT` gives adult; `KNOWN_MINOR` or `UNKNOWN` gives
  protected.
  - A `KNOWN_MINOR` without a date of birth never ages out automatically. Someone authorized
    must reclassify the record.

**Access behaviour, conservative by design:**

- **Visibility:** age-protected Persons (minor or unknown) are excluded **in SQL** from every
  list and detail response, unless `workforce.read_minors` covers them. A hidden Person returns
  `404`, so their existence is not revealed.
- **Unknown is protected:** unknown age never means adult. A Person created as `UNKNOWN`
  disappears from the view of readers without `workforce.read_minors`.
- **Reclassification:** changing `ageCategory`, or setting a date of birth that changes the
  effective status, requires `workforce.manage` **and** `workforce.read_minors`, both
  organization-wide, plus a reason. It is audited. So nobody can reveal a protected record by
  reclassifying it unless they can already see it.
- **Data minimization:** a date of birth is **not** needed for most adult staff. An authorized
  creator records `KNOWN_ADULT` (for example for employed adults) with verification
  `UNVERIFIED` or `VERIFIED` by sighting a document, without storing the date. A date of birth
  is collected only where a specific legal or operational need exists (for example
  age-specific rules for student volunteers, or a later payroll requirement), per
  [Decision P7].

### 4.5 History [Proposal]

| Kind              | Question it answers                  | Mechanism                                                                                                                                                                      |
| ----------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Effective history | When was it true?                    | Start and end dates on engagements, assignments, supervision and oversight. Ended rows are kept. `CANCELLED` marks entries made in error, which are kept too                   |
| Record history    | Who changed what, and when?          | `workforce_revisions`: an append-only snapshot per change, written in the same transaction. Protected fields go in a separate column. The audit event carries field names only |
| Decision history  | Who verified what, on what evidence? | Append-only verification tables (§10)                                                                                                                                          |

### 4.6 Linking a User account [Proposal]

**Schema:**

- `users.person_id uuid NULL` with a unique index and a foreign key to `persons(id)`
  (`ON DELETE RESTRICT`).
- **No backfill.** Existing Phase 1 accounts keep working with `person_id = NULL`.

**Never automatic:**

- an exact email match (work email always; personal email only for callers allowed to see
  personal contacts) is offered as a **suggestion** only;
- names are never matched.

**Link rules** (all checked inside one transaction holding the access-control lock
**exclusively**):

1. **Permissions:** the actor holds `workforce.manage`, `users.manage` and (decision B13-1,
   approved 2026-11-08, amending the Batch 2.5 rule) `workforce.read_protected`, all
   organization-wide. A link decides whose protected details and self-visible documents an
   account reads through `/me`, so only someone already allowed to read protected details
   organization-wide may make or remove one (security finding H1).
2. **Account control:** the actor can grant every role the account holds **[Existing rule]**.
   So only an Owner links an Owner's account, and an Admin cannot link a Payroll Staff account.
3. **No self-link:** the actor is neither the account nor the Person (the actor's own linked
   Person, if any).
4. **Account state:** the account is `INVITED` or `ACTIVE`, not `DEACTIVATED`.
5. **Person state:** the Person is `ACTIVE`.
6. **Visibility:** the Person is visible to the actor, including age protection, so linking
   cannot be used to probe hidden records.
7. **No existing link:** neither side is linked already (a unique index enforces this too).
8. **Reason:** required.
9. **Versions:** `users.version` and `persons.version` are checked and bumped. Bumping the
   account version voids pending MFA challenges **[Existing]**.

**Unlinking:**

- Same rules 1–3 (including B13-1), 8 and 9.
- In the same transaction, revoke every grant anchored to the old Person: ASSIGNED_PEOPLE
  grants, with reason `ACCOUNT_UNLINKED`.
- SELF coverage of the Person ends with the commit, because access is evaluated per request.
  Nothing that depended on the old identity survives the transaction.

**Audit:** `workforce.account.linked` and `workforce.account.unlinked`. Refusals are audited as
`access.escalation_blocked` (`own_account_link`).

### 4.7 Self access [Proposal, Decisions P10, P23]

An Employee, holding the SELF-scoped `workforce.read` and approved SELF additions, sees their
own:

- profile and protected details;
- engagements, assignments and supervisors' names;
- qualifications and verification state;
- documents only in categories marked `selfServiceVisibility = VISIBLE` (§9).

Self-editing is deferred to Phase 8. Age protection does not hide a person's own record from
themselves.

### 4.8 Duplicate detection and reconciliation [Proposal]

- **Deterministic candidates** [Decision P13]: a candidate shares one of:
  - a normalized full legal name;
  - an identical work or personal email or phone (normalized);
  - the same date of birth and family name.
- **On creation:** `409 POSSIBLE_DUPLICATE` with in-view candidate summaries and the matched
  rules, plus a single-use, 10-minute confirmation token bound to the payload.
  - Resubmitting with the token creates the Person and records a `CONFIRMED_DISTINCT` review.
  - Creating a Person requires organization scope.
  - Age-protected candidates the creator cannot see are reported only as "a possible match
    exists that you are not permitted to view; ask an authorized administrator". Creation is
    then held until someone with `workforce.read_minors` confirms.
- **Merge** (optional batch, [Decision P14]): `workforce.merge`, organization-wide.
  - It moves engagements, contacts, documents, qualifications and supervision from the source
    to the target. The source becomes `MERGED`.
  - **Refused when:**
    - both Persons are linked to different accounts;
    - the actor's own Person or account is involved;
    - age protection hides either Person from the actor.
  - **No automatic unmerge.** The revisions make every movement traceable.

### 4.9 Status [Proposal]

- **`INACTIVE`:**
  - requires no current or upcoming engagement;
  - never changes the linked account (account lifecycle stays in Users);
  - a warning is shown when the account is still active.
- **`MERGED`** is terminal.
- **Nothing is deleted.** Retention is [Decision P16].

## 5. Engagements

### 5.1 Definition [Confirmed + Proposal]

An Engagement is the **relationship** with IOK, never a specific program assignment.

| Kind             | Paid | Legal employer                              |
| ---------------- | ---- | ------------------------------------------- |
| `EMPLOYMENT`     | Yes  | Required: Institute of Knowledge Foundation |
| `TEMPORARY_PAID` | Yes  | Required: Institute of Knowledge Foundation |
| `VOLUNTEER`      | No   | None (database CHECK)                       |

- **Default employer.** When exactly one active legal employer exists (the confirmed case), the
  API **defaults** a paid engagement's employer to it and the UI shows no picker.
  - Supplying a different, non-existent or inactive employer is refused.
  - The column stays explicit, so Phase 6 pay groups can reference the employer
    **[Confirmed: abstraction kept]**.
- **Optional descriptive `employmentCategory`** for paid kinds [Decision P17].

### 5.2 Multiple assignments, one engagement [Confirmed]

One Person, one EMPLOYMENT engagement, two assignments (Weekday Teacher at IOK Islamic School;
Weekend Teacher at Weekend School). Adding the second assignment **never** requires or suggests
a second engagement. The UI's primary action on an existing engagement is "Add assignment".

### 5.3 Concurrent engagements: revised rules [Decision P15, revised]

Date overlap is **not** treated as proof of duplication.

| Situation                                                                                            | Handling                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assignments in several programs under one relationship                                               | Assignments under the same engagement (normal path)                                                                                                                                                                                                   |
| Paid employment and volunteering                                                                     | Different kinds: always allowed, no warning                                                                                                                                                                                                           |
| Permanent employment plus separately agreed temporary paid work (for example supply paid separately) | `EMPLOYMENT` + `TEMPORARY_PAID`: allowed, no warning                                                                                                                                                                                                  |
| Two concurrent EMPLOYMENT engagements (for example two genuinely separate contracts)                 | Allowed after **confirmation**: the API returns `409 POSSIBLE_DUPLICATE` (subject `engagement`) listing the existing engagement. Resubmitting with `concurrentEngagementJustification` (a reason) creates it. The justification is stored and audited |
| Two concurrent TEMPORARY_PAID or VOLUNTEER engagements                                               | The same confirmation flow                                                                                                                                                                                                                            |
| An accidental double submission                                                                      | `Idempotency-Key` header on create endpoints: a replay with the same key and payload returns the original result; the same key with a different payload gives `409`                                                                                   |
| Exactly identical engagement (same kind, employer and start date, still active)                      | The same confirmation flow, with a stronger message ("identical engagement exists")                                                                                                                                                                   |

There is **no** hard database exclusion constraint, so the `btree_gist` extension is not needed
(Decision P19 withdrawn).

### 5.4 Effective dates [Spec deviation D5; Proposal]

- **Dates are calendar dates.** `startDate` and an optional inclusive `endDate` are `DATE`
  values interpreted in **America/Toronto**.
- **Why dates rather than timestamps:** engagements and assignments begin and end on calendar
  days.
  - A date has no time-of-day, so it is **immune to daylight-saving transitions**.
  - A local day in Toronto is 23, 24 or 25 hours long; the date means "that whole local day"
    whatever its length.
- **Today:** "today" is computed once per request by the API from the injected `Clock` and the
  organization time zone (never the database session's `current_date`). Tests pin instants
  around midnight and around both DST changes.
- **Phase** is derived, never stored:
  - `UPCOMING` (start > today);
  - `CURRENT` (start ≤ today ≤ end, or no end);
  - `ENDED` (end < today).

  No background job is needed **[Confirmed: no worker unless justified]**.

- **Future-dated changes:** recorded in advance as ending the old record (end = D − 1) and
  starting the new one (start = D). For example, a position change from 1 January: A ends on
  31 December and B starts on 1 January. Both are visible immediately, as `CURRENT` and
  `UPCOMING`.
- **Corrections:** a `PATCH` with a reason corrects a mistake (for example a wrong start date).
  It writes a revision; the old value stays in record history.
- **`CANCELLED`** marks a record entered in error. It is kept but ignored.
- **Concurrent assignments:** overlapping date ranges are allowed (§6.2).
- **Relationship to later timestamps:**
  - Scheduling (Phase 3) occurrences and attendance events (Phase 4) are `timestamptz`.
  - An occurrence or event at instant _t_ is attributable to assignment _A_ if the
    **local date of _t_** (in America/Toronto) lies within _A_'s dates.
    - Overnight occurrences use their start's local date. The Phase 3 design will confirm
      this.
  - Workforce dates never move because of time-based records; attendance never edits
    assignments.
- **Grants keep timestamps:** role grants remain `timestamptz` **[Existing]**, because access
  needs exact instants.

### 5.5 What engagements are not

| Concept                | Answers                                                            | Phase           |
| ---------------------- | ------------------------------------------------------------------ | --------------- |
| Engagement             | Under what relationship, and with which legal employer?            | 2               |
| Assignment             | What work, in which program, in which position, where, under whom? | 2               |
| Compensation agreement | How is an engagement or assignment paid?                           | 6               |
| User account           | Can they sign in, and what may they do in the HRMS?                | 1 (linked in 2) |

Phase 2 contains no rates, pay types, deductions or calculations **[Confirmed]**.

## 6. Assignments

### 6.1 Fields [Proposal]

| Field                                      | Notes                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `engagementId` (+ denormalized `personId`) | A composite foreign key guarantees the person matches the engagement                          |
| `kind`                                     | `REGULAR` or `SUPPLY_POOL` (supply availability; Phase 3 schedules actual cover)              |
| `positionId`                               | Required, active                                                                              |
| `programId`                                | **Required** [Decision P20], active. Access, oversight and later scheduling are program-based |
| `workLocationId?`                          | Optional                                                                                      |
| `startDate`, `endDate?`                    | Within the engagement's dates (enforced by triggers on both tables)                           |
| `status`                                   | `ACTIVE` or `CANCELLED`; phase derived                                                        |
| `endReasonCategory?`                       | [Decision P18]                                                                                |

There is no `departmentId` in Phase 2 [Decision P35]. Revisions are written per change.

**Phase 4, Batch 4.1A amendment (Owner decisions H1–H3, 2026-11-20):** a position or program change is a **prospective transition** at its authoritative recorded instant. The database keeps the position and program over time in `assignment_context_history` (written by triggers; append-only), and a position change, like a program change, now needs its revision in the same transaction (`assignments_position_revision_guard`). No API field or behaviour of this section changes; retroactive position corrections are deferred. See `docs/phase-4/BATCH-4.1A-ARCHITECTURE.md`.

### 6.2 Overlaps [Confirmed]

- **No global prohibition.** Any number of overlapping assignments are allowed, across
  engagements and programs, including the same position in two programs.
- **Exact duplicates are soft-checked only:** the same engagement, position, program and kind
  with overlapping dates gives `409 POSSIBLE_DUPLICATE` and needs a confirmation reason.
- **Phase 3 owns overlap authorization.** Phase 2 provides the stable ids and dates it will
  reference.

### 6.3 Supply work [Proposal]

| Case                                               | Records                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Supply-only worker                                 | `TEMPORARY_PAID` → `SUPPLY_POOL` Teacher at IOK Islamic School                 |
| Permanent teacher who also covers, within salary   | One `EMPLOYMENT` → `REGULAR` Teacher + `SUPPLY_POOL` Teacher (same engagement) |
| Permanent teacher who also covers, paid separately | `EMPLOYMENT` → `REGULAR`; `TEMPORARY_PAID` → `SUPPLY_POOL`                     |

How supply is paid (hourly, daily, per shift, or included in salary) is a Phase 6
compensation question **[Confirmed]**.

## 7. Supervision and oversight (spec deviation D3, revised)

### 7.1 Three relationship types [Proposal, Decision P21 revised]

| Relationship                     | Table                                                   | Meaning                                                                                | Who may create or end it                                                   |
| -------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Assignment supervision**       | `supervision_relationships` with `assignment_id`        | X supervises Y's specific assignment (for example Hifdh teaching), for a period        | `assignments.manage` covering that assignment's program                    |
| **Person supervision** (general) | `supervision_relationships` with `supervisee_person_id` | X is Y's general supervisor across their work, for a period                            | `assignments.manage` **organization-wide** only, because it spans programs |
| **Program oversight**            | `program_oversight`                                     | X coordinates or oversees program P (role `COORDINATOR` or `SUPERVISOR`), for a period | `assignments.manage` organization-wide [Decision P45]                      |

- **Common to all three:** effective `startDate`/`endDate`, status `ACTIVE`/`CANCELLED`,
  optional `kind` (`PRIMARY` or `SECONDARY`), a reason, revisions and audit.
- **Temporary supervision** is the same relationship with an end date.
- **Volunteer supervisors:** any Person with a current engagement of any kind may supervise
  [Decision P33].

### 7.2 Relationships are not permissions [Confirmed]

- **A designation confers no access.** Being a supervisor or coordinator gives nothing in the
  system by itself.
- **Access needs an effective role grant:**
  - **ASSIGNED_PEOPLE** (covers people the grantee supervises; §8.2);
  - **PROGRAM** (covers a program's assignments).
- **Program oversight never feeds any scope.** Program access comes **only** from PROGRAM
  grants. The UI shows a hint when a coordinator has no matching grant, and the reverse, so
  the two can be reconciled by an administrator.

### 7.3 Safeguards [Proposal]

| Risk                                                                        | Safeguard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Self-supervision                                                            | A database trigger rejects supervisor = supervisee, and supervisor = the person of the supervised assignment                                                                                                                                                                                                                                                                                                                                                                                              |
| Self-designation                                                            | An actor cannot create, change or end a relationship in which **their own Person** is the supervisor, the supervisee, the assignment holder or the overseer (`403`, audited `access.escalation_blocked` / `self_supervision`)                                                                                                                                                                                                                                                                             |
| Circular supervision                                                        | **Person supervision:** a trigger refuses a relationship that would create a cycle among _current or overlapping_ person-level relationships (A → B → … → A; recursive check with depth cap 32). **Assignment supervision:** refused when the reverse relationship exists for an assignment in the **same program** over overlapping dates. Cross-program mutual supervision is allowed with a warning (A supervises B in School while B supervises A's Masjid volunteering is legitimate) [Decision P41] |
| Scoped manager names themselves supervisor to gain ASSIGNED_PEOPLE coverage | Self-designation is refused, and the ASSIGNED_PEOPLE grant itself needs organization-wide `roles.assign`                                                                                                                                                                                                                                                                                                                                                                                                  |
| A supervision row outliving its assignment                                  | Supervision dates must lie within the assignment's (trigger). Ending the assignment ends its supervision rows in the same transaction                                                                                                                                                                                                                                                                                                                                                                     |
| A stale supervisor after the account is unlinked                            | ASSIGNED_PEOPLE grants are revoked on unlink, and the resolver requires `users.person_id = scope_id`                                                                                                                                                                                                                                                                                                                                                                                                      |

## 8. Authorization: scopes

### 8.1 Active scopes in Phase 2

ORGANIZATION, SELF, **PROGRAM** and **ASSIGNED_PEOPLE**. DEPARTMENT is optional and inert
[Decision P35].

### 8.2 Coverage rules [Proposal]

Coverage is evaluated against **current or upcoming** records only: status ACTIVE and end date
null or ≥ today.

| Scope (`scope_id`)                        | Person covered when…                                                                                                                                                          | Assignment covered when…                                                                                                           | Fields visible                                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| ORGANIZATION (–)                          | Always                                                                                                                                                                        | Always                                                                                                                             | Everything permitted by tier                                                                                              |
| SELF (–)                                  | The actor's linked Person                                                                                                                                                     | The actor's own                                                                                                                    | Own record (§4.7)                                                                                                         |
| PROGRAM (program id)                      | The Person has a current or upcoming assignment in that program                                                                                                               | Its `programId` = scope id                                                                                                         | Directory profile + **only that program's assignments**, their engagements (kind, dates, employer), and their supervision |
| ASSIGNED_PEOPLE (grantee's own Person id) | A started, current supervision relationship names the grantee as supervisor, **either** of one of the Person's current or upcoming assignments **or** of the Person generally | Assignment supervision: that assignment. Person supervision: every current or upcoming assignment of the supervisee [Decision P40] | Directory profile + covered assignments only                                                                              |

**Never inherited:**

- program oversight;
- the program–location links;
- ended assignments (no access after the end date [Decision P22]);
- the deferred program associations.

**Age-protected Persons** need `workforce.read_minors` coverage as well. This is evaluated in
the same predicate.

### 8.3 Cross-program isolation [Confirmed requirement]

A worker in School, Weekend School and Masjid is visible to each program's manager. Each sees
**only their own program's assignments**:

- **Where:** assignments are filtered in SQL with the same predicate in lists, details,
  engagement views, history and documents.
- **Engagement views:** an engagement is shown only with its covered assignments, and is
  omitted if it has none in scope.
- **Record history:** shows revisions only for entities the reader covers. Person-level
  revisions show tier-1 fields only. For unit-scope readers, assignment and assignment
  supervision revisions appear only in the assignment's current program context (each
  revision's recorded program equals the assignment's program now), and a transfer's reason is
  withheld [Batch 2.8 review Q1, Q2].
- **Supervision and oversight names:** a unit-scope reader sees a supervisor or designated
  Person named only when their `workforce.read` covers that Person (with `read_minors` for
  age-protected Persons) or it is their own Person; assignment supervision that ended before the
  assignment's latest transfer is hidden from them [Batch 2.8 review R1, R7].
- **Documents:** a document may be linked to an assignment (optional `assignmentId`).
  - Program-scoped readers see documents linked to covered assignments, plus person-level
    documents of non-restricted categories marked `programVisible`.
  - Restricted categories never pass through unit scopes [Decision P23].

### 8.4 Implementation [Implemented in Batch 2.8]

Implemented as designed, with the clarifications recorded in `BATCH-2.8-NOTES.md`: `covers()`
is `AuthorizationService.grantsCover` with the PROGRAM and ASSIGNED_PEOPLE resolvers and the
target's facts; `listPredicate()` is the SQL in `apps/api/src/workforce/scope-coverage.ts`; the
parity test is `apps/api/test/scope-parity.int-spec.ts`.

1. **Single resource:** `authz.assert(auth, permission, target)` loads the target's _scope
   facts_ once per request in one SQL statement:
   - for each relevant current assignment: program id and supervisor person ids;
   - person-level supervisor ids;
   - the effective age status.

   Each grant's resolver then checks membership.

2. **Lists:** `listPredicate(grant, subjectAlias)` returns a parameterized `Prisma.Sql`
   `EXISTS (…)` fragment.
   - Grants holding the permission are OR'ed; ORGANIZATION gives `TRUE`; nothing gives
     `FALSE`.
   - The age-protection predicate is AND'ed.
   - Nothing is filtered in memory **[Existing convention]**.
3. **Field narrowing:** sub-resource queries (assignments, engagements, supervision, documents,
   history) apply the **assignment-level** predicate, not just the person-level one.
4. **Parity test:**
   - a seeded random generator builds people, engagements, assignments, supervision, ages and
     grants;
   - for every combination, list inclusion must equal `covers` at the person level **and**
     the assignment level;
   - any divergence fails CI.
5. **Fail closed:** unknown scopes, missing or inactive scope rows, mismatched `scope_id`
   anchors and resolver errors never allow.

### 8.5 Escalation safeguards [Proposal]

| Operation                                                                                  | Check (inside the transaction, after locks)                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assignment transfer or program reassignment                                                | `assignments.manage` must cover **both** the old and the new program. A manager cannot pull work into, or push it out of, their program                                            |
| Creating an assignment                                                                     | Coverage of the new program, plus `workforce.read` covering the Person (the Person must be visible, including age protection)                                                      |
| Correcting or reinstating an ended assignment (moving the end date forward or clearing it) | **Organization scope only**, because ended assignments are outside every unit scope                                                                                                |
| Ending or cancelling                                                                       | Coverage of the assignment, which must be current or upcoming                                                                                                                      |
| Account linking                                                                            | §4.6                                                                                                                                                                               |
| Role grants (scoped)                                                                       | Organization-wide `roles.assign`, unchanged delegation rules, a scope-reference trigger (an active program; ASSIGNED_PEOPLE anchored to the grantee's own Person). Never one's own |
| Supervisor designation                                                                     | §7.3                                                                                                                                                                               |
| Person deactivation and reactivation                                                       | `workforce.manage` organization-wide (+ `workforce.read_minors` for age-protected)                                                                                                 |
| Program deactivation                                                                       | `organization.manage`; refused while current or upcoming assignments or unrevoked PROGRAM grants reference it                                                                      |
| Expired assignments                                                                        | Outside unit scopes immediately after their end date (today computed per request)                                                                                                  |
| Expired role grants                                                                        | Ignored by `loadGrants` **[Existing]**                                                                                                                                             |
| Concurrent permission changes                                                              | See §8.6                                                                                                                                                                           |

### 8.6 Transactions and races [Proposal]

- **Every workforce mutation** runs in one transaction:
  1. take the access-control advisory lock in **shared** mode (`pg_advisory_xact_lock_shared`);
  2. lock the Person row (`FOR UPDATE`);
  3. **re-read the actor's grants and session state** inside the transaction;
  4. re-evaluate coverage of the old and new state;
  5. write the change, the revision and the audit event.
- **Grant and role changes, linking and unlinking** take the same lock **exclusively**
  **[Existing]**.
- **Effect:**
  - a grant revocation cannot interleave with a scoped mutation. Either the revocation commits
    first (and the mutation sees it and is refused), or it waits for the mutation;
  - workforce mutations do not serialize with each other, beyond the per-Person row lock.
- **Lock order:** access-control lock → `users` → `persons` (ascending id when two are
  involved) → engagements → assignments → supervision → contacts and protected details →
  documents and qualifications → `user_role_grants`.

## 9. Documents

### 9.1 Model [Spec deviation D6; Proposal]

| Entity                     | Notes                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DocumentCategory`         | `restricted` (needs `documents.read_restricted`); `selfServiceVisibility` (`HIDDEN` or `VISIBLE`; default HIDDEN for restricted categories); `programVisible` (whether program-scoped readers may see person-level documents of this category); `requiresExpiry`. No seeded categories [Decision P26] |
| `WorkforceDocument`        | Person, category, optional `assignmentId` (program context), title, status (`ACTIVE` or `ARCHIVED`), current version                                                                                                                                                                                  |
| `WorkforceDocumentVersion` | **Fully immutable:** storage provider + opaque key, SHA-256, size, verified media type, sanitized filename, issued and expiry dates, uploader, scan status                                                                                                                                            |
| `DocumentVerification`     | **Append-only** decisions per version: `VERIFIED`, `REJECTED` or `REVOKED`, decider, time, method, note. The current state is the latest decision                                                                                                                                                     |

### 9.2 Access [Proposal]

| Who                                             | What                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `documents.read` covering                       | Non-restricted categories (program-scoped: as §8.3)                                                    |
| `documents.read_restricted` (organization-wide) | Restricted categories                                                                                  |
| Self                                            | Own documents in `VISIBLE` categories only. Restricted categories are hidden by default [Decision P23] |
| Upload, new version, archive                    | `documents.manage` covering (+ `read_restricted` for restricted categories)                            |
| Verify, reject, revoke                          | `documents.verify` covering. Never the uploader of that version, never the Person themselves           |
| Every download                                  | Audited (`workforce.document.downloaded`)                                                              |

### 9.3 Storage and security [Implemented in Batch 2.10; Decisions P28 (partly), P29, P30 (open), P43]

**Principle:** Google Drive stores document bytes. PostgreSQL stores structured records and
evidence. HRMS owns authorization and workflow. All access goes through the provider-independent
`DocumentStore` (`apps/api/src/documents/storage/`); there are no manually pasted Drive links.

| Environment       | Storage (`DOCUMENT_STORAGE`)                              | Status                                                                                                                                                                                                                                                               |
| ----------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automated tests   | `memory` (`MemoryDocumentStore`) and a mocked Drive API   | Implemented                                                                                                                                                                                                                                                          |
| Local development | `local` (`LocalDocumentStore`, a git-ignored folder)      | Implemented; refused in production                                                                                                                                                                                                                                   |
| Production        | `google_drive` (`GoogleDriveDocumentStore`, Drive API v3) | Implemented, **not enabled**. Production refuses `memory` and `local` at startup; with `none` (the default) or without the Owner's approval **and** an approved malware scanner, every document route answers `503 SERVICE_UNAVAILABLE`. No scanner exists yet (P30) |

**Google Drive identity (approved 2026-11-07, subject to IOK's Workspace supporting it):**

- a dedicated Google Cloud service account, a member of **one** HRMS Shared Drive as
  **Contributor** (`writer`); no domain-wide delegation (the token request never names a user);
- OAuth scope `drive.file` only, with **no automatic fallback** to a broader scope or a higher
  Shared Drive role. Whether `drive.file` suffices must be verified against a synthetic test
  Shared Drive (`docs/GOOGLE-WORKSPACE-SETUP.md`); a missing capability is reported for review;
- Contributor can create but not move or delete; it **can still edit** existing files, so the
  role alone does not make evidence immutable. The safeguards below compensate.

**Safeguards implemented:**

- one Drive file per document version, named by an opaque HRMS key (`doc-<uuid>`), never the
  user's file name; `appProperties` carry the HRMS marker, the key and the SHA-256;
- `supportsAllDrives=true` on every call; no delete, move, update, permission or sharing call
  exists in the adapter (no public links);
- a **storage-boundary check** on every read: the file must be in the configured Shared Drive
  (and folder), not trashed, carry the HRMS marker and the expected key. A file ID alone is
  never proof of authorization: content is only reachable through a version of a document the
  caller is authorized to read;
- SHA-256 and size are checked at upload (Drive's `sha256Checksum`) and on **every download**
  against the database; a missing, altered, trashed or out-of-boundary file gives `503` and an
  audited `workforce.document.content_unavailable` event, never the bytes;
- retries with exponential backoff and jitter on 429, 5xx and Drive rate-limit 403s; a create
  is never repeated blindly (the key is looked up first, so a lost response does not create a
  duplicate file); revoked credentials (`invalid_grant`) fail fast as `503`;
- errors carry fixed messages only: never provider bodies, tokens, keys, names or content.

**Drive and PostgreSQL are never updated atomically.** The protocol:

1. authorize first (no bytes are written for a caller who could not save the record);
2. record a `PENDING` storage object (opaque key, digest, size) in its own committed write;
3. write the bytes to the store;
4. save the provider reference, then commit document, version and audit in one transaction
   that re-checks authorization under locks and marks the object `COMMITTED`;
5. on any failure after step 2, mark the object `ORPHANED` (best effort; stale `PENDING`
   objects are found by reconciliation). Only a `COMMITTED` object can back a version
   (database trigger), so an orphan is never readable as an HRMS document.

Reconciliation (`iok-cli documents-reconcile [--verify]`) marks interrupted uploads, recovers
lost references by key, reports orphans awaiting an administrator and Drive files no database
row knows (for example after a database restore to an earlier point), and with `--verify`
checks every committed object. It never deletes or moves anything; cleanup is a documented
manual procedure for a separately authorized Shared Drive administrator, recorded with
`iok-cli documents-resolve-orphan` (audited).

**Production requirements still open before any real personnel document is stored** (P28
partly decided, P30 open): Canadian data residency (not relaxed without IOK's explicit
approval), Workspace edition capabilities, Shared Drive configuration, final authentication
setup, retention and version protection, independent backups (the database backup does not
include the files), credential management, recovery procedures, and a reviewed malware
scanner. Until then versions record `scanStatus = NOT_SCANNED`.

**Upload validation, a necessary but not sufficient safeguard:**

- size limit 10 MB, enforced while streaming the multipart body (bounded memory) [P29];
- media type verified by content signature **and** a complete-file trailer check (PDF
  `%%EOF`, PNG `IEND`, JPEG `FFD9`); a declared type that disagrees is refused;
- PDF, JPEG or PNG only; 30 uploads per user per 10 minutes [P29];
- filename sanitized (last segment, safe characters, the detected extension); server-generated
  keys; no user-supplied paths;
- duplicate content (same SHA-256 as the current version) refused.

**These checks do not make a file safe.** HRMS does not scan for malware.

**Download:** through the API only, after authorization and integrity checks;
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`
and a sandboxing `Content-Security-Policy`; audited (`workforce.document.downloaded`).

**Future storage migration:** each stored object records its provider and key; a migration
copies objects, verifies SHA-256, then switches provider per object, in batches, with no
metadata loss.

## 10. Qualifications and eligibility (spec deviation D4, revised)

| #   | Concept                                                                           | Table                                                                                                               | Mutability                                                                                                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Qualification type                                                                | `qualification_types`                                                                                               | Versioned reference data                                                                                                                                                                                                                                                                                                                  |
| 2   | Qualification record (the claim: type, issuer, issued and expiry dates, evidence) | `person_qualifications`                                                                                             | Mutable with `version` + revisions. Any change to type, dates or evidence bumps `version`                                                                                                                                                                                                                                                 |
| 3   | **Verification decision**                                                         | `qualification_verifications`                                                                                       | **Append-only.** Each decision records: qualification id **and the qualification version it verified**, decision (`VERIFIED`, `REJECTED` or `REVOKED`), method (`DOCUMENT_REVIEWED`, `ORIGINAL_SIGHTED`, `ISSUER_CONFIRMED` or `OTHER`), evidence document version ids, decider, time, note, and the expiry date as it was at that moment |
| 4   | Eligibility requirement                                                           | `eligibility_requirements`                                                                                          | Effective-dated (`startDate`/`endDate`), versioned. Applies by position, program and/or engagement kind                                                                                                                                                                                                                                   |
| 5   | Current derived eligibility                                                       | Computed (no table)                                                                                                 | A Person meets a requirement today if a qualification of the required type has a latest decision `VERIFIED` **for its current version**, and its expiry date is null or ≥ today                                                                                                                                                           |
| 6   | Historical eligibility assessment                                                 | `eligibility_assessments`, **deferred** to the phase that first makes eligibility decisions (3 or 5) [Decision P44] | Will snapshot requirement version + verification ids + outcome                                                                                                                                                                                                                                                                            |

- **Expiry never rewrites history.** A later expiry changes the _current derived_ state to
  EXPIRED. The verification decision stays exactly as recorded.
- **Edits void current verification without erasing it.** Editing a qualification (for
  example correcting its expiry) makes it unverified for its new version. The old decision
  remains, tied to the old version.
- **Phase 2 displays only:** met, missing, unverified, expiring soon and expired. It enforces
  nothing on assignments, scheduling or volunteering **[Confirmed]**. Student-volunteer
  eligibility and certificates are Phase 5.

## 11. Frontend information architecture [Proposal]

### 11.1 Navigation

**Workforce:**

| Item                      | Visible with (UX only; the API decides)                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Directory                 | `workforce.read` at a non-SELF scope                                                                         |
| People: create, profile   | Profile via the Directory. "Add person" needs `workforce.manage` organization-wide                           |
| Engagements & assignments | `workforce.read` at a non-SELF scope. A filterable assignment list per program (program managers start here) |
| My team                   | ASSIGNED_PEOPLE or PROGRAM `workforce.read` (a pre-filtered assignment view)                                 |
| My record                 | SELF `workforce.read` and a linked Person                                                                    |

**Administration:**

| Item                                                      | Visible with                             |
| --------------------------------------------------------- | ---------------------------------------- |
| Programs                                                  | `organization.read`                      |
| Positions                                                 | `organization.read`                      |
| Work locations                                            | `organization.read`                      |
| Legal employer                                            | `organization.read` (single-record page) |
| Departments                                               | Hidden unless approved [Decision P35]    |
| Document categories, qualification types and requirements | `organization.read` (from Batch 2.11)    |
| Users, Invitations, Roles & Permissions, Audit log        | Existing **[Existing]**                  |
| Duplicate review                                          | `workforce.merge` (if approved)          |

**Programs** is the main administrative grouping. A program page shows:

- its details;
- work locations;
- current assignments (filtered for the reader);
- oversight designations;
- holders of PROGRAM-scoped grants (for administrators with `grants.read`).

### 11.2 Person profile sections

Each section is clearly separated and loaded on demand:

1. **Identity:** names, record status, age category badge, work contacts.
2. **Relationships:** engagements (kind, legal employer, dates, phase).
3. **Program assignments:** grouped by program; position, location, dates, phase.
4. **Supervisors:** assignment and general supervisors, and program oversight.
5. **Personal details** (protected): collapsed; "Show protected details" calls the audited
   endpoint.
6. **Documents & qualifications:** with verification history.
7. **Linked account:** summary; link and unlink for authorized administrators.
8. **History:** record revisions, tier-filtered.

### 11.3 Rules

- The Phase 1 design system is used as is **[Existing]**.
- **Mobile:** one task per dialog; date inputs with an "America/Toronto" note; tables from
  768 px and cards below.
- **Accessibility:** axe on every page and dialog.
- No example program names in code or seed data.
- Self-service is read-only in Phase 2.

## 12. Cross-phase compatibility

| Later need                                                                                                                                                                                      | Phase 2 provision                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 3:** staff in several programs; temporary supply; different supervisors; overlapping windows; explicit overlap authorization; assignment-specific shift occurrences                     | Stable assignment ids per program; `SUPPLY_POOL` assignments; assignment and person supervision; overlapping assignments allowed; ids and dates for `OverlapAuthorization(assignmentA, assignmentB, validFrom, validTo)`; local-date attribution rule (§5.4)                                                                                                             |
| **Phase 4:** one clock-in covering several eligible assignments; one physical timeline; assignment attribution; PRESENCE confirmations; salaried staff who clock in; unscheduled attendance     | Attendance attaches to `personId` (the physical timeline) and allocates to `assignmentId`s that are current on the event's local date. Policy precedence (assignment → position → department → organization) works with position and program ids; departments are optional and absent from the chain until approved. Nothing in Phase 2 ties attendance mode to pay type |
| **Phase 5:** paid staff who volunteer; volunteers without accounts; student volunteers; program-based service; supervisor verification; historical evidence                                     | `VOLUNTEER` engagements beside paid ones; Persons without accounts; age classification and protection; program-required assignments; supervision relationships; append-only verification pattern reusable for service approvals                                                                                                                                          |
| **Phase 6:** one legal employer; several assignments per engagement; assignment-specific compensation; employment and volunteering together; effective-dated pay; Payroll Staff least privilege | Explicit `legal_employer_id` on paid engagements; assignment ids for compensation agreements; volunteer engagements identifiable by kind (no pay may attach); calendar-date effective periods compatible with effective-dated agreements; tiered profile access                                                                                                          |

Nothing in Phase 2 calculates hours, pay, attendance or service credit.
