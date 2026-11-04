# Phase 2 Permission and Scope Matrix

Status: **proposal for review.** Nothing is activated until the batch named in each row is
approved and merged.

Phase 1 rules that stay in force unchanged **[Existing]**:

- deny by default;
- fresh grants on every request;
- the delegation rules;
- account control;
- last-Owner protection;
- MFA for any non-SELF grant;
- built-in roles immutable except by a reviewed migration.

## 1. Scopes

| Scope             | Phase 1                                      | Phase 2                                                                        | `scope_id`                      | Covers (current or upcoming records; [`ARCHITECTURE.md` §6.2](ARCHITECTURE.md#62-scope-semantics-proposal))                                           |
| ----------------- | -------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORGANIZATION`    | Active                                       | Active                                                                         | —                               | Everything                                                                                                                                            |
| `SELF`            | Active (own account)                         | Active (own account **and** own linked Person and its records), from Batch 2.5 | —                               | The actor's account; the Person where `users.person_id` matches                                                                                       |
| `DEPARTMENT`      | Reserved (covers nothing; cannot be granted) | Active from Batch 2.7                                                          | Department id (active)          | People with a current or upcoming assignment in that exact department, **and only those assignments**                                                 |
| `PROGRAM`         | Reserved                                     | Active from Batch 2.7                                                          | Program id (active)             | The same, for the exact program                                                                                                                       |
| `ASSIGNED_PEOPLE` | Reserved                                     | Active from Batch 2.7                                                          | The **grantee's own** Person id | People whose current or upcoming assignment has a started, current supervision row naming the grantee's linked Person, **and only those assignments** |

- **Not inherited:** department children [Decision P4], department–program associations, and
  past assignments [Decision P22].
- **Minors:** filtered out unless `workforce.read_minors` covers the person. SELF is exempt for
  one's own record.

## 2. Permission catalogue changes

### 2.1 Reserved permissions activated

| Key                  | Phase 1 allowed scopes             | Phase 2 allowed scopes      | Activated in                                               | Notes                                                                                                                              |
| -------------------- | ---------------------------------- | --------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `workforce.read`     | Org, Dept, Program, Assigned, Self | Unchanged                   | Batch 2.3 (Org, Self); unit scopes become evaluable in 2.7 | Tier 1 only (directory profile, engagements, assignments, supervision)                                                             |
| `workforce.manage`   | Org, Dept, Program                 | **Org only** [Decision P32] | Batch 2.3                                                  | Persons, contacts, engagements. The scope narrowing keeps a key that is reserved and unused; keys are never renamed **[Existing]** |
| `assignments.manage` | Org, Dept, Program                 | Unchanged                   | Batch 2.4 (Org); unit scopes in 2.7                        | Assignments and supervision within the unit                                                                                        |

### 2.2 New permissions

Each is added to `permissions.ts` and its migration in the batch that enforces it.

| Key                         | Allowed scopes                     | Sensitivity | Delegable | Batch | Purpose                                                                                                                                                          |
| --------------------------- | ---------------------------------- | ----------- | --------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization.read`         | Org                                | Standard    | Yes       | 2.1   | View organization structure administration pages                                                                                                                 |
| `organization.manage`       | Org                                | Restricted  | Yes       | 2.1   | Create, change, deactivate legal employers, departments, programs, positions, work locations, document categories, qualification types, eligibility requirements |
| `workforce.read_protected`  | Org, Dept, Program, Assigned, Self | Restricted  | Yes       | 2.3   | Protected details: date of birth, personal contacts, emergency contacts                                                                                          |
| `workforce.read_minors`     | Org, Dept, Program, Assigned       | Sensitive   | Yes       | 2.3   | See Persons who are minors (otherwise invisible)                                                                                                                 |
| `workforce.merge`           | Org                                | Restricted  | Yes       | 2.11  | Reconcile duplicate Persons                                                                                                                                      |
| `documents.read`            | Org, Dept, Program, Assigned, Self | Sensitive   | Yes       | 2.9   | Document metadata and downloads, qualifications                                                                                                                  |
| `documents.read_restricted` | Org                                | Restricted  | Yes       | 2.9   | Documents in restricted categories (for example police checks)                                                                                                   |
| `documents.manage`          | Org, Dept, Program                 | Sensitive   | Yes       | 2.9   | Upload, add versions, archive; record qualifications                                                                                                             |
| `documents.verify`          | Org, Dept, Program                 | Sensitive   | Yes       | 2.9   | Verify or reject document versions and qualifications (never one's own or one's own upload)                                                                      |

**Picker access** [Proposal]: `GET /organization/reference` (minimal id, name, code and status
lists for form pickers) uses a new decorator, `@RequireAnyPermission`. Callers holding **any**
of `organization.read`, `workforce.read`, `assignments.manage` or `documents.manage` at an
evaluable scope may use it. The route-protection test pins this decorator like the existing
ones.

### 2.3 Not activated in Phase 2

Every other reserved key stays RESERVED: `schedules.*`, `attendance.*`, `kiosks.manage`,
`volunteers.*`, `compensation.*`, `payroll.*`, `leave.*`, `reports.read`, `settings.*`.

## 3. Built-in roles

Built-in role changes are made by a reviewed migration only. They need **[Decision P12]**.

| Permission                  | OWNER (Org) | ADMIN (Org)                                            | EMPLOYEE (Self)     | PAYROLL_STAFF (Org)      |
| --------------------------- | ----------- | ------------------------------------------------------ | ------------------- | ------------------------ |
| `organization.read`         | ✓ auto      | ✓ proposed                                             | —                   | —                        |
| `organization.manage`       | ✓ auto      | ✓ proposed                                             | —                   | —                        |
| `workforce.read`            | ✓ (has)     | ✓ (has)                                                | ✓ (has, own record) | ✓ (has): **tier 1 only** |
| `workforce.manage`          | ✓ (has)     | ✓ (has)                                                | —                   | —                        |
| `assignments.manage`        | ✓ (has)     | ✓ (has)                                                | —                   | —                        |
| `workforce.read_protected`  | ✓ auto      | ✓ proposed                                             | ✓ proposed (own)    | **—**                    |
| `workforce.read_minors`     | ✓ auto      | ✓ proposed                                             | —                   | **—**                    |
| `workforce.merge`           | ✓ auto      | ✓ proposed                                             | —                   | —                        |
| `documents.read`            | ✓ auto      | ✓ proposed                                             | ✓ proposed (own)    | **—**                    |
| `documents.read_restricted` | ✓ auto      | **— proposed** (Owner or a dedicated custom role only) | —                   | —                        |
| `documents.manage`          | ✓ auto      | ✓ proposed                                             | —                   | —                        |
| `documents.verify`          | ✓ auto      | ✓ proposed                                             | —                   | —                        |

"auto" follows the existing rule that OWNER holds every organization-level permission. It is
still applied by an explicit migration.

**Payroll Staff stays exactly as today:** `workforce.read`, `compensation.read`,
`compensation.propose` and `payroll.prepare`. Its profile access is therefore tier 1 only.
Access to protected details for Phase 6 payroll needs is [Decision P25].

## 4. Recommended custom role templates (documented, **not seeded**; [Decision P24])

| Template             | Grantable scopes | Permissions                                                                                                                                   |
| -------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Department Lead      | DEPARTMENT       | `workforce.read`, `assignments.manage`, `documents.read`, `documents.verify`; optional `workforce.read_protected` and `workforce.read_minors` |
| Program Coordinator  | PROGRAM          | Same as Department Lead                                                                                                                       |
| Supervisor           | ASSIGNED_PEOPLE  | `workforce.read`; optional `documents.read`                                                                                                   |
| Records Clerk        | ORGANIZATION     | `workforce.read`, `workforce.manage`, `documents.manage` (no verify)                                                                          |
| Safeguarding Officer | ORGANIZATION     | `workforce.read`, `workforce.read_minors`, `documents.read`, `documents.read_restricted`, `documents.verify`                                  |

Holding any of these requires MFA, because they are non-SELF grants **[Existing]**.

## 5. Endpoint × permission × scope

Key: `Org` = held organization-wide. `Cov(x)` = held at a scope covering the target `x`,
checked inside the handler with `authz.assert`. `Any` = held at any evaluable scope; the list
is then filtered by SQL predicates.

| Area           | Operation                                                                                                                          | Requirement                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Organization   | View admin lists, details                                                                                                          | `organization.read` Org                                                                                                  |
|                | Create, edit, deactivate, reactivate; department–program links; document categories; qualification types; eligibility requirements | `organization.manage` Org                                                                                                |
|                | Reference lists for pickers                                                                                                        | Any of `organization.read`, `workforce.read`, `assignments.manage` or `documents.manage` (Any)                           |
| People         | Directory                                                                                                                          | `workforce.read` Any; rows filtered by scope; minors filtered unless `workforce.read_minors` covers                      |
|                | Person profile                                                                                                                     | `workforce.read` Cov(person); assignments narrowed to covered ones                                                       |
|                | Protected details: read                                                                                                            | `workforce.read_protected` Cov(person) (audited)                                                                         |
|                | Protected details: write                                                                                                           | `workforce.manage` Org **and** `workforce.read_protected` Org                                                            |
|                | Create Person; edit names and work contacts; deactivate or reactivate                                                              | `workforce.manage` Org                                                                                                   |
|                | Record history                                                                                                                     | `workforce.read` Org (protected snapshots only with `workforce.read_protected` Org)                                      |
|                | Duplicate review queue, merge                                                                                                      | `workforce.merge` Org                                                                                                    |
| Account link   | Suggest, link, unlink                                                                                                              | `workforce.manage` Org **and** `users.manage` Org **and** account control; never own account or own Person               |
| Engagements    | Read                                                                                                                               | `workforce.read` Cov(person), narrowed                                                                                   |
|                | Create, correct, end, cancel                                                                                                       | `workforce.manage` Org                                                                                                   |
| Assignments    | Read                                                                                                                               | `workforce.read` Cov(assignment)                                                                                         |
|                | Create                                                                                                                             | `assignments.manage` Cov(new unit) **and** `workforce.read` Cov(person)                                                  |
|                | Correct (including a unit move)                                                                                                    | `assignments.manage` Cov(old unit) **and** Cov(new unit)                                                                 |
|                | End, cancel                                                                                                                        | `assignments.manage` Cov(assignment)                                                                                     |
|                | List (team view)                                                                                                                   | `workforce.read` Any; filtered                                                                                           |
| Supervision    | Read                                                                                                                               | `workforce.read` Cov(assignment)                                                                                         |
|                | Add, end, cancel                                                                                                                   | `assignments.manage` Cov(assignment); the actor may not add or remove themselves; the supervisor may not be the assignee |
| Documents      | List and metadata                                                                                                                  | `documents.read` Cov(person); restricted categories need `documents.read_restricted` Org (or SELF, [Decision P23])       |
|                | Download                                                                                                                           | Same; audited                                                                                                            |
|                | Upload, new version, archive                                                                                                       | `documents.manage` Cov(person); restricted categories need `documents.read_restricted` Org too                           |
|                | Verify or reject                                                                                                                   | `documents.verify` Cov(person); not the uploader of that version; not the Person themselves                              |
| Qualifications | Read                                                                                                                               | `documents.read` Cov(person)                                                                                             |
|                | Add, update, archive                                                                                                               | `documents.manage` Cov(person)                                                                                           |
|                | Verify                                                                                                                             | `documents.verify` Cov(person) (same separation as documents)                                                            |
|                | Eligibility view                                                                                                                   | `documents.read` Cov(person)                                                                                             |
| Self           | My record                                                                                                                          | `workforce.read` SELF + linked Person                                                                                    |
|                | My protected details                                                                                                               | `workforce.read_protected` SELF                                                                                          |
|                | My documents                                                                                                                       | `documents.read` SELF                                                                                                    |
| Access         | Grant a unit-scoped role                                                                                                           | `roles.assign` Org + unchanged delegation rules + scope validation                                                       |

## 6. Delegation and escalation

- **Delegation is unchanged** **[Existing]**: to grant role R at any scope, the actor must hold
  every permission of R organization-wide (SELF-only permissions excepted).
  - A Department Lead therefore cannot grant anything: `roles.assign` is organization-only.
  - An Admin can grant the "Department Lead" custom role only if the Admin holds all its
    permissions organization-wide.
  - **Why no sub-delegation:** delegation within a scope (letting a Department Lead grant
    access in their own department) is deliberately **not** proposed. It would need new,
    harder-to-verify rules.
- **Account control** **[Existing]**: administering an account, or linking it to a Person,
  requires being able to grant every role it holds. Scoped grants count. To administer a
  Department Lead's account, the actor must be able to grant the Department Lead role.
- **No self-acts:** no self-grant, self-link, self-supervision designation, self-verification
  or self-merge involving one's own Person or account. Each refusal is audited as
  `access.escalation_blocked`.
- **Mutations re-check authority under the lock** **[Existing]**. A grant revoked
  mid-operation stops the change.
- **Unit moves need double coverage** (old and new unit).
- **`404` for out-of-scope or hidden-minor targets** on detail routes. `403` only where the
  target is visible but the operation is not permitted, as in Phase 1 user administration.

## 7. Minors and sensitive data

| Data                                                 | Who sees it                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A minor's existence and profile                      | `workforce.read_minors` covering them (Owner, Admin [Decision P12], designated custom roles). Never Payroll Staff in Phase 2                     |
| Date of birth, personal contacts, emergency contacts | `workforce.read_protected` covering; self. Audited reads                                                                                         |
| Documents                                            | `documents.read` covering; restricted categories only with `documents.read_restricted` Org (and self per [Decision P23]); every download audited |
| Record history                                       | Organization-wide `workforce.read`; protected snapshots only with `workforce.read_protected` Org                                                 |
| Account link details                                 | Linked user's id and status only with `users.read` Org; otherwise `hasAccount: boolean`                                                          |

## 8. Tests that pin this matrix

Details are in [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md).

- **Route protection test** (extended): every new route's declared requirement is pinned.
- **Catalogue test** (extended): code equals database, including new keys, statuses and
  built-in role contents.
- **Resolver parity test:** for randomized fixtures, list filtering equals single-target
  coverage for every scope and permission.
- **Matrix test:** for each built-in role and each template role, every endpoint above is
  called against in-scope, out-of-scope and minor targets, and the expected 200, 403 or 404 is
  asserted. Tier-2 fields never appear in tier-1 responses (strict response schemas + a
  field-name scan).
- **Escalation tests:** one for each row of [`ARCHITECTURE.md` §6.5](ARCHITECTURE.md#65-escalation-analysis-proposal).
