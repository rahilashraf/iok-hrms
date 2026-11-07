# Phase 2, Batch 2.11 — Documents, Qualifications and Eligibility Frontend

Scope: the user interface for the Batch 2.10 documents, qualifications and eligibility API
(authorized 2026-11-07), on `main` at `4858548` (the Batch 2.10 merge). Primarily frontend,
with one small, read-only backend addition (below). No Batch 2.12 or 2.13 work.

Screenshots: `docs/screenshots/phase-2/batch-2.11/`. Verification:
[`BATCH-2.11-LOCAL-VERIFICATION.md`](BATCH-2.11-LOCAL-VERIFICATION.md). Security and UX review:
[`BATCH-2.11-SECURITY-REVIEW.md`](BATCH-2.11-SECURITY-REVIEW.md).

| Status                              | Answer                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Implemented and tested locally      | **Yes**: the real API with its in-memory test store (`DOCUMENT_STORAGE=memory`), synthetic people and generated files only    |
| Production document storage enabled | **No.** Unchanged from Batch 2.10: production document routes answer `503`, and the UI explains it (it never works around it) |
| Google Workspace configured         | **No**                                                                                                                        |

## Principles

- **The API decides.** Every list, count and record shown is what the Batch 2.10 API returns
  for the caller (filtered in SQL for scope, restricted categories, program visibility,
  transfers and age protection). The browser never loads a wider set to filter it. Controls
  appear only for permissions the caller holds, as a convenience; every request is authorized
  by the API, and refusals are shown in the API's words.
- **No hidden existence.** Hidden and missing records look the same (`404`). Evidence ids the
  API does not return are never shown; the evidence picker lists only documents the API
  returns for the caller. Restricted categories are not offered (filters, upload) to anyone who
  could not see such documents.
- **No document data in browser storage.** Downloads are fetched from the HRMS API into an
  in-memory object URL that is revoked at once; nothing is put in local or session storage or
  any cache the app controls. Per-person sections are keyed by Person, so nothing carries over
  between profiles.
- **Honest uploads.** The progress bar reports the real transfer to this site
  (`XMLHttpRequest` upload events); a completed transfer is shown as “waiting for HRMS to
  confirm”, and success only when the API answers. Retries reuse the same Idempotency-Key, so a
  repeat is replayed, never stored twice. An interrupted or unreadable answer is shown as
  **uncertain**, with “Check the latest records” and a safe retry.

## Routes and navigation

| Where                                      | What                                                                                             | Shown to (usability only)                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Person profile → **Documents**             | List (status and category filters, server paging), upload, details, versions, decisions, archive | `documents.read` at a non-SELF scope                                   |
| Person profile → **Qualifications**        | List with history, add, correct, archive, verify / reject / revoke with evidence                 | same                                                                   |
| Person profile → **Eligibility**           | Derived requirements and states for the work the caller covers (informational only)              | same                                                                   |
| `/my-documents` (Workforce → My Documents) | Own documents in self-visible categories; download                                               | `documents.read` (SELF or wider)                                       |
| `/documents/expiring` (Workforce)          | Expiring documents and qualifications, window 7–180 days, server paging                          | `documents.read` at a non-SELF scope                                   |
| `/organization/document-categories`        | List, create, edit, deactivate, reactivate                                                       | organization-wide `organization.read` (changes: `organization.manage`) |
| `/organization/qualification-types`        | List, create, edit, deactivate, reactivate                                                       | same                                                                   |
| `/organization/eligibility-requirements`   | List, create, end (effective-dated; never deleted)                                               | same                                                                   |

## Components (`apps/web/src/components/documents/`)

| File                            | Contents                                                                                                                                                                     |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `documents-section.tsx`         | Documents card (table on wide screens, cards on phones), badges, storage-unavailable state, `DocumentDetailDialog` (metadata, versions, history, download, actions, archive) |
| `upload-dialogs.tsx`            | `UploadDocumentDialog` (form → review → transfer → result) and `AddVersionDialog`; error and uncertain-result handling                                                       |
| `file-picker.tsx`               | Accessible file chooser with drag-and-drop shortcut, immediate size and signature checks, change/remove                                                                      |
| `decision-dialog.tsx`           | Verify / reject / revoke for an exact version: current state, method, note (required unless verifying), separation-of-duties explanation                                     |
| `qualifications-section.tsx`    | Qualifications card and dialogs; evidence picker; `EligibilitySection`                                                                                                       |
| `config-views.tsx`              | Document categories, qualification types, eligibility requirements                                                                                                           |
| `report-views.tsx`              | Expiring report and My Documents                                                                                                                                             |
| `apps/web/src/lib/documents.ts` | File checks, multipart upload with real progress, in-memory download, labels, decision order                                                                                 |

## Workflows

- **Upload:** category, title, optional assignment (the person's active current or upcoming
  work), issue and expiry dates (expiry required when the category says so), file → review →
  upload. Client checks (PDF, JPEG or PNG by signature; at most 10 MB; dates) are feedback only;
  the API checks again and decides. Explained failures: `413`, `415`, `429` (with the wait),
  `503` (storage not available: “nothing was uploaded”), `409` (with “Load the latest
  record”), validation errors on the fields.
