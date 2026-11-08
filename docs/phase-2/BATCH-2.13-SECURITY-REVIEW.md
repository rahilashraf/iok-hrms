# Phase 2, Batch 2.13 — Independent Security Review (complete Phase 2)

## Summary

| Item         | Value                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| Scope        | The complete Phase 2 implementation, with its Phase 1 integration points                                |
| Baseline     | `main` at `a29225a8c4066db59f10c46595e1e87d9aba6f64`                                                    |
| Date         | 2026-11-08                                                                                              |
| Method       | Separate reviewer agent, read-only; given the code and the approved rules, not the author's conclusions |
| Verification | Every finding confirmed below was reproduced or fixed with a regression test                            |

The reviewer read:

- the approved rules: `DECISIONS.md`, `phase-2/OPEN-DECISIONS.md`, `ACCESS-CONTROL.md` and
  `phase-2/PERMISSIONS-AND-SCOPES.md`;
- the earlier reviews (Batches 2.8, 2.10 and 2.11).

It was asked to re-verify the earlier fixes and look for what they missed. It did not run code;
the author confirmed findings against the running API.

**Result**

| Severity          | Count | Status                                                            |
| ----------------- | ----- | ----------------------------------------------------------------- |
| Blocker, Critical | 0     | —                                                                 |
| **High**          | **1** | **Open: confirmed by reproduction; needs an owner decision (H1)** |
| Medium            | 1     | Fixed with a regression test (M1)                                 |
| Low               | 4     | Fixed (L1, L2, L3) or documentation corrected (L4)                |
| Informational     | 5     | Documented; I1 and I3 recommended for owner decision              |

The earlier fixes still hold:

- Batch 2.10 H1, M2, L3 and L6;
- Batch 2.11 M1: restricted category names are returned by `GET /organization/document-options`
  only to callers with organization-wide `documents.read_restricted` or `organization.read`;
- Batch 2.8 R1, R7 and L3.

**Phase 2 final acceptance requires no unresolved Critical or High finding, so it is blocked by
H1 until the owner chooses a fix (section "H1").** No approved policy was changed to close it.

## H1 — High — An Administrator can read an adult's protected details through an account they control

**Status: CONFIRMED (reproduced through the real API on 2026-11-08); open; owner decision required.**

**Path** (every step is an approved, audited operation):

1. An Administrator invites an account to an email address they control, with the built-in
   EMPLOYEE role at SELF. P12b's delegation exception lets an Administrator grant EMPLOYEE
   without holding `workforce.read_protected` (`apps/api/src/access/delegation.ts`).
2. With manual invitation delivery (the approved production default), the inviter receives the
   activation link and activates the account themselves.
3. The Administrator links that account to any adult Person they can see.
   `POST /people/:id/account-link` requires organization-wide `workforce.manage` and
   `users.manage`, control of the account's roles, a visible Person and no self-link
   (ARCHITECTURE §4.6). It does not require an email match or `workforce.read_protected`. If the
   Person is already linked, the Administrator can first unlink the existing EMPLOYEE account under
   the same rules.
4. Signed in as that account (password only: SELF grants need no MFA),
   `GET /me/person/protected-details` returns the Person's date of birth, age verification, and
   personal and emergency contacts.

**Also exposed (raised by the final review):** the same account reads, through
`GET /me/documents` and the `/me` download, the Person's documents in every category whose
self-service visibility is `VISIBLE`. That includes **restricted** categories an Owner made
self-visible (allowed by P23 and Decision 12), which the Administrator cannot read with
`documents.read_restricted`. This exposure is latent while production document routes answer
`503` (P43), but any fix and its regression tests must cover it.

**Exposure and limits:**

- The Administrator's own `GET /people/:id/protected-details` returns `403` in the same
  reproduction (P12b).
- Age-protected and UNKNOWN-age Persons are not exposed, because linking requires the Person to
  be visible.
- The invitation, the grant and the link are audited.
- The `/me` read is not audited. That was a Batch 2.5 implementation clarification; P31's approved
  text audits protected-detail reads without a self-service exception.

**Why it was not fixed in this batch.** Every preventive fix changes an approved rule:

