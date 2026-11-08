# Phase 2 Implementation Roadmap (Revision 2)

Status: **approved sequence (P34, 2026-11-04).** Progress (verified): 2.1–2.7 merged; 2.8
authorized 2026-11-06 (decisions P40, P22, P11, P24 approved) and in review (not merged). Later
batches are not authorized.

- No batch starts without explicit authorization, and each batch is reviewed and approved
  before the next begins **[Confirmed]**.
- Every batch is one narrowly scoped PR against `main`, on a feature branch, never merged or
  deployed by Claude.
- Order within each batch: backend → frontend → integration → testing → user review and
  approval.

## Dependency graph

```
2.1 Org & programs API ──► 2.2 Org & programs UI
        │
        ▼
2.3 Person core API ──┬──► 2.4 Engagements & assignments API ──┐
                      └──► 2.5 Account linking API ────────────┤
                                                               ▼
                                                      2.6 Workforce UI
                                                               │
2.4 ──► 2.7 Supervision & oversight API ──► 2.8 Program & supervisor scope authorization API
                                                               │
                                                               ▼
                                              2.9 Supervision & scoped-access UI
                                                               │
2.8 ──► 2.10 Documents & qualifications API ──► 2.11 Documents & qualifications UI
                                                               │
2.11 ──► 2.12 Duplicate review & merge (optional) ──► 2.13 Integration & acceptance
```

