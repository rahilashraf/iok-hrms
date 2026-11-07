# Phase 2, Batch 2.10 — Documents, Qualifications, Eligibility and Google Drive Integration (Backend)

Scope: the backend for workforce documents, qualifications, verification evidence, derived
eligibility and the provider-independent document store with a Google Drive adapter
(authorized 2026-11-07), on `main` at `252c94c` (the Batch 2.9 merge). **Backend only:** no
Batch 2.11 frontend. Verification: [`BATCH-2.10-LOCAL-VERIFICATION.md`](BATCH-2.10-LOCAL-VERIFICATION.md);
security review: [`BATCH-2.10-SECURITY-REVIEW.md`](BATCH-2.10-SECURITY-REVIEW.md); setup guide:
[`../GOOGLE-WORKSPACE-SETUP.md`](../GOOGLE-WORKSPACE-SETUP.md).

| Status                              | Answer                                                                                                                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Implemented and tested locally      | **Yes**: synthetic files, the in-memory store and a mocked Drive API                                                                                                                                              |
| Ready for real production documents | **No.** Production document routes answer `503`. Open: Canadian residency, Workspace capabilities, Shared Drive setup, authentication, retention, backups, credentials, recovery (P28) and malware scanning (P30) |
| Live Google Drive tested            | **No.** No credentials were provisioned and no Workspace configuration was changed. `drive.file` sufficiency is untested (setup guide §5)                                                                         |

## Principle

**Google Drive stores document bytes. PostgreSQL stores structured records and evidence. HRMS
owns authorization and workflow.** All storage goes through `DocumentStore`
(`apps/api/src/documents/storage/document-store.ts`); no Drive link is ever pasted, stored or
returned, and no response carries a provider, key or file ID.

## Decisions applied (approved 2026-11-07, `DECISIONS.md`)

P12c (ADMIN: non-restricted `documents.read` and `documents.manage` only), P23 (restricted
categories: organization-wide `documents.read_restricted`; self only where the category is
`VISIBLE`, default `HIDDEN`), P26 (nothing seeded), P29 (10 MB; PDF, JPEG, PNG; 30 uploads per
user per 10 minutes), P43 (production `503`; never local or memory storage), P44 (no eligibility
snapshots; all verification evidence kept), EMPLOYEE `documents.read` at SELF, the Google Drive
service-account identity (Contributor, `drive.file`, no delegation) and durable orphan tracking.
P28 is partly decided (Google Drive) and P30 stays open.

## What was built

### Database (migration `20261113120000_documents_qualifications`, forward-only)