- **Versions:** a new version is a new immutable file; the dialog says earlier versions and
  decisions are unchanged and that the new version starts unverified. Stale versions (`409`)
  offer a reload.
- **Decisions:** only the decisions the API accepts next are offered (none/rejected/revoked →
  verify or reject; verified → revoke). Not offered to the uploader of the version or the
  recorder of a qualification; the API refuses anyone else it must (the Person, the version's
  author) with an explained `403`. Decisions are appended; the history shows every version and
  decision.
- **Archive:** reason, current version, explanation that evidence is kept; `409` offers a reload.
- **Qualifications:** add (default validity explained), correct (creates the next version,
  needs verification again), archive, decide with evidence; history marks decisions on earlier
  versions and lists only evidence the reader may see.
- **Eligibility:** MET, EXPIRING_SOON, UNVERIFIED, EXPIRED, MISSING with one-line
  explanations and the assignments they apply to; informational only, blocks nothing.

## Privacy decisions applied

- **Decision 12:** the category editor locks “Restricted” and the visibility settings of a
  restricted category for anyone without organization-wide `documents.read_restricted` (with an
  explanation); the API enforces it.
- **Decision 13:** qualifications are shown to readers who cover the Person; evidence is listed
  only as the API returns it for that reader, and the picker offers only visible documents.
- **Decision 14:** program visibility is off by default; the explanation required by IOK sits
  beside the setting; enabling it on an existing category asks for confirmation first (the
  warning is brought into view and focused). Restricted categories can never be program-visible.
- **P43:** a `503` from document routes shows “Document storage has not been activated” and
  hides upload and download actions; qualifications and configuration keep working.

## Backend dependency (justified, read-only)

`GET /organization/document-options` returns the ACTIVE category names (with their restricted,
program-visible and expiry-required flags) and qualification type names (with default validity
and expiry rule). Without it, program-scoped document managers, who hold `documents.manage` but
not organization-wide `organization.read`, could not choose a category or type and so could not
upload documents or record qualifications at all. Guard: any of `organization.read` or
`documents.manage`; no documents, counts or descriptions. Restricted categories are listed only
to callers with organization-wide `documents.read_restricted` or `organization.read` (review
finding M1), so a program manager never learns their names. Route-protection table and an
integration test updated. No database change.

## Same-origin forwarder

`apps/web/src/lib/server/forward.ts` accepts bodies up to 10 MB + 64 KB **only** for
`multipart/form-data` POSTs to `people/:id/documents` and `documents/:id/versions` (1 MB
elsewhere, unchanged), keeps every existing header rule (cookies, CSRF, Idempotency-Key,
boundary in `content-type`), and now relays `content-disposition`, `content-length` and
`content-security-policy` from the API so downloads keep their attachment name and sandbox.

## Tests

| File                                           | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/e2e/workforce-documents.e2e.ts` (20) | A13 for Owner, Safeguarding, Admin, HR, School and Weekend managers, supervisor, Payroll, minors; direct-URL and mixed-id download refusal; audited downloads; My Documents (visible, restricted self-visible, hidden, other person, SELF never on `/people`); upload validation (missing fields, unsupported, oversize, expiry), PDF/JPEG/PNG uploads, double click; `503`, `429` and interrupted uploads; storage unavailable; versions and history; verify, revoke (note required), reject; self-verification hidden and refused; archive with a stale version; A14 (record, verify with filtered evidence, correct → new version unverified, expiry → Expired, re-verify → Expiring soon, history kept); qualification archive; category CRUD, program-visibility confirmation, conflict reload, Admin locks; qualification types; requirements create and end; expiring report scoping; navigation; phone layout; axe |
| `apps/web/src/lib/documents.spec.ts` (6)       | Signature checks, file checks, decision order, labels, Content-Disposition names, sizes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/web/src/lib/server/forward.spec.ts`      | Upload body limit only for the two multipart routes; download headers relayed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/api/test/qualifications.int-spec.ts`     | `GET /organization/document-options` for a manager without `organization.read` (restricted categories omitted; Owner sees them); refusal without either permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

A14 runs in the browser against the real API date (the browser cannot move the API's clock);
expiry changes are made by correcting the expiry date. The clock-advanced A14 remains in the
Batch 2.10 API suite.

## Known limitations

- No per-document page: details open in a dialog from the profile (the API has no single
  document read; the list item is the authorized record).
- Evidence offered for new decisions is each document's current version.
- Upload progress needs the browser to report `lengthComputable` (all current browsers do).
- Production document storage remains unavailable (P28, P30, P43); live Google Drive untested.
- Decision buttons are hidden only for the uploader of a version. For the reader's own Person
  record, or a version they corrected, the API refuses and the dialog explains why (review L9).
- The idempotency key is derived from the upload's fields and file; two deliberately identical
  uploads within 24 hours replay the first (review L7; the dialog says it was already uploaded).
- A hidden minor's profile shows the same generic "not found" as any record outside scope
  (review L12, intended: it reveals nothing).
- See `BATCH-2.11-SECURITY-REVIEW.md` for the full review disposition.
