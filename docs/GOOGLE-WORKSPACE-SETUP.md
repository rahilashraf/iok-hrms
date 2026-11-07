# Google Workspace Setup for HRMS Documents

Status: **guide only.** Nothing described here has been provisioned. Do not create Google Cloud
projects, service accounts, keys or Shared Drives for production, and do not enable production
document routes, until IOK has approved each open item in
[Production prerequisites](#production-prerequisites-still-open). This guide follows the
decisions recorded in `docs/DECISIONS.md` (Phase 2 Batch 2.10, approved 2026-11-07).

## 1. What HRMS needs

| Item               | Value                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity           | A **dedicated** Google Cloud service account used only by the HRMS API                                                                                                            |
| Drive location     | One **Shared Drive** reserved for HRMS documents (optionally one folder inside it, created by HRMS)                                                                               |
| Shared Drive role  | **Contributor** (`writer`): can create files; cannot move or delete them. **Not** Content manager                                                                                 |
| OAuth scope        | `https://www.googleapis.com/auth/drive.file` only                                                                                                                                 |
| Delegation         | **None.** Domain-wide delegation is not approved; HRMS never acts as a user                                                                                                       |
| API                | Google Drive API v3                                                                                                                                                               |
| HRMS configuration | `DOCUMENT_STORAGE=google_drive`, `GOOGLE_DRIVE_SHARED_DRIVE_ID`, optional `GOOGLE_DRIVE_FOLDER_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` (secret) |

HRMS never asks for a broader scope or role on its own. If a needed operation fails under
`drive.file` or Contributor, it fails closed, and the missing capability must be reported for
review (see [§5](#5-verify-that-drivefile-is-sufficient)).

## 2. Before you start: confirm the Workspace can support this

Confirm, with IOK's Google Workspace administrator:

1. The Workspace edition supports **Shared Drives** and allows a **service account from IOK's
   own Google Cloud organization** to be added as a member of a Shared Drive. Some editions or
   organization policies block external or service-account members; this must be confirmed,
   not assumed.
2. Where Drive data is stored. **Canadian data residency is a requirement** (P28) and is not
   relaxed without IOK's explicit approval. Record which Workspace data-region controls apply,
   if any, and whether they cover Drive content for this Shared Drive.
3. Whether Drive **file version history, retention rules or Vault holds** are available and
   which will be used to protect evidence (see [§7](#7-safeguards-that-are-iok-s-to-operate)).
4. Who the **Shared Drive managers** are (a small, named group; never the service account).

If any answer is "no" or "unknown", stop: production stays on `DOCUMENT_STORAGE=none`.

## 3. Synthetic test environment first

All verification uses a **synthetic, non-production** setup. No real employee or volunteer
document is ever uploaded to it.

1. A separate Google Cloud project for testing (for example `iok-hrms-docs-test`).
2. A separate test Shared Drive (for example "HRMS Documents — TEST (synthetic only)").
3. A separate test service account in that project, Contributor on the test Shared Drive only.
4. Synthetic files only (the integration tests generate them; never scans of real papers).

## 4. Provisioning steps (performed by IOK's administrators, when approved)

These steps are listed so IOK can perform them; HRMS developers do not perform them on IOK's
behalf.

1. **Google Cloud project:** create a project dedicated to HRMS documents. Enable only the
   **Google Drive API**.
2. **Service account:** create `hrms-documents@<project>.iam.gserviceaccount.com`. Grant it no
   project IAM roles (it needs none to call the Drive API on files it is given access to).
   Do **not** enable domain-wide delegation.
3. **Key:** create a JSON key **only if** no keyless option is approved. Store the private key
   only in the deployment platform's secret store (Railway variables marked secret). Never in
   git, tickets, chat or e-mail. Record who created it and when; plan rotation (§8).
4. **Shared Drive:** create one Shared Drive for HRMS documents. Settings to review:
   - members: the named managers, and the service account as **Contributor**;
   - "Allow people outside the organization to access files": **off**;
   - "Allow people who aren't shared drive members to access files": **off**;
   - "Allow viewers and commenters to download, print and copy": as IOK decides (HRMS never
     adds viewers);
   - link sharing: HRMS never creates links; IOK's policy should disallow public links.
5. **Optional folder:** HRMS can store files at the Shared Drive root (the default). If a
   folder is wanted, it must be one HRMS itself can see under `drive.file` (created through the
   API by the service account); put its ID in `GOOGLE_DRIVE_FOLDER_ID`.
6. **Configure HRMS (test environment first):**

   ```bash
   DOCUMENT_STORAGE=google_drive
   GOOGLE_DRIVE_SHARED_DRIVE_ID=<shared drive id>
   GOOGLE_SERVICE_ACCOUNT_EMAIL=hrms-documents@<project>.iam.gserviceaccount.com
   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY=<secret, PEM, newlines as \n>
   ```

   `DOCUMENTS_PRODUCTION_APPROVED` stays `false`. Even when `true`, production document routes
   remain `503` until an approved malware scanner exists (P30, P43).

## 5. Verify that `drive.file` is sufficient

The approval is explicit: **test whether `drive.file` covers every required operation; do not
assume it; do not fall back automatically.** Against the synthetic test Shared Drive, check:

| Operation (adapter method)                                     | Expected under `drive.file` + Contributor | Result (to record) |
| -------------------------------------------------------------- | ----------------------------------------- | ------------------ |
| Obtain a token (JWT bearer, no `sub`)                          | Succeeds                                  |                    |
| Create a file in the Shared Drive root (`put`)                 | Succeeds (file created by the app)        |                    |
| Create a file in `GOOGLE_DRIVE_FOLDER_ID` (if used)            | Succeeds only for an app-created folder   |                    |
| Read metadata incl. `sha256Checksum`, `appProperties` (`stat`) | Succeeds for app-created files            |                    |
| Download content (`get`, `alt=media`)                          | Succeeds for app-created files            |                    |
| Find by `appProperties` key (`find`, `files.list` with `q`)    | Returns app-created files only            |                    |
| List all HRMS files (`list`, `corpora=drive`)                  | Returns app-created files only            |                    |
| Delete, move or trash a file                                   | **Not attempted** (no such code)          | n/a                |

How to run: a developer runs the API locally with the **test** configuration, uploads synthetic
files through the API, downloads them, then runs `iok-cli documents-reconcile --verify`. Record
each row's outcome, the date, and who ran it. If any row fails, record the exact error reason
(no tokens or keys) and propose an alternative (for example: a different Shared Drive role, a
folder created by the service account, or a broader scope) **for review**; change nothing until
approved.

Known consequence of `drive.file`: HRMS sees only files it created. Files placed in the Shared
Drive by people are invisible to HRMS (and are not HRMS documents).

## 6. Orphaned files: administrative cleanup procedure

An "orphan" is a file HRMS stored in Drive whose database record was never committed (for
example the database failed after the upload, or a request was interrupted). HRMS records every
upload attempt **before** writing to Drive, marks failures `ORPHANED`, and never shows an
orphan as a document. HRMS cannot delete files (Contributor) and does not try.

1. **Report:** an operator runs, inside the deployed service:

   ```bash
   pnpm --filter @iok/api cli documents-reconcile
   ```

   Add `--verify` to also check every committed file (missing, altered or outside the Shared
   Drive). The JSON report contains identifiers only: storage object ids, Drive file ids and
   HRMS keys. `unknownStoreObjects` lists HRMS-marked Drive files no database row knows (for
   example after restoring the database to an earlier point than Drive).

2. **Review:** a separately authorized **Shared Drive manager** (not the service account)
   looks up each listed Drive file id. Before removing anything they confirm the file is not
   referenced by any committed version (the report never lists committed files as orphans) and
   that no retention or legal hold applies. When the database was restored to an earlier
   point, unknown files may be real documents uploaded after the backup: **keep them** and
   escalate to IOK for a recovery decision instead of deleting.
3. **Clean up** in Google Drive by hand, following IOK's retention policy (move to a
   restricted holding folder, or delete).
4. **Record** the outcome in HRMS (audited, irreversible):

   ```bash
   pnpm --filter @iok/api cli documents-resolve-orphan --object <storage object id> \
     --operator-user <the administrator's HRMS user id> --reason "<what was done>"
   ```

Historical document evidence is never removed by this procedure: it applies only to orphans.

## 7. Safeguards that are IOK's to operate

Contributor can still **edit** files it created, so the role alone does not make evidence
immutable. HRMS compensates (one file per version, SHA-256 on every download, detection of
missing or altered files, audit) but IOK should also decide:

- Drive **version history / retention / Vault** settings protecting the HRMS Shared Drive;
- an **independent backup** of the Shared Drive (the database backup does not include files),
  and how often it is tested by restoring;
- the **recovery procedure** when the database and Drive disagree (reconciliation report →
  administrator decision; never automatic deletion);
- monitoring of Shared Drive membership changes and sharing settings.

## 8. Credential management

- The private key is a production secret: platform secret store only; least-privileged access.
- Rotate on a schedule IOK sets and immediately when someone with access leaves: create a new
  key, update the secret, redeploy, verify an upload and download, then delete the old key.
- Revocation is safe: HRMS reports `503` for document routes and never retries a refused
  credential.
- Never log, print or paste the key; HRMS never logs it.

## Production prerequisites (still open)

Production document upload stays unavailable until IOK approves each of these:

| Item                                    | Decision | Status                                             |
| --------------------------------------- | -------- | -------------------------------------------------- |
| Canadian data residency                 | P28      | Open (not relaxed without IOK's explicit approval) |
| Workspace edition capabilities          | P28      | Open                                               |
| Shared Drive configuration and managers | P28      | Open                                               |
| Final authentication setup              | P28      | Open (service account approved in principle)       |
| `drive.file` sufficiency (§5)           | —        | Not yet tested against a real test Shared Drive    |
| Retention and version protection        | P28      | Open                                               |
| Independent backups and restore testing | P28      | Open                                               |
| Credential management and recovery      | P28      | Open                                               |
| Malware scanning service                | P30      | Open: **no real documents until approved**         |