| Table                            | Notes                                                                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document_categories`            | `restricted`, `self_service_visibility` (default `HIDDEN`), `program_visible`, `requires_expiry`; CHECK: never restricted **and** program-visible                          |
| `qualification_types`            | `default_validity_months` (1–600), `requires_expiry`                                                                                                                       |
| `eligibility_requirements`       | Type + optional program, position, engagement kind; start/end dates; only the end date and note change, and it can only move earlier                                       |
| `document_storage_objects`       | The storage ledger: opaque key, provider reference, SHA-256, size, type; `PENDING → COMMITTED` or `PENDING → ORPHANED → RESOLVED` only                                     |
| `workforce_documents`            | Person, category, optional same-Person assignment, title, `ACTIVE`/`ARCHIVED`, `version_count`, `version`                                                                  |
| `workforce_document_versions`    | **Immutable** (only `scan_status` changes); backed by exactly one `COMMITTED` object with the same digest, size and type                                                   |
| `document_verifications`         | **Append-only**; never the uploader or the Person; `REVOKED` only after `VERIFIED`; serialized per version                                                                 |
| `person_qualifications`          | Versioned; every change creates the next version and must leave its revision (deferred check)                                                                              |
| `person_qualification_revisions` | **Append-only** snapshot of every version                                                                                                                                  |
| `qualification_verifications`    | **Append-only**; tied to an exact version (composite key); records the expiry at decision; never the creator, the version's author or the Person; only the current version |
| `qualification_evidence`         | Exact document versions; **same Person** by composite foreign keys; attached only with the decision, from an active document                                               |

Permissions added: `documents.read` (Org, Program, Assigned, Self), `documents.read_restricted`
(Org), `documents.manage` (Org, Program), `documents.verify` (Org, Program). OWNER all four,
ADMIN read and manage, EMPLOYEE read (SELF). The built-in EMPLOYEE/SELF delegation exception
now also covers `documents.read` (an administrator may grant EMPLOYEE without holding it; it
reaches only the grantee's own documents).

### API (`apps/api/src/documents/`)

| Area           | Routes                                                                                                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration  | `/organization/document-categories`, `/organization/qualification-types` (list, detail, create, update, deactivate, reactivate); `/organization/eligibility-requirements` (list, detail, create, end). `organization.read` / `organization.manage` organization-wide |
| Documents      | `GET/POST /people/:id/documents`; `GET/POST /documents/:id/versions`; `GET /documents/:id/versions/:versionId/content`; `POST /documents/:id/versions/:versionId/verifications`; `POST /documents/:id/archive`; `GET /documents/expiring`                            |
| Self-service   | `GET /me/documents`; `GET /me/documents/:id/versions/:versionId/content`                                                                                                                                                                                             |
| Qualifications | `GET/POST /people/:id/qualifications`; `PATCH /qualifications/:id`; `POST /qualifications/:id/archive`; `POST /qualifications/:id/verifications`; `GET /people/:id/eligibility`                                                                                      |

### Storage (`apps/api/src/documents/storage/`)

- `MemoryDocumentStore` (tests, with failure, tamper, delete and plant hooks),
  `LocalDocumentStore` (development; exclusive create, fsync, key-only names),
  `GoogleDriveDocumentStore` (Drive API v3; see ARCHITECTURE §9.3);
- `upload-validation.ts` (signature and trailer checks, declared-type consistency, filename
  sanitizing, `Content-Disposition`); `scanner.ts` (`NoDocumentScanner`: `NOT_SCANNED`, never
  approved); `store-factory.ts` (production refuses memory and local again, defence in depth);
- `document-reconciliation.service.ts` and the CLI commands `documents-reconcile` and
  `documents-resolve-orphan`.

Configuration: `DOCUMENT_STORAGE` (`none` default, `memory`, `local`, `google_drive`),
`DOCUMENT_LOCAL_DIR`, `DOCUMENT_UPLOAD_RATE_LIMIT` (30), `DOCUMENTS_PRODUCTION_APPROVED`
(false), `GOOGLE_DRIVE_SHARED_DRIVE_ID`, `GOOGLE_DRIVE_FOLDER_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`,
`GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` (secret). Production refuses `memory` and `local` at
startup. Configuration routes work whatever the storage setting; every document route is `503`
while storage is `none`, and in production until approved storage **and** an approved scanner
exist (no scanner exists, so production is always `503`).

## Authorization (decided in SQL; lists, counts and single reads agree)

| Reader                                          | Sees                                                                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization-wide `documents.read`              | Every non-restricted document of Persons they may see                                                                                                                     |
| + organization-wide `documents.read_restricted` | Restricted categories too (restricted needs **both** organization-wide)                                                                                                   |
| PROGRAM / ASSIGNED_PEOPLE `documents.read`      | Assignment-linked documents through the assignment's current coverage (transfer-protected); person-level documents only for `programVisible` categories; never restricted |
| SELF `documents.read` (EMPLOYEE)                | Own active documents in `VISIBLE` categories, through `/me/documents` only                                                                                                |
| Age-protected or UNKNOWN-age Person             | Additionally `workforce.read_minors` covering them                                                                                                                        |
| Supervision or oversight alone, Payroll Staff   | Nothing                                                                                                                                                                   |

Changes need `documents.manage` (upload, version, archive, qualifications) or `documents.verify`
(decisions) reaching the same document or Person **and** `documents.read` making it visible.
Hidden or missing records are `404`; `403` only when the record is visible. Downloads are
authorized on the **document**: a version ID from another document is `404`.

## Implementation clarifications (for review)

1. **Self-service routes.** Following the Batch 2.5 decision that SELF reaches the own Person
   only through `/me/*`, employees read their documents at `/me/documents` (and download at
   `/me/documents/:id/versions/:versionId/content`), not at `/people/:id/documents`. Self
   downloads are audited like any other. `/me/qualifications` is not built (not requested).
2. **Restricted needs both permissions organization-wide.** P23 says restricted documents are
   never reachable through unit scopes alone; the implementation requires organization-wide
   `documents.read_restricted` **and** organization-wide `documents.read` (or `.manage` /
   `.verify` for those actions).
3. **New documents must be visible to the uploader.** A program manager cannot upload a
   person-level document into a category that is not `programVisible` (they could not see it
   afterwards): `403`.
4. **Transfer protection for documents.** Like R1/L2 for supervision: program and supervisor
   readers see an assignment-linked document only if it was filed on or after the
   assignment's latest recorded transfer into its current program; untrustworthy history hides
   it (fail closed). Organization-wide readers see everything.
5. **Verification separation of duties** is stricter than the contract's minimum: a
   qualification decision is refused for the record's creator **and** for the author of the
   decided version (a corrector cannot approve their own correction); refusals are audited as
   `access.escalation_blocked` with `reason: self_verification`.
6. **Decision order** per version: none/REJECTED/REVOKED → VERIFIED or REJECTED; VERIFIED →
   REVOKED only; never the same decision twice in a row.
7. **Eligibility** considers the Person's current and upcoming ACTIVE assignments the caller
   can see (program, position, engagement kind; overlapping dates). Best state wins: MET >
   EXPIRING_SOON (verified, expiring within 30 days) > UNVERIFIED > EXPIRED > MISSING.
8. **Contract differences from API-CONTRACTS §8 (recorded there):** requirements have a `note`
   instead of a `name`; eligibility items list `assignmentIds`; the qualification create has no
   `evidenceVersionId` (evidence belongs to verification decisions); the expiring list includes
   qualifications (`kind`).
9. **Default validity.** A qualification without an expiry gets `issuedOn + defaultValidityMonths`
   when the type defines it (month-end clamped).
10. **Orphans.** "A compensating delete if the transaction fails" (API-CONTRACTS, earlier
    draft) is replaced by the approved orphan tracking: HRMS never deletes.
11. **Uploads per user** are counted at request admission (before the body is read), including
    refused attempts; the limiter is per API process (like the existing rate limiter).
12. **Restricted-category policy changes (security review H1, fixed).** Changing `restricted`, or
    the self-service or program visibility of a restricted category, and creating a
    self-visible restricted category, need organization-wide `documents.read_restricted` in
    addition to `organization.manage`. API-CONTRACTS §8 named only `organization.manage`;
    without this, ADMIN (P12c: no restricted access) could declassify a category. **Approved by IOK 2026-11-07 (Decision 12).**
13. **Qualifications are person-level.** Program and supervisor readers covering a Person see
    that Person's qualifications (evidence ids filtered to documents they can see); eligibility
    is narrowed to the assignments they cover. **Approved by IOK 2026-11-07 (Decision 13).**
14. **Person-level `programVisible` documents have no transfer cut-off** (they belong to the
    Person, not to a program); assignment-linked documents do. **Approved by IOK 2026-11-07 (Decision 14).**

### Decisions 12–14 (approved 2026-11-07)

- **12, restricted-category policy:** declassifying a restricted category, or changing its
  self-service or program visibility, needs organization-wide `documents.read_restricted` in
  addition to `organization.manage` (security fix H1 and its regression test kept).
- **13, qualifications are person-level:** PROGRAM and ASSIGNED_PEOPLE readers whose effective
  `documents.read` covers a Person see that Person's qualifications. Eligibility stays narrowed
  to the assignments the reader covers. Evidence is authorized independently: document version
  ids, metadata, versions and downloads each satisfy document authorization, so restricted or
  otherwise inaccessible evidence is never exposed because its qualification is visible
  (evidence ids are filtered per reader; citing evidence the verifier cannot see is refused).
- **14, program-visible person-level documents:** documents in a category explicitly set to
  `programVisible` are visible across every program that covers the Person, with **no
  transfer-date cut-off**. Assignment-linked documents keep the transfer protection; restricted
  and age-protection rules are unchanged.

**For the Batch 2.11 category configuration UI (privacy implication of `programVisible`):**
enabling it lets every program manager or supervisor whose access covers the Person, now or
later (for example after a transfer or a new assignment), see **all** person-level documents of
that category, including ones filed earlier under other programs. The UI should explain this
next to the setting, keep it off by default, warn when turning it on for a category that already
holds documents, and note that restricted categories can never be program-visible.

Tests for these decisions: `documents.int-spec.ts` "Decision 13" (per-role evidence filtering,
no hidden ids in responses, hidden evidence unreachable through document routes, program
verifier cannot cite restricted or other-program evidence, eligibility narrowing) and the
transfer test (assignment-linked document hidden from the new program, person-level
program-visible document filed before the transfer visible to it, downloads alike).

## Consistency: Drive and PostgreSQL are never atomic

Handled (tests in `documents-security.int-spec.ts` and `qualifications.int-spec.ts`):

| Situation                                        | Behaviour                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Store succeeds, database fails                   | `ORPHANED` (`database_commit_failed`) with its reference; never readable                                     |
| Failure before commit / interrupted request      | Stays `PENDING`; reconciliation marks it `ORPHANED` (`stale_pending`) and recovers the reference by key      |
| Concurrent retries, idempotency reuse            | `peek` before upload (no second write); a racing duplicate is `ORPHANED` (`idempotent_replay`)               |
| Concurrent version uploads, archive vs version   | Document row lock + `version`; the loser is `409` and its object `ORPHANED`                                  |
| Drive outage, throttling                         | Backoff retries, then `503`; upload object `ORPHANED` (`store_put_failed:UNAVAILABLE`)                       |
| Credential revocation                            | `503`, not retried                                                                                           |
| File deleted, changed or moved outside HRMS      | Download `503` + `workforce.document.content_unavailable`; `--verify` reports it                             |
| Failed orphan bookkeeping                        | Logged; the object stays `PENDING` until reconciliation                                                      |
| Database restored to an earlier point than Drive | Reconciliation lists HRMS-marked Drive files no row knows (`unknownStoreObjects`); kept for an administrator |

## Tests added

| File                                           | Covers                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/documents.int-spec.ts`          | **A13** (Owner, Admin, HR Officer, Safeguarding Officer, employee self, School and Weekend managers, ASSIGNED_PEOPLE supervisor, Payroll, coordinator), minors, downloads and version-ID bypass, upload scope, revoked and expired grants, transfer protection, versions and cursors, verification and self-verification, archive, metadata validation, expiring list counts, audit content          |
| `apps/api/test/documents-security.int-spec.ts` | Forged MIME, truncated, empty, unsupported, non-multipart, oversize `413`, no storage for unauthorized callers, idempotency replay and concurrent keys, store outage, credential failure, database failure after storage success, altered and deleted files, reconciliation and orphan resolution, database guards, production refusal and `503`, storage `none`, upload rate `429`                  |
| `apps/api/test/qualifications.int-spec.ts`     | Configuration (categories, types, requirements, no seeds, access changes audited), **A14** (MISSING → UNVERIFIED → MET → correction → EXPIRING_SOON → EXPIRED with the clock advanced; renewal; revocation; history kept), evidence rules, program-scoped eligibility, concurrent verifiers, correction vs verification race, document verifier/version/archive races, no dangling committed objects |
| `apps/api/src/documents/storage/*.spec.ts`     | Drive adapter against a mocked Drive API (scope, no delegation, `supportsAllDrives`, boundary checks, 401 refresh, 403/404/429/5xx, backoff, no blind re-create, integrity, never delete/move/share), local store, upload validation                                                                                                                                                                 |

## Limitations and follow-ups

- No live Google Drive test; `drive.file` sufficiency is unverified (setup guide §5).
- No malware scanning (P30). Production stays `503`.
- Upload rate limiting is per process (like the existing global limiter).
- Downloads are buffered (at most 10 MB) to verify the digest before any byte is sent.
- The Batch 2.11 frontend (document and qualification pages) is not started.
