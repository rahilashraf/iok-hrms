# Phase 2 Implementation Roadmap

Status: **proposal for review. No batch starts without explicit approval of this plan, and each
batch needs its own approval after review** **[Confirmed]**.

Every batch follows the strict order **[Confirmed]**:

1. backend and database;
2. frontend (where applicable);
3. integration;
4. automated and manual verification;
5. user review and approval.

Every batch is one narrowly scoped PR against `main`, on a feature branch. It is never merged
or deployed by Claude. The PR includes the change summary, the tests actually run, limitations,
migration impact and reviewer steps.

Pairs of batches deliver backend then frontend for the same capability, so each backend lands
and is reviewed before any UI depends on it.

## Overview

| Batch | Goal                                                                                                      | Type               | Depends on | Activates                                                                                                   |
| ----- | --------------------------------------------------------------------------------------------------------- | ------------------ | ---------- | ----------------------------------------------------------------------------------------------------------- |
| 2.1   | Organization structure API                                                                                | Backend + DB       | Phase 1    | `organization.read`, `organization.manage` (new)                                                            |
| 2.2   | Organization structure UI                                                                                 | Frontend           | 2.1        | —                                                                                                           |
| 2.3   | Person core API (directory, profile, contacts, protected details, minors, duplicate detection, revisions) | Backend + DB       | 2.1        | `workforce.read` (Org, Self), `workforce.manage` (Org), `workforce.read_protected`, `workforce.read_minors` |
| 2.4   | Engagements and assignments API                                                                           | Backend + DB       | 2.3        | `assignments.manage` (Org)                                                                                  |
| 2.5   | Account linking API (`users.person_id`, SELF → Person)                                                    | Backend + DB       | 2.3        | — (extends SELF)                                                                                            |
| 2.6   | Workforce UI: directory, person profile, engagements and assignments, account link, My record             | Frontend           | 2.4, 2.5   | —                                                                                                           |
| 2.7   | Supervision and scoped access API (DEPARTMENT, PROGRAM, ASSIGNED_PEOPLE resolvers; scoped grants)         | Backend + DB       | 2.4, 2.5   | Unit scopes become grantable and evaluable                                                                  |
| 2.8   | Scoped access UI: scoped grants, supervisors, My team                                                     | Frontend           | 2.7        | —                                                                                                           |
| 2.9   | Documents, qualifications and eligibility API (storage interface, local adapter)                          | Backend + DB       | 2.7        | `documents.*` (new)                                                                                         |
| 2.10  | Documents and qualifications UI                                                                           | Frontend           | 2.9        | —                                                                                                           |
| 2.11  | Duplicate review and merge (API + UI)                                                                     | Backend + frontend | 2.9        | `workforce.merge` (new)                                                                                     |
| 2.12  | Phase 2 integration, acceptance, a11y, performance, security review, release docs                         | Verification       | All        | —                                                                                                           |

Batch 2.11 is optional if [Decision P14] defers merging to a later phase.

## Batch details

### 2.1 Organization structure API

- **Backend and schema:**
  - tables `organizations` (singleton, seeded with the approved display name and
    `America/Toronto`), `legal_employers`, `departments`, `programs`, `department_programs`,
    `positions` and `work_locations`;
  - triggers: no cycles, name checks;
  - the `/organization/*` endpoints and `/organization/reference`;
  - the `@RequireAnyPermission` decorator;
  - new permissions in the catalogue and migration, and OWNER role additions (reviewed
    migration);
  - ADMIN additions per [Decision P12];
  - audit actions catalogued for the viewer.
- **Frontend:** none.
- **Tests:**
  - contracts;
  - integration CRUD and refusals per permission;
  - deactivation guards (assignment and grant reference counts are zero until 2.4 and 2.7,
    and the guard is tested with direct SQL fixtures);
  - cycle trigger; singleton guard; route protection; catalogue; backup rehearsal fingerprint.
- **Acceptance:** an Owner and an Admin (if approved) manage every entity; an Employee and
  Payroll Staff get `403`; nothing is seeded except the organization row; drift is clean.
- **Risks:** naming disputes (WorkLocation, [Decision P5]); built-in role change review.
- **Approval gate:** decisions P2, P3, P5, P6 and P12 resolved before the PR; IOK review of
  the PR.

### 2.2 Organization structure UI

- **Frontend:**
  - Administration → Organization overview;
  - Departments (tree), Programs (with department associations), Positions, Work locations,
    Legal employers;
  - create, edit, deactivate and reactivate dialogs with reasons;
  - navigation and breadcrumbs.
