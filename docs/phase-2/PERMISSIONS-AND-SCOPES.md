# Phase 2 Permission and Scope Matrix (Revision 2)

Status: **approved baseline (2026-11-04) for the Batch 2.1 decisions; the rest is a proposal
until its batch gate.** Nothing is activated until the named batch is approved and
merged. No reserved permission is activated silently: each activation is listed here, put in
its batch's migration, and pinned by the catalogue test.

These Phase 1 rules are unchanged **[Existing]**:

- deny by default;
- fresh grants on every request;
- delegation rules and account control;
- last-Owner protection;
- MFA for every non-SELF grant;
- built-in roles changed only by a reviewed migration;
- the four built-in roles (OWNER, ADMIN, EMPLOYEE, PAYROLL_STAFF) and custom roles.

## 1. Scopes

Batch 2.8 status: PROGRAM and ASSIGNED_PEOPLE are **implemented** (decisions P40, P22, P11 and
P24 approved 2026-11-06); see `BATCH-2.8-NOTES.md` for the resolver, predicate and narrowing
details. DEPARTMENT remains inert and cannot be granted.

| Scope           | Phase 2 status                                     | `scope_id`                      | Covers (current or upcoming records only)                                                                                             |
| --------------- | -------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| ORGANIZATION    | Active **[Existing]**                              | —                               | Everything, subject to tiers                                                                                                          |
| SELF            | Active; extended to the linked Person in Batch 2.5 | —                               | One's own account, and one's own Person and its records                                                                               |
| PROGRAM         | **Active from Batch 2.8**                          | Active program id               | People with a current or upcoming assignment in that program, and **only those assignments** (plus their engagements and supervision) |
| ASSIGNED_PEOPLE | **Active from Batch 2.8**                          | The **grantee's own** Person id | People whose assignment, or who themselves, the grantee currently supervises (started, not ended), and only the covered assignments   |
| DEPARTMENT      | **Inert** (no resolver; cannot be granted)         | —                               | Nothing, unless departments are approved [Decision P35]                                                                               |

- **Age protection:** age-protected Persons (minor or unknown age) are excluded unless
  `workforce.read_minors` covers them. One's own record is exempt.
- **Ended assignments** give no unit-scope access [Decision P22].
- **Program oversight designations** never give access.

## 2. Catalogue changes

### 2.1 Reserved keys activated

| Key                  | Allowed scopes after Phase 2                                   | Activated in                                    | Notes                                                                                                  |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `workforce.read`     | Org, Program, Assigned, Self (Dept stays listed but inert)     | 2.3 (Org, Self); unit scopes evaluable from 2.8 | Tier 1 only                                                                                            |
| `workforce.manage`   | **Org only** (narrowed from Org, Dept, Program) [Decision P32] | 2.3                                             | Persons, contacts, engagements, age reclassification (+ `read_minors`), deactivation                   |
| `assignments.manage` | Org, Program (Dept inert)                                      | 2.4 (Org); Program from 2.8                     | Assignments, assignment supervision (Program scope); person supervision and program oversight need Org |

### 2.2 New keys