- the link rules (ARCHITECTURE §4.6, Batch 2.5);
- acceptance scenario A8, where "Admin links Employee T's account";
- or P12b's delegation exception, which explicitly relies on "Batch 2.5 remains the boundary for
  linking".

The instruction for this batch is not to alter approved policy without explicit approval.

**Options for the owner (decision B13-1 in `OPEN-DECISIONS.md`):**

| Option                                                                                                                                 | Effect                                                                                                                        | Changes                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **A (recommended).** Linking and unlinking also require organization-wide `workforce.read_protected`                                   | Closes H1: only people already allowed to read protected details (Owner, an HR Officer custom role) can define whose they are | §4.6 rule 1; A8's actor becomes "an authorized administrator with protected access"; Admins can no longer link |
| B. Linking requires the account's email to equal one of the Person's active work emails, set before the link and not by the same actor | Narrows, but an Administrator can edit work contacts, so it depends on a further separation rule                              | §4.6; the suggestion becomes a requirement                                                                     |
| C. Linking is Owner-only (non-delegable)                                                                                               | Closes H1; most restrictive                                                                                                   | §4.6 rule 1; A8                                                                                                |
| D. Accept the risk, and audit `/me/person/protected-details` reads                                                                     | Detection only                                                                                                                | Batch 2.5 clarification reversed in favour of P31                                                              |

Options A and C can be combined with D. Once a decision is approved, the fix is small (a
permission check in `account-link.service.ts` and, for D, one audit call), with regression tests:

- Admin invites and activates an account, links it → `403` `access.escalation_blocked`;
- Admin unlinks an employee's account, then links their own → `403`.
- with an approved option D, the `/me` protected-details read and `/me` document downloads are audited.

## Fixed in this batch

| #   | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                | Fix                                                                                                                                                                                                                                                                                                                                          | Regression test                                                                                                                                                                                                            |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | The eleven Batch 2.10 tables had row-level DELETE/UPDATE guards but **no TRUNCATE guard**. Every earlier undeletable or append-only table has one, and `API-CONVENTIONS.md` says TRUNCATE is refused for every role. Confirmed on the disposable test database: `TRUNCATE document_categories CASCADE` emptied documents and versions, and `TRUNCATE qualification_evidence` succeeded | Additive migration `20261114120000_documents_truncate_guards`: `BEFORE TRUNCATE … FOR EACH STATEMENT` on all eleven tables, reusing the existing guard functions. No data or row-level change                                                                                                                                                | `documents-migration.int-spec.ts` "refuses TRUNCATE on every documents and qualifications table": plain and CASCADE, on every table. **Mutation-checked:** fails without the migration. The backup rehearsal probes it too |
| L1  | Low      | Idempotent replays of `POST /people/:id/supervision` and `POST /organization/programs/:id/oversight` returned the stored response, which names a Person, without re-checking that Person's visibility (the gap the Batch 2.8 re-review closed for assignment supervision)                                                                                                              | Both paths check the named Person's visibility **before** any replay                                                                                                                                                                                                                                                                         | `scoped-supervision-visibility.int-spec.ts` "replays of general supervision and oversight no longer name a hidden Person": reclassification to minor, then replay → `400`, id absent. **Mutation-checked**                 |
| L2  | Low      | The web forwarder read a body without Content-Length (chunked) entirely into memory before applying the size limit                                                                                                                                                                                                                                                                     | `readBounded()` counts bytes while streaming and cancels the stream past the limit (`413`), with or without Content-Length                                                                                                                                                                                                                   | `forward.spec.ts` "stops reading a streamed body without Content-Length at the limit": an endless stream is refused after about the limit; a small stream is relayed whole                                                 |
| L3  | Low      | The backup rehearsal did not fingerprint or probe the documents and qualifications tables                                                                                                                                                                                                                                                                                              | `scripts/backup-restore-rehearsal.sh` fingerprints the eleven tables and idempotency keys. It checks TRUNCATE/UPDATE refusal and the guard triggers, and that the metadata is consistent: version counts, committed storage objects, the version's Person and qualification revisions. It states that document files are **not** in the dump | Run on populated data: all checks PASS, fingerprints match (see the verification report)                                                                                                                                   |
| L4  | Low      | `ACCESS-CONTROL.md` lacked the four `documents.*` permissions and the Admin and Employee document grants, and gave the Owner 34 permissions instead of 38                                                                                                                                                                                                                              | Catalogue and built-in role rows corrected from the database                                                                                                                                                                                                                                                                                 | Documentation; the catalogue tests remain authoritative                                                                                                                                                                    |