- **Tests:** E2E flows; keyboard tree navigation; axe on every page and dialog; mobile
  screenshots.
- **Acceptance:** structure manageable on desktop and mobile; refusals shown in place;
  screenshots reviewed.
- **Risks:** tree accessibility.
- **Approval gate:** UI review by IOK.

### 2.3 Person core API

- **Backend and schema:**
  - `persons`, `person_protected_details`, `person_contact_points`,
    `person_emergency_contacts`, `person_duplicate_reviews` and `workforce_revisions` (with
    append-only triggers);
  - directory and profile endpoints; protected-details endpoints (audited reads);
  - minor filtering; duplicate detection and its confirmation token;
  - activates `workforce.read` (ORGANIZATION and SELF resolvers only: SELF covers nothing for
    Persons until 2.5) and `workforce.manage` (narrowed to Org, [Decision P32]);
  - new permissions `workforce.read_protected` and `workforce.read_minors`.
- **Tests:**
  - tier separation (schema scan);
  - minors hidden (`404`);
  - Payroll Staff tier-1 only;
  - duplicate detection, including concurrency;
  - revisions written atomically and immutable;
  - audited protected reads;
  - performance seed for 5,000 people.
- **Acceptance:** A7, A10 (partly), A13 and A14 at the API level.
- **Risks:** personal-data minimization choices (P7, P8, P9); duplicate rules too strict or
  too loose (P13).
- **Approval gate:** P7–P9 and P13 resolved; IOK review.

### 2.4 Engagements and assignments API

- **Backend and schema:**
  - `engagements`, `assignments` and the enums;
  - CHECKs and containment triggers;
  - the optional exclusion constraint (P19);
  - engagement and assignment endpoints (organization scope);
  - activates `assignments.manage`.
- **Tests:**
  - kinds and employer rules;
  - overlap rules (same kind and employer refused; cross-kind allowed);
  - containment;
  - ending cascades to assignments;
  - cancellation; revisions; concurrency (§4 of the test plan);
  - no pay fields (schema scan).
- **Acceptance:** A1, A3, A4 and A5 at the API level.
- **Risks:** date-zone mistakes (all "today" computations in the organization time zone,
  tested around midnight Toronto time); over-restrictive overlap rules (P15).
- **Approval gate:** P1, P15, P17–P20 resolved; IOK review.

### 2.5 Account linking API

- **Backend and schema:**
  - `users.person_id` (nullable, unique, FK; no backfill);
  - the `ACCOUNT_UNLINKED` enum value (separate migration);
  - suggestions, link and unlink endpoints;
  - SELF resolver extended to the Person; `/me/person`, `/me/assignments`;
  - `GET /users/:id` gains `person`.
- **Tests:**
  - every link rule (own account, account control, Owner accounts, deactivated, already
    linked);
  - unlink revokes ASSIGNED_PEOPLE grants (fixture via SQL until 2.7);
  - SELF coverage;
  - existing users stay null after migration (migration test);
  - concurrency.
- **Acceptance:** A6 at the API level.
- **Risks:** this is the highest-sensitivity change to a Phase 1 table, so the PR is kept
  minimal.
- **Approval gate:** IOK review.

### 2.6 Workforce UI

- **Frontend:**
  - Workforce directory (filters, table and cards, pagination in the URL);
  - Create Person with the duplicate-review step;
  - Person page tabs: Overview, Engagements & assignments (timeline; add, end, cancel and
    correct dialogs), Personal details (reveal-on-demand), Account (link and unlink),
    History;
  - My record (self, read-only);
  - navigation: Workforce enabled.
- **Tests:** E2E A1, A3–A7, A10 and A14 through the UI; axe; keyboard; screenshots (desktop,
  tablet, mobile).
- **Acceptance:** an Admin can onboard the "Person T" world entirely through the UI.
- **Risks:** form complexity on mobile. The design keeps one task per dialog.
- **Approval gate:** UI review by IOK.

### 2.7 Supervision and scoped access API

- **Backend and schema:**
  - `assignment_supervisors` (+ triggers);
  - DEPARTMENT, PROGRAM and ASSIGNED_PEOPLE resolvers with `covers` and `listPredicate`;
  - per-request scope-fact loader;
  - field narrowing for scoped readers;
  - `ACTIVE_SCOPE_TYPES` extended;
  - scoped grants and custom-role scopes accepted;
  - `user_role_grants` scope-reference trigger;
  - unit deactivation guard;
  - a pre-flight migration check that no unrevoked unit-scoped grant exists;
  - supervisor endpoints; `supervisedByMe` filters.