| Key                            | Allowed scopes               | Sensitivity | Delegable           | Batch | Purpose                                                                                                                                                                                                                                                 |
| ------------------------------ | ---------------------------- | ----------- | ------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization.read`            | Org                          | Standard    | Yes                 | 2.1   | Organization, legal employer, programs, positions, work locations (administration pages)                                                                                                                                                                |
| `organization.manage`          | Org                          | Restricted  | Yes                 | 2.1   | Edit the organization's display and short names and the legal employer's operating name; create, edit, deactivate programs, positions, locations; later categories, qualification types, requirements. **Never** legal identity, time zone or singleton |
| `organization.manage_identity` | Org                          | Restricted  | **No (OWNER only)** | 2.1   | Change protected legal identity: the organization's legal name and the legal employer's legal name (ARCHITECTURE §2.5)                                                                                                                                  |
| `workforce.read_protected`     | Org, Program, Assigned, Self | Restricted  | Yes                 | 2.3   | Tier 2: date of birth, age verification, personal contacts, emergency contacts                                                                                                                                                                          |
| `workforce.read_minors`        | Org, Program, Assigned       | Sensitive   | Yes                 | 2.3   | Tier 3: Persons who are minors **or of unknown age**                                                                                                                                                                                                    |
| `documents.read`               | Org, Program, Assigned, Self | Sensitive   | Yes                 | 2.10  | Tier 4: non-restricted documents, qualifications, verification history                                                                                                                                                                                  |
| `documents.read_restricted`    | Org                          | Restricted  | Yes                 | 2.10  | Tier 5: restricted categories                                                                                                                                                                                                                           |
| `documents.manage`             | Org, Program                 | Sensitive   | Yes                 | 2.10  | Upload, version, archive; record qualifications                                                                                                                                                                                                         |
| `documents.verify`             | Org, Program                 | Sensitive   | Yes                 | 2.10  | Verify, reject or revoke documents and qualifications (never one's own or one's own upload)                                                                                                                                                             |
| `workforce.merge`              | Org                          | Restricted  | Yes                 | 2.12  | Reconcile duplicate Persons                                                                                                                                                                                                                             |

**Picker access** uses `@RequireAnyPermission` (pinned by the route-protection test).
`GET /organization/reference` is available to holders of any of `organization.read`,
`workforce.read`, `assignments.manage` or `documents.manage` at an evaluable scope. It returns
minimal lists only.

### 2.3 Still reserved after Phase 2

`schedules.*`, `attendance.*`, `kiosks.manage`, `volunteers.*`, `compensation.*`,
`payroll.*`, `leave.*`, `reports.read`, `settings.*`.

## 3. Built-in roles: least privilege (revised [Decision P12])

| Permission                     | OWNER (Org)            | ADMIN (Org)                        | EMPLOYEE (Self)                        | PAYROLL_STAFF (Org)      |
| ------------------------------ | ---------------------- | ---------------------------------- | -------------------------------------- | ------------------------ |
| `organization.read`            | ✓ auto                 | ✓ proposed                         | —                                      | —                        |
| `organization.manage`          | ✓ auto                 | ✓ proposed                         | —                                      | —                        |
| `organization.manage_identity` | ✓ auto (non-delegable) | **— (cannot hold: non-delegable)** | —                                      | —                        |
| `workforce.read`               | ✓ (has)                | ✓ (has)                            | ✓ (has; own)                           | ✓ (has): **tier 1 only** |
| `workforce.manage`             | ✓ (has)                | ✓ (has)                            | —                                      | —                        |
| `assignments.manage`           | ✓ (has)                | ✓ (has)                            | —                                      | —                        |
| `workforce.read_protected`     | ✓ auto                 | **—** (via a custom role)          | ✓ proposed (own)                       | —                        |
| `workforce.read_minors`        | ✓ auto                 | **—** (via a custom role)          | — (own record always visible)          | —                        |
| `documents.read`               | ✓ auto                 | ✓ proposed (non-restricted)        | ✓ proposed (own, `VISIBLE` categories) | —                        |
| `documents.manage`             | ✓ auto                 | ✓ proposed                         | —                                      | —                        |
| `documents.read_restricted`    | ✓ auto                 | **—**                              | —                                      | —                        |
| `documents.verify`             | ✓ auto                 | **—** (via a custom role)          | —                                      | —                        |
| `workforce.merge`              | ✓ auto                 | **—** (via a custom role)          | —                                      | —                        |

### Why each role gets what it gets

| Role              | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OWNER**         | Keeps the existing model: every organization-level permission. Safeguards still apply: audited sensitive reads, reasons, no self-acts (self-grant, self-link, self-supervision, self-verification), last-Owner protection                                                                                                                                                                                                           |
| **ADMIN**         | Ordinary administration (approved, P12a): programs, positions, work locations and ordinary organizational configuration, but **never** legal identity, the time zone or the singleton; people, engagements and assignments of **adults** (tier 1); non-restricted paperwork. Not protected details, minors or unknown age, restricted documents, verification authority or merge. Those are granted explicitly through custom roles |
| **EMPLOYEE**      | Own data only: own record, protected details and self-visible documents. Read-only                                                                                                                                                                                                                                                                                                                                                  |
| **PAYROLL_STAFF** | Unchanged **[Confirmed]**: tier-1 profile (names, work contacts, engagements with legal employer, assignments, positions, programs) for payroll preparation. No protected details, minors, documents or writes. Phase 6 needs (for example paying an employed minor, or an address) are [Decision P25]                                                                                                                              |

**Consequence of the narrower Admin, and why it is intended:**

- An Admin can create a Person classified `KNOWN_MINOR` or `UNKNOWN`, but the record then
  leaves the Admin's view.
- Minors' records are managed by people holding `workforce.read_minors`, through a
  "Safeguarding Officer"-type role.

### Recommended custom roles

These are documented, not seeded [Decision P24].

| Role                 | Scope           | Permissions                                                                                                                                |
| -------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| HR Officer           | ORGANIZATION    | `workforce.read`, `workforce.manage`, `workforce.read_protected`, `documents.read`, `documents.manage`, `documents.verify`                 |
| Safeguarding Officer | ORGANIZATION    | `workforce.read`, `workforce.read_minors`, `workforce.read_protected`, `documents.read`, `documents.read_restricted`, `documents.verify`   |
| Program Manager      | PROGRAM         | `workforce.read`, `assignments.manage`, `documents.read`; optional `documents.verify`, `workforce.read_protected`, `workforce.read_minors` |
| Supervisor           | ASSIGNED_PEOPLE | `workforce.read`; optional `documents.read`                                                                                                |
| Records Reconciler   | ORGANIZATION    | `workforce.read`, `workforce.read_minors`, `workforce.merge`                                                                               |

The `documents.*` permissions and the ADMIN and EMPLOYEE additions above were **applied in Batch 2.10** (P12c and EMPLOYEE SELF read approved 2026-11-07). Restricted categories need organization-wide `documents.read_restricted`, which is also required to change a restricted category's visibility (security review H1). Self-service document reads use `/me/documents`.

Each requires MFA, because each is a non-SELF grant **[Existing]**. Delegation stays unchanged:
only someone who holds every permission of the role organization-wide can grant it.

## 4. Endpoint × permission × scope

Notation:

- **Org:** held organization-wide.
- **Cov(x):** held at a scope covering _x_; age protection applies to Persons.
- **Any:** held at an evaluable scope; the list is SQL-filtered.

| Area           | Operation                                                                                                                                  | Requirement                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Organization   | Change legal identity (organization legal name; legal employer legal name)                                                                 | `organization.manage_identity` Org (**OWNER only**) + reason + typed confirmation. Time zone, employer status and singleton: reviewed migration only                                                                                       |
|                | View organization, legal employer, programs, positions, locations                                                                          | `organization.read` Org                                                                                                                                                                                                                    |
|                | Edit the organization or legal employer; create, edit, deactivate or reactivate programs, positions, locations; link programs to locations | `organization.manage` Org                                                                                                                                                                                                                  |
|                | Pickers (`/organization/reference`)                                                                                                        | Any of the four permissions above (Any)                                                                                                                                                                                                    |
|                | Program page: assignments list                                                                                                             | `workforce.read` Cov(program); shows only covered assignments                                                                                                                                                                              |
| People         | Directory                                                                                                                                  | `workforce.read` Any; scope and age filters in SQL                                                                                                                                                                                         |
|                | Profile                                                                                                                                    | `workforce.read` Cov(person); assignments narrowed                                                                                                                                                                                         |
|                | Protected details: read                                                                                                                    | `workforce.read_protected` Cov(person) (audited)                                                                                                                                                                                           |
|                | Protected details: write, including date of birth and age verification                                                                     | `workforce.manage` Org + `workforce.read_protected` Org (+ `read_minors` Org if age-protected, or if the change affects the age status)                                                                                                    |
|                | Create a Person (age category required)                                                                                                    | `workforce.manage` Org                                                                                                                                                                                                                     |
|                | Edit names or work contacts; deactivate; reactivate                                                                                        | `workforce.manage` Org (+ `read_minors` Org if age-protected)                                                                                                                                                                              |
|                | Age reclassification                                                                                                                       | `workforce.manage` Org + `workforce.read_minors` Org + reason                                                                                                                                                                              |
|                | Record history                                                                                                                             | `workforce.read` Cov(person); revisions filtered by entity coverage and, for unit scopes, the assignment's current program context (transfer reasons withheld; 2.8 review Q1, Q2); protected snapshots need `workforce.read_protected` Org |
| Account link   | Suggestions, link, unlink                                                                                                                  | `workforce.manage` Org + `users.manage` Org + account control + Person visible; never own account or own Person                                                                                                                            |
| Engagements    | Read                                                                                                                                       | `workforce.read` Cov(person); only engagements with covered assignments for unit scopes                                                                                                                                                    |
|                | Create (concurrent confirmation), correct, end, cancel                                                                                     | `workforce.manage` Org                                                                                                                                                                                                                     |
| Assignments    | List or read                                                                                                                               | `workforce.read` Any or Cov(assignment)                                                                                                                                                                                                    |
|                | Create                                                                                                                                     | `assignments.manage` Cov(program) + `workforce.read` Cov(person)                                                                                                                                                                           |
|                | Transfer (program change) or other correction                                                                                              | `assignments.manage` Cov(old program) **and** Cov(new program)                                                                                                                                                                             |
|                | Reinstate ended (move the end date forward or clear it)                                                                                    | `assignments.manage` Org                                                                                                                                                                                                                   |
|                | End, cancel                                                                                                                                | `assignments.manage` Cov(assignment) (current or upcoming)                                                                                                                                                                                 |
| Supervision    | Read                                                                                                                                       | `workforce.read` Cov(assignment or person)                                                                                                                                                                                                 |
|                | Assignment supervision: create or end                                                                                                      | `assignments.manage` Cov(assignment); actor's own Person not involved; no cycle                                                                                                                                                            |
|                | Person supervision: create or end                                                                                                          | `assignments.manage` Org; same safeguards                                                                                                                                                                                                  |
|                | Program oversight: create or end                                                                                                           | `assignments.manage` Org; actor's own Person not involved                                                                                                                                                                                  |
| Documents      | List, metadata, download                                                                                                                   | `documents.read` Cov(person or assignment); restricted categories need `documents.read_restricted` Org; self only for `VISIBLE` categories; downloads audited                                                                              |
|                | Upload, new version, archive                                                                                                               | `documents.manage` Cov (+ `read_restricted` Org for restricted categories)                                                                                                                                                                 |
|                | Verify, reject, revoke                                                                                                                     | `documents.verify` Cov; never the uploader of that version, never the Person                                                                                                                                                               |
| Qualifications | Read (including verification history)                                                                                                      | `documents.read` Cov(person)                                                                                                                                                                                                               |
|                | Add, update, archive                                                                                                                       | `documents.manage` Cov(person)                                                                                                                                                                                                             |
|                | Verify, reject, revoke                                                                                                                     | `documents.verify` Cov(person); never the record's creator, never the Person                                                                                                                                                               |
|                | Current eligibility                                                                                                                        | `documents.read` Cov(person)                                                                                                                                                                                                               |
| Configuration  | Document categories, qualification types, requirements                                                                                     | `organization.manage` Org (read: `organization.read`)                                                                                                                                                                                      |
| Merge          | Candidates, distinct review, merge                                                                                                         | `workforce.merge` Org (+ `read_minors` Org for age-protected Persons)                                                                                                                                                                      |
| Access         | Grant a PROGRAM or ASSIGNED_PEOPLE scoped role                                                                                             | `roles.assign` Org + unchanged delegation + trigger validation                                                                                                                                                                             |
| Self           | My record, protected details, assignments, documents                                                                                       | SELF grants of the respective permissions + a linked Person                                                                                                                                                                                |

## 5. Escalation safeguards

All checks run **inside the transaction after locks**, with the actor's grants re-read
(ARCHITECTURE §8.6).

| Vector                                       | Safeguard                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Assignment transfer or program reassignment  | Coverage of old **and** new program                                                                                                                                |
| Moving work into or out of one's own program | As above. An ended assignment can be reinstated only organization-wide                                                                                             |
| Account linking                              | Organization-wide `workforce.manage` + `users.manage` + account control; no self-link; Person must be visible; grants anchored to the old Person revoked on unlink |
| Role grants                                  | Organization-wide `roles.assign`; unchanged delegation; scope trigger; never one's own                                                                             |
| Supervisor designation                       | Never involving the actor's own Person; cycle and self triggers; designation confers no access                                                                     |
| Deactivation and reinstatement of a Person   | Organization-wide; age-protected Persons need `read_minors`                                                                                                        |
| Expired assignments or supervision           | Excluded from coverage the day after their end date                                                                                                                |
| Expired or revoked grants                    | Ignored from the next request **[Existing]**                                                                                                                       |
| Concurrent permission changes                | Shared/exclusive advisory lock: a revocation either precedes the mutation (refused) or waits for it                                                                |
| Probing hidden records                       | `404` for out-of-scope and age-protected targets; duplicate checks don't reveal hidden candidates' details                                                         |

## 6. Tests that pin this matrix

- **Route protection:** every new route's declared requirement is listed.
- **Catalogue:** code equals database; built-in role contents exactly as approved; the
  still-reserved keys stay RESERVED.
- **Resolver parity:** list equals single-resource coverage, at the person and assignment
  level, for every scope and age state.
- **Matrix:** for each built-in role and each recommended custom role, every endpoint is called
  with in-scope, out-of-scope, other-program, age-protected and self targets, asserting the
  expected 200, 403 or 404.
- **Tier scan:** no tier-2, 4 or 5 field names appear in lower-tier responses.
- **Escalation:** one test per row of §5.