| Batch | Requires                                                          | Why                                                                                         |
| ----- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 2.2   | 2.1                                                               | UI over the 2.1 API                                                                         |
| 2.3   | 2.1                                                               | Assignments need programs, but Persons do not. 2.3 needs only the reference picker endpoint |
| 2.4   | 2.3                                                               | Engagements belong to Persons                                                               |
| 2.5   | 2.3                                                               | Links Persons to accounts. Independent of 2.4                                               |
| 2.6   | 2.4, 2.5                                                          | The UI shows assignments and links                                                          |
| 2.7   | 2.4 (+ 2.5 for the self-designation check via the actor's Person) | Supervision attaches to assignments and Persons                                             |
| 2.8   | 2.5, 2.7                                                          | ASSIGNED_PEOPLE is anchored to the grantee's linked Person and reads supervision            |
| 2.9   | 2.8                                                               | The UI for supervision and scoped grants                                                    |
| 2.10  | 2.8                                                               | Document authorization is built once, on the final resolvers                                |
| 2.11  | 2.10                                                              | UI over the documents API                                                                   |
| 2.12  | 2.10                                                              | A merge moves documents and qualifications too                                              |
| 2.13  | All                                                               | Final verification                                                                          |

## Batches

### 2.1 Organization and program structure API

| Aspect          | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Organization singleton (seeded: Institute of Knowledge Foundation, `America/Toronto`); legal employer (seeded: Institute of Knowledge Foundation; operating name editable); **protected legal identity** (Owner-only identity endpoints; protection triggers; time zone and singleton migration-only); programs; positions; work locations; program–location links; `/organization/reference`; `@RequireAnyPermission`                                                                                                                                                                                                  |
| Dependencies    | Phase 1 (`main` `8f6cf23`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Database impact | New tables `organizations`, `legal_employers`, `programs`, `program_work_locations`, `positions`, `work_locations`; triggers; 2 seed rows; new permissions `organization.read`, `organization.manage` and `organization.manage_identity` (non-delegable, OWNER only); identity protection triggers; OWNER and (if approved) ADMIN `role_permissions` rows via a reviewed system-role migration                                                                                                                                                                                                                          |
| Backend         | `organization` module, contracts, audit actions catalogued                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Frontend        | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Integration     | Reference endpoint ready for later pickers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Tests           | Contracts; CRUD and refusals per role; **identity protection** (Admin gets `403` on identity routes and `400` for protected fields on ordinary routes; Owner change needs reason + typed confirmation and is audited; `organization.manage_identity` cannot be added to ADMIN or a custom role; direct SQL updates of protected columns, time zone, inserts and deletes refused by triggers; second organization row refused); singleton and last-employer guards; deactivation guards (via SQL fixtures for future references); route protection; catalogue; migration test (Phase 1 data unchanged); backup rehearsal |
| Security risks  | A built-in role change (reviewed migration); the new decorator must stay pinned; protected identity must be unreachable by ADMIN (A21)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Acceptance      | An Owner (and an Admin, if P12a is approved) manages programs, positions and locations; an Employee and Payroll Staff get `403`; only 2 seed rows; no program seeds; no department objects                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Approval gate   | Batch 2.1 decisions **approved 2026-11-04** ([`OPEN-DECISIONS.md` §1](OPEN-DECISIONS.md#1-decisions-required-before-batch-21)); IOK review of the PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### 2.2 Organization and program UI

| Aspect          | Content                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Administration → Programs (list, detail with locations and usage, create, edit, deactivate, reactivate), Positions, Work locations, Legal employer (single-record page), Organization details |
| Dependencies    | 2.1                                                                                                                                                                                           |
| Database impact | None                                                                                                                                                                                          |
| Frontend        | New pages and dialogs in the existing design system; navigation updates                                                                                                                       |
| Tests           | E2E; axe on every page and dialog; mobile; screenshots (synthetic)                                                                                                                            |
| Security risks  | None new (the API enforces)                                                                                                                                                                   |
| Acceptance      | Programs manageable on desktop and mobile; refusals shown in place                                                                                                                            |
| Approval gate   | UI review                                                                                                                                                                                     |

### 2.3 Person core API

| Aspect          | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Persons, contacts, protected details, emergency contacts (if P8), age category and verification, age-protection predicate, revisions, duplicate detection and confirmation, idempotency keys, directory, profile, protected endpoints                                                                                                                                                                                                                             |
| Dependencies    | 2.1                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Database impact | `persons`, `person_protected_details`, `person_contact_points`, `person_emergency_contacts`, `person_duplicate_reviews`, `workforce_revisions` (the `idempotency_keys` mechanism already exists from 2.1 and is reused for the Person creates); append-only triggers; age SQL function; activates `workforce.read` (Org, Self) and `workforce.manage` (narrowed to Org); new `workforce.read_protected` and `workforce.read_minors`; EMPLOYEE additions (if P12b) |
| Backend         | `workforce` module (people), tier-tagged contracts                                                                                                                                                                                                                                                                                                                                                                                                                |
| Frontend        | None                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Tests           | Tier scan; age protection (minor, unknown, conflict) including `404`s and list totals; Payroll tier-1 only; duplicate rules and races; audited protected reads; revisions immutable; performance seed                                                                                                                                                                                                                                                             |
| Security risks  | Personal-data exposure: the tiering and age predicate are the core controls                                                                                                                                                                                                                                                                                                                                                                                       |
| Acceptance      | A7, A12 and A15 (detection) at the API level                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Approval gate   | P7, P8, P9, P13, P31, P32 and P39 resolved; review                                                                                                                                                                                                                                                                                                                                                                                                                |

### 2.4 Engagement and assignment API

| Aspect          | Content                                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Engagements (default legal employer; concurrent-engagement confirmation); assignments (program required; supply pool; duplicate confirmation); end and cancel cascades; organization-scope management    |
| Dependencies    | 2.3                                                                                                                                                                                                      |
| Database impact | `engagements`, `assignments`, enums, CHECKs, containment triggers; activates `assignments.manage` (Org)                                                                                                  |
| Backend         | Workforce module (work)                                                                                                                                                                                  |
| Frontend        | None                                                                                                                                                                                                     |
| Tests           | Kind and employer rules; containment; concurrency of engagements (confirmation, not prohibition); overlapping assignments allowed; end cascades; Toronto-date phase derivation around DST; no pay fields |
| Security risks  | Date or time-zone errors affecting later scope coverage                                                                                                                                                  |
| Acceptance      | A1–A6 and A20 at the API level                                                                                                                                                                           |
| Approval gate   | P15 (revised), P17, P18 and P20 resolved; review                                                                                                                                                         |

### 2.5 Account linking API

| Aspect          | Content                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | `users.person_id`; suggestions, link and unlink; SELF → Person; `/me/person`, `/me/assignments`; `GET /users/:id` person summary |
| Dependencies    | 2.3 (2.4 optional, for `/me/assignments` content)                                                                                |
| Database impact | Nullable column + unique index + foreign key on `users` (no backfill); enum value `ACCOUNT_UNLINKED` (separate migration)        |
| Backend         | Link service under the exclusive access lock                                                                                     |
| Frontend        | None                                                                                                                             |
| Tests           | Every link rule; unlink revokes anchored grants (fixtures via SQL until 2.8); existing users unaffected; concurrency             |
| Security risks  | Highest-sensitivity Phase 1 table change; kept minimal                                                                           |
| Acceptance      | A8 at the API level                                                                                                              |
| Approval gate   | Review                                                                                                                           |

### 2.6 Workforce UI

| Aspect          | Content                                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope           | Workforce → Directory, People (create with age category and duplicate step), Person profile sections (Identity, Relationships, Program assignments, Personal details reveal, Linked account, History), Engagements & assignments list, My record |
| Dependencies    | 2.4, 2.5                                                                                                                                                                                                                                         |
| Database impact | None                                                                                                                                                                                                                                             |
| Frontend        | Pages and dialogs: timeline, date inputs, protected reveal                                                                                                                                                                                       |
| Tests           | E2E A1–A8, A12 and A20 through the UI (organization-level users); axe; screenshots                                                                                                                                                               |
| Security risks  | None new                                                                                                                                                                                                                                         |
| Acceptance      | An Admin onboards the synthetic world through the UI                                                                                                                                                                                             |
| Approval gate   | UI review; P10 confirmed                                                                                                                                                                                                                         |

### 2.7 Supervision and oversight API

| Aspect          | Content                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Assignment supervision, person supervision, program oversight; cycle and self safeguards. **No access effects yet**                               |
| Dependencies    | 2.4, 2.5                                                                                                                                          |
| Database impact | `supervision_relationships`, `program_oversight`; triggers                                                                                        |
| Backend         | Supervision service                                                                                                                               |
| Frontend        | None                                                                                                                                              |
| Tests           | Self and cycle refusals (same-program mutual refused, cross-program allowed); self-designation refused; dates within the assignment; end cascades |
| Security risks  | Self-designation (blocked)                                                                                                                        |
| Acceptance      | Relationships recorded with full history; designations confer nothing                                                                             |
| Approval gate   | P21 (revised), P33, P41 and P45 resolved (approved 2026-11-06; P40 deferred to 2.8); review                                                       |

### 2.8 Program and supervisor scope authorization API

| Aspect          | Content                                                                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope           | PROGRAM and ASSIGNED_PEOPLE resolvers (`covers` + `listPredicate`); field narrowing for engagements, assignments, supervision and history; `ACTIVE_SCOPE_TYPES` extended; scoped grants and role scopes; scope-reference trigger; shared and exclusive advisory lock for workforce mutations; transfer rules |
| Dependencies    | 2.5, 2.7                                                                                                                                                                                                                                                                                                     |
| Database impact | Trigger and partial index on `user_role_grants`; a pre-flight check that no unit-scoped grants exist                                                                                                                                                                                                         |
| Backend         | Resolvers; authorization service extensions                                                                                                                                                                                                                                                                  |
| Frontend        | None                                                                                                                                                                                                                                                                                                         |
| Tests           | **Resolver parity**; matrix test for recommended roles; escalation tests (transfers, reinstatement, self-acts, relinking, expiry); MFA for scoped grants; races; `EXPLAIN`                                                                                                                                   |
| Security risks  | The core authorization change of Phase 2. Independent security review requested                                                                                                                                                                                                                              |
| Acceptance      | A9, A10 and A11 at the API level                                                                                                                                                                                                                                                                             |
| Approval gate   | P11, P22 and P24 resolved; review including a security sign-off                                                                                                                                                                                                                                              |

### 2.9 Supervision and scoped-access UI

Implemented on `feature/phase-2-batch-2.9-supervision-ui` (2026-11-07): see
[`BATCH-2.9-NOTES.md`](BATCH-2.9-NOTES.md). Awaiting UI review.

| Aspect          | Content                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Supervisors section on profiles; program oversight on program pages; the grant dialog with a program picker and "People they supervise" (enabled for linked accounts); role-editor scopes; My team |
| Dependencies    | 2.8                                                                                                                                                                                                |
| Database impact | None                                                                                                                                                                                               |
| Tests           | E2E A9–A11 as the School Manager, the Weekend Manager and Supervisor S; axe; screenshots                                                                                                           |
| Approval gate   | UI review                                                                                                                                                                                          |

### 2.10 Documents and qualifications API

**Status: merged (PR #23, `4858548`, 2026-11-07).** Storage is the provider-independent `DocumentStore` with memory, local and **Google Drive** adapters (P28: Google Drive approved as the provider). Production document routes answer `503` (P43). **Not ready for real production documents** (P28 open items, P30). See `BATCH-2.10-NOTES.md`.

| Aspect          | Content                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope           | Categories, documents, immutable versions, append-only verifications; qualification types, qualifications, append-only verifications; effective-dated requirements; derived eligibility; expiring list; `DocumentStore` with local and memory adapters; **production refuses to start with local or memory storage**, and document endpoints return `503` until an approved provider adapter exists; forwarder route exceptions |
| Dependencies    | 2.8                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Database impact | Document and qualification tables and triggers; new `documents.*` permissions; ADMIN and EMPLOYEE additions (if P12c)                                                                                                                                                                                                                                                                                                           |
| Backend         | Documents module, upload pipeline, streamed downloads                                                                                                                                                                                                                                                                                                                                                                           |
| Frontend        | None                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Tests           | Type spoofing refused; oversize gives `413`; restricted and self visibility; program visibility; separation of duties; immutable versions and append-only decisions; expiry versus historical verification (A14); no orphan objects on failure; audited downloads; production configuration refusal                                                                                                                             |
| Security risks  | Real-document handling is **not** production-ready until P28 and P30 are resolved and a reviewed provider adapter exists                                                                                                                                                                                                                                                                                                        |
| Acceptance      | A13 and A14 at the API level                                                                                                                                                                                                                                                                                                                                                                                                    |
| Approval gate   | P23, P26, P27 (revised), P29, P43 and P44 resolved. P28 and P30 block only **production enablement**, not this batch                                                                                                                                                                                                                                                                                                            |

### 2.11 Documents and qualifications UI

**Status: merged (PR #24, `a29225a`, 2026-11-07).** Production document storage remains unavailable (P43). See `BATCH-2.11-NOTES.md`.

| Aspect        | Content                                                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope         | Documents & qualifications section (upload with progress, versions, verification history, verify, reject or revoke); configuration pages; expiring items; My record documents |
| Dependencies  | 2.10                                                                                                                                                                          |
| Tests         | E2E A13 and A14; axe (upload control); screenshots                                                                                                                            |
| Approval gate | UI review                                                                                                                                                                     |

### 2.12 Duplicate review and merge (optional)

**Status (2026-11-08): not authorized; P14 remains open.** Deterministic duplicate detection (Batch 2.3) is accepted under A15; the merge part of A15 is DEFERRED. `workforce.merge` does not exist in the permission catalogue.

| Aspect          | Content                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------- |
| Scope           | Candidate pairs, distinct confirmation, merge transaction, merge wizard UI                                 |
| Dependencies    | 2.10                                                                                                       |
| Database impact | New permission `workforce.merge`                                                                           |
| Tests           | A15 (merge); refusals; races; history after a merge                                                        |
| Security risks  | Irreversible movement. Mitigations: preview, typed confirmation, revisions, a backup before production use |
| Approval gate   | P14 approved, otherwise the batch is deferred                                                              |

### 2.13 Final integration, security, accessibility and acceptance

**Status (2026-11-08): implemented and verified locally; PR open, not merged.** Acceptance A1–A21 recorded in `PHASE-2-ACCEPTANCE.md`. The High security finding H1 (account linking) is fixed under owner decision B13-1; decisions B13-1 to B13-5 were approved on 2026-11-08 (`DECISIONS.md`). The re-review's High A1 (account takeover by recovery) is fixed under owner decision B13-6; a second re-review found no remaining High or Critical. B13-7 and B13-8 were approved and implemented on 2026-11-08: pre-link credentials fail closed, and identity verification is enforced. Recovery-link delivery to a verified employee channel is required before production and is not built. Phase 2 is not formally accepted: PR merge and final acceptance are separate owner gates. See `BATCH-2.13-NOTES.md`.

| Aspect        | Content                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope         | A1–A21 end to end; full regression; axe on every page; performance smoke at Phase 2 volume; backup rehearsal; security review (scopes, linking, age protection, documents); `PHASE-2-ACCEPTANCE.md`; updates to `ACCESS-CONTROL.md`, `FRONTEND.md`, `SECURITY-OPERATIONS.md`, `BACKUP-RECOVERY.md`, `DEPLOYMENT.md` (placeholders only) and approved decisions |
| Acceptance    | All scenarios PASS or explicitly DEFERRED; no open Critical or High findings                                                                                                                                                                                                                                                                                   |
| Approval gate | Final Phase 2 approval. Phase 3 needs separate authorization                                                                                                                                                                                                                                                                                                   |

## Notes

- **Fewer PRs is possible but not recommended.**
  - 2.4 and 2.5 could merge into one PR, but 2.5 alone touches a Phase 1 table, so it stays
    separate.
  - 2.7 and 2.8 are split exactly as requested, so the relationship model is reviewed before
    access depends on it.
- **No batch introduces** scheduling, attendance, compensation, payroll, volunteer hours,
  leave or departments **[Confirmed / Decision P35]**.