- **Tests:**
  - **the resolver parity test**;
  - the matrix test for template roles;
  - escalation tests (self-supervision, unit moves, stale grants, relinking);
  - MFA required for scoped grants;
  - performance with `EXPLAIN` on scoped lists;
  - concurrency.
- **Acceptance:** A2, A8 and A9 at the API level.
- **Risks:** this is the core security change of Phase 2. It is the largest batch, so it may be
  split into 2.7a (supervision) and 2.7b (resolvers) if review prefers.
- **Approval gate:** P4, P21, P22 and P24 resolved; IOK security review.

### 2.8 Scoped access UI

- **Frontend:**
  - the grant dialog supports unit scopes (department or program picker; "People they
    supervise", enabled only for linked accounts);
  - custom-role editor scope options;
  - supervisor management on assignments;
  - the My team view;
  - navigation for scoped users.
- **Tests:** E2E A2, A8 and A9 through the UI, as the Department Lead, the Program Coordinator
  and Supervisor S; axe; screenshots.
- **Approval gate:** UI review.

### 2.9 Documents, qualifications and eligibility API

- **Backend and schema:**
  - document categories, documents, versions (immutable trigger), qualification types, person
    qualifications and eligibility requirements;
  - the `DocumentStore` interface with local-filesystem and in-memory adapters (the production
    adapter waits for P28);
  - multipart upload with magic-byte checks and size limits;
  - streamed, audited downloads;
  - verification with separation of duties;
  - derived eligibility; the expiring list;
  - web forwarder: a route-specific body limit and `Content-Disposition` allowlisted for the
    download route;
  - `BACKUP-RECOVERY.md` extended for object storage.
- **Tests:**
  - type spoofing refused;
  - oversize gives `413`;
  - restricted categories hidden;
  - self-verification refused;
  - a new version resets verification;
  - uploads that fail mid-transaction leave no orphan objects or rows;
  - the download is audited;
  - eligibility derivation around expiry dates.
- **Acceptance:** A11 and A15 at the API level.
- **Risks:** storage provider and residency (P28); no malware scanning (P30).
- **Approval gate:** P23 and P26–P31 resolved; IOK review.

### 2.10 Documents and qualifications UI

- **Frontend:**
  - Person → Documents & qualifications tab (upload with progress, versions, verify and reject
    dialogs, expiry badges);
  - Organization → Document categories, Qualifications & requirements;
  - My record documents;
  - an expiring-items list.
- **Tests:** E2E A11 and A15; axe (including the upload control); screenshots.
- **Approval gate:** UI review.

### 2.11 Duplicate review and merge

- **Backend:** candidate pairs; distinct confirmation; the merge transaction (locks, moves,
  revisions, refusals).
- **Frontend:** Duplicate review page and merge wizard (side-by-side comparison, typed
  confirmation and a reason).
- **Tests:** A16; merge concurrency; refusals (linked accounts, own Person); history after a
  merge.
- **Risks:** irreversible data movement. Mitigations: preview, typed confirmation, full
  revisions, a backup before production use.
- **Approval gate:** P14 approved (or the batch is deferred).

### 2.12 Phase 2 integration and acceptance

- **Work:**
  - run every acceptance scenario A1–A16 end to end;
  - full regression including Phase 1;
  - the axe audit of every page;
  - the performance smoke test at Phase 2 volume;
  - a backup and restore rehearsal with the new tables;
  - a security review of the scope resolvers, linking, documents and minors;
  - `PHASE-2-ACCEPTANCE.md`;
  - updates to `ACCESS-CONTROL.md`, `DECISIONS.md` (approved decisions only), `FRONTEND.md`,
    `SECURITY-OPERATIONS.md` and the deployment notes (object storage variables, placeholders
    only).
- **Acceptance:** every scenario is PASS or explicitly DEFERRED by decision; no open Critical
  or High findings.
- **Approval gate:** final Phase 2 approval by IOK. Phase 3 needs separate authorization.

## Sequencing notes

- **Batches 2.4 and 2.5 are independent** after 2.3 and could run in either order. They are
  listed separately to keep each Phase 1 table change in its own small PR.
- **Scoped access (2.7) comes after linking (2.5)**, because ASSIGNED_PEOPLE is anchored to the
  grantee's linked Person.
- **Documents (2.9) come after scoped access (2.7)**, so document authorization is built on the
  final scope resolvers once, rather than retrofitted.
- **No batch introduces** scheduling, attendance, compensation, payroll, volunteer hours or
  leave **[Confirmed]**.