## Informational

| #   | Finding                                                                                                                                                                                        | Disposition                                                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | A custom role may hold organization-wide `workforce.manage` without `workforce.read`. Duplicate detection and mutation responses then return names and tier-1 details of non-protected Persons | **For owner decision (B13-4):** recommend that defining a role with `workforce.manage` requires `workforce.read`. No built-in role is affected                                                 |
| I2  | User detail shows the `scopeId` of an ASSIGNED_PEOPLE grant (the anchor Person's id) even when that Person is hidden from the reader                                                           | An id only; no name or data. Documented                                                                                                                                                        |
| I3  | One `DATABASE_URL` serves migrations and runtime; the application connects as the table owner, so it could in principle disable triggers or set the `iok.allow_*` flags                        | **Recommended for production (B13-5):** a separate owner/migration role and a DML-only runtime role (`SECURITY-OPERATIONS.md`, "Database roles"). Not changed: no production credentials exist |
| I4  | `NODE_ENV` defaults to `development`; every production guard (memory/local storage refused, secure cookies, HTTPS origins, MFA test key refusal) depends on it                                 | The deployment template sets it; `DEPLOYMENT.md` now lists it as a required check. Failing closed when unset is recommended for a later change                                                 |
| I5  | `/me/*` reads are not audited (by design, Batch 2.5)                                                                                                                                           | Part of H1 option D                                                                                                                                                                            |

## Plan inconsistency found during acceptance (not a security defect)

- **Two verifiers on one version (§4 vs A16).** The test plan's §4 expects "both decisions
  appended in order". A16 and the implementation refuse the second identical decision with `409`
  ("never the same decision twice in a row", Batch 2.10 notes).
- **Separation of duties.** The implementation also refuses verification by the author of a
  qualification correction, which is stricter than the plan.
- **Status.** Both are safer than the alternatives, but neither is recorded as an approved
  decision. Recorded for ratification as B13-2 and B13-3.

## Checked and found sound (reviewer's summary)

- **Sessions, MFA, grants and delegation:**
  - Sessions re-check revocation, idle and absolute expiry, user status and credential state on
    every request.
  - Deactivation revokes sessions, every grant (including SELF), invitations, resets and MFA
    challenges.
  - MFA step-up is evaluated from live grants, and any non-SELF grant requires it. A17 now
    asserts this for PROGRAM and ASSIGNED_PEOPLE grants.
  - Grant expiry and revocation take effect on the next request. The lifecycle browser test
    shows this for both.
  - Self-grants are refused, and Owner grants are Owner-only.
  - Non-delegable permissions are guarded by a trigger and `assertCanDefine`.
- **Scopes:**
  - The resolvers match the SQL coverage functions.
  - SELF works only on `/me`.
  - Inactive programs and anchors cover nothing.
  - Ended work is covered only organization-wide.
  - Transfer cut-offs apply to history, supervision and assignment-linked documents.
- **Documents:**
  - Restricted documents need organization-wide coverage and `read_restricted`.
  - Person-level documents reach unit scopes only in `programVisible` categories.
  - A version is bound to its document for content, verification and evidence.
  - Downloads check SHA-256 and size, are audited, and are sent as attachments with `nosniff`,
    a sandbox CSP and `no-store`.
- **Production gate:**
  - Production refuses memory and local storage.
  - Document routes answer `503` until an approved provider **and** an approved malware scanner
    exist. No scanner is approved, so production stays `503`.
  - The Drive adapter enforces the Shared Drive boundary with backend-only credentials, and the
    browser never contacts Drive.
- **Idempotency:** keys are per actor, scope and body hash. Document, qualification, assignment
  supervision and (now) general supervision and oversight replays re-check visibility.
- **SQL:** no unsafe raw SQL with values. Every `Prisma.raw` is a constant or a validated enum.
- **Errors and secrets:** errors are generic, and no committed secrets were found (gitleaks over
  history is clean).
- **Age protection:** applied to lists, counts, documents, qualifications, eligibility, the
  expiring report, user-detail Person links and `/me` supervisors.
