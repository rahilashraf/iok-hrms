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

| Severity          | Count | Status                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Blocker, Critical | 0     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **High**          | **1** | **Fixed** under owner decision B13-1 (2026-11-08); attack-chain regression test, mutation-checked. The re-review found a related new High, A1 (account takeover by recovery); **A1 is fixed under decision B13-6**; its follow-ups F1 (High) and F2 (Medium, B13-8) are fixed too. No High administrator escalation remains. The operational High risk of manual recovery delivery to authorized personnel remains (B13-7, not production-ready) |
| Medium            | 1     | Fixed with a regression test (M1)                                                                                                                                                                                                                                                                                                                                                                                                                |
| Low               | 4     | Fixed (L1, L2, L3) or documentation corrected (L4)                                                                                                                                                                                                                                                                                                                                                                                               |
| Informational     | 5     | I1 resolved (B13-4); I3 approved for production (B13-5); I5 changed by B13-1; I2, I4 documented                                                                                                                                                                                                                                                                                                                                                  |

The earlier fixes still hold:

- Batch 2.10 H1, M2, L3 and L6;
- Batch 2.11 M1: restricted category names are returned by `GET /organization/document-options`
  only to callers with organization-wide `documents.read_restricted` or `organization.read`;
- Batch 2.8 R1, R7 and L3.

**Owner decisions (2026-11-08):** B13-1 to B13-5 approved (`DECISIONS.md`). H1 is fixed under
B13-1. The independent re-review of the changed rules is in the section "Re-review after the
owner decisions". A1 is fixed under B13-6; see "B13-6: linked-account recovery" at the end.

## H1 — High — An Administrator can read an adult's protected details through an account they control

**Status: CONFIRMED (reproduced through the real API on 2026-11-08); FIXED under owner decision B13-1 (option A plus D, approved 2026-11-08).**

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

**Decision and fix (B13-1, approved 2026-11-08: option A, with D's audit):**

- **Permission.** `POST /people/:id/account-link` and `…/account-link/remove` now require
  organization-wide `workforce.read_protected` in addition to every earlier rule. It is checked in
  two places:
  - the controller guard (`account-link.controller.ts`);
  - again inside the access-controlled transaction (`account-link.service.ts`, `mutations.run`).

  The route-protection table was updated. The profile offers linking only to holders of all three
  permissions.

- **Audit.** Successful `GET /me/person/protected-details` reads are audited
  (`workforce.person.protected_viewed`, `details: { view: 'self_protected_details' }`, in the read
  transaction), as P31 requires. `/me` document downloads keep their existing audit. No event
  holds a protected value or document content.
- **Regression tests (the real attack chain):** `account-link-escalation.int-spec.ts`:
  1. The Admin invites and activates an Employee account (manual delivery).
  2. Linking it to an adult Person → `403`, nothing linked, `access.denied` audited.
  3. Unlinking a genuine Employee link to replace it → `403`, link kept; replacement `403`.
     4–5. The controlled account gets `404` on `/me/person`, `/me/person/protected-details`,
     `/me/documents` and both `/me` downloads (a restricted self-visible category and an
     ordinary one). The Admin's own routes stay `403`/`404`, and no download is recorded.
  4. The Owner and the HR Officer link and unlink legitimately. The linked Employee reads their
     protected details and both self-visible documents.
  5. The earlier constraints still bind an authorized linker: no self-link, account control
     (Owner and Payroll accounts), a hidden minor gives `404`, a deactivated account gives `409`.
  6. The audit events for the own read and the download contain neither the date of birth nor
     the document title or content.
- **Mutation check:** with the fix reverted, 4 of the 6 tests fail.
- **Updated tests:** `account-link.int-spec.ts` (A8: the HR Officer links; an ordinary Admin
  `403`; the own read audited once) and `workforce.e2e.ts` A8 (no link action for an Admin).

## Informational

| #   | Finding                                                                                                                                                                                                                                                                                                                                          | Disposition                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | A custom role may hold organization-wide `workforce.manage` without `workforce.read`. Duplicate detection and mutation responses then return names and tier-1 details of non-protected Persons. **Resolved by B13-4** (validation on create and edit; older roles confer no `workforce.manage` until corrected; `role-dependencies.int-spec.ts`) | **For owner decision (B13-4):** recommend that defining a role with `workforce.manage` requires `workforce.read`. No built-in role is affected                                                 |
| I2  | User detail shows the `scopeId` of an ASSIGNED_PEOPLE grant (the anchor Person's id) even when that Person is hidden from the reader                                                                                                                                                                                                             | An id only; no name or data. Documented                                                                                                                                                        |
| I3  | One `DATABASE_URL` serves migrations and runtime; the application connects as the table owner, so it could in principle disable triggers or set the `iok.allow_*` flags                                                                                                                                                                          | **Recommended for production (B13-5):** a separate owner/migration role and a DML-only runtime role (`SECURITY-OPERATIONS.md`, "Database roles"). Not changed: no production credentials exist |
| I4  | `NODE_ENV` defaults to `development`; every production guard (memory/local storage refused, secure cookies, HTTPS origins, MFA test key refusal) depends on it                                                                                                                                                                                   | The deployment template sets it; `DEPLOYMENT.md` now lists it as a required check. Failing closed when unset is recommended for a later change                                                 |
| I5  | `/me/*` reads are not audited (by design, Batch 2.5). **Changed by B13-1:** own protected-detail reads are now audited                                                                                                                                                                                                                           | Part of H1 option D                                                                                                                                                                            |

## Plan inconsistency found during acceptance (not a security defect)

- **Two verifiers on one version (§4 vs A16).** The test plan's §4 expects "both decisions
  appended in order". A16 and the implementation refuse the second identical decision with `409`
  ("never the same decision twice in a row", Batch 2.10 notes).
- **Separation of duties.** The implementation also refuses verification by the author of a
  qualification correction, which is stricter than the plan.
- **Status.** Both were **ratified by the owner on 2026-11-08** as B13-2 and B13-3, with explicit
  tests (`phase2-acceptance.int-spec.ts` "B13-2 (qualification)", "B13-2 (document version)",
  "B13-3"); the plan's §4 wording was corrected.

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

## Re-review after the owner decisions

A separate read-only reviewer re-checked commit `909f41d` on 2026-11-08: the account-linking
attack chain, role validation and the changed rules.

**Result:** no Blocker or Critical. One new High (A1) needed an owner decision; it is **fixed
under B13-6** (next section). One Low (A2) was fixed. Two items are Informational.

| #   | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | **High** | **Takeover of an already-linked Employee account.** An Administrator holds `users.manage` and controls Employee-only accounts (P12b exception). They can issue a password reset for a **linked** Employee account; with manual delivery they receive the reset link. They set a password and sign in (SELF-only access needs no MFA), then read that Person's protected details and self-visible documents through `/me`. The same root cause applies to reactivation (which issues a reset link, the link survives deactivation) and to reissuing an invitation for a pending account that was already linked. B13-1 closes linking, not this. **Reproduced through the real API on 2026-11-08** (scratch test, not committed): the reset succeeded and `/me/person/protected-details` returned the date of birth | **Fixed under B13-6 (2026-11-08); see the next section.** At the time: open, because it changes approved Phase 1 account-administration rules (administrator-assisted reset, reactivation, invitations, P12b), so it was not changed without approval. Limits: noisy (the victim's password stops working and their sessions end); audited (`identity.password_reset.issued`, then `workforce.person.protected_viewed`); if the victim has MFA enrolled, one Admin cannot also reset MFA (separation of duties) |
| A2  | Low      | Reactivating a custom role did not run the B13-4 dependency check (create and edit did). The runtime filter already failed closed, so nothing was conferred                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | **Fixed:** reactivation validates like an edit (`role-dependencies.int-spec.ts` "reactivating a role that breaks the rule is refused")                                                                                                                                                                                                                                                                                                                                                                          |
| A3  | Info     | `GET /people/:id/account-link/suggestions` remains available to Administrators (it shows which unlinked accounts match a work email)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Harmless now that Administrators cannot link; unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A4  | Info     | The own protected-detail audit is written in the read transaction: if the audit write fails, the read fails (fail closed); one audit row per view                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Intended; watch audit volume                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

**Options for B13-6:**

- **A (recommended):** issuing a password reset, an MFA reset, a reactivation or an invitation
  reissue for an account that is **linked to a Person** additionally requires organization-wide
  `workforce.read_protected`. This is the same reasoning as B13-1: whoever can make an account
  usable again decides who reads that Person's protected data.
- **B:** for linked accounts, never return a manual link to a holder without that permission.
  Without an email provider, this is equivalent to A in practice.
- **C:** accept the risk as detectable (it is noisy and audited) and rate it Medium.

**Interim mitigation until decided:** limit Administrator accounts to trusted staff, and review
`identity.password_reset.issued` and `identity.user.reactivated` events for linked accounts in
the weekly audit review (`SECURITY-OPERATIONS.md`).

**Checked and found sound by the re-review:**

- **Writes of `users.person_id`:** only link and unlink write it. Invitations, user edits, Person
  creation, bootstrap and reactivation never set it. The guard trigger blocks re-pointing.
- **Permission check:** B13-1 is checked in the guard and again in the transaction, against the
  organization target. PROGRAM, SELF and ASSIGNED_PEOPLE `workforce.read_protected` cannot
  satisfy it. Unlink and relink races are serialized by the exclusive lock.
- **Identity:** an ASSIGNED_PEOPLE anchor must be the actor's own live linked Person, and `/me`
  re-reads the link inside the transaction.
- **Audit:** the protected-detail audit holds no values.
- **B13-4 filter:** it is applied at the only source of effective permissions (`loadGrants`):
  guard, coverage, `/access/me`, MFA requirement and delegation. Validation runs on create and
  edit, and now on reactivation.
- **Tests:** the B13-2 and B13-3 tests isolate the rules correctly.
- **Regressions:** none in Phase 1 or other Phase 2 authorization.

## B13-6: linked-account recovery (A1 remediation, 2026-11-08)

**Decision B13-6 (option A, approved 2026-11-08):** for an account linked to a Person, every
administrative operation that can make the account usable by its operator also needs
organization-wide `workforce.read_protected`, on top of all existing requirements. It is enforced
in `AccountControl.assertRecoveryAuthority`, inside the mutation transaction and under the
access-control lock, **before** any token is created. Refusals are audited
(`access.escalation_blocked`, `reason: linked_account_recovery`) without secrets.

**Two different questions, answered separately:**

1. **Admin authorization escalation (A1): FIXED.** An ordinary Administrator can no longer obtain
   a usable credential for a linked account by password reset, MFA reset, reactivation,
   invitation reissue or (after re-review F1) a new invitation. All ten attack chains are
   regression-tested through the real API (`account-recovery-escalation.int-spec.ts`; 8 tests,
   chains 1–10 plus 4b). Mutation checks: with the check removed, 5 of the 7 original tests fail;
   with the F1 guard disabled, test 4b fails.
2. **Authorized personnel receiving usable recovery links: REMAINS, documented, NOT
   PRODUCTION-READY.** Delivery is manual, so the Owner or HR Officer who issues a link receives
   it and could impersonate the employee (including reading the employee's self-visible
   documents in restricted categories). This is within the approved boundary. It is allowed only
   under the restricted procedure in `USER-ADMINISTRATION.md`; decision **B13-7** (verified
   employee-channel delivery) is requested before production.

**Re-review 1 (commit `3a2791e`), independent, read-only:**

| #   | Severity | Finding                                                                                                                                                                                                     | Status                                                                                                                                                                                                   |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | **High** | `POST /invitations` for the email of a pending **linked** account reused it after its invitation expired (for example, expired by the link) or was revoked, and returned a new activation link to the Admin | **Fixed** in `c4aeb3d` (`invitation_create` recovery operation; test 4b, both paths; mutation-checked)                                                                                                   |
| F2  | Medium   | Linking does not end sessions or change a password set **before** the link (for example by an Admin who activated or reset the account while it was unlinked)                                               | **Fixed under decision B13-8** (approved 2026-11-08; next section). At first it was left open: ending sessions at link contradicted approved Batch 2.5 behaviour (14 tests), so a decision was requested |
| F3  | Low      | The invitations page offers Reissue for every pending invitation; for a linked account the API refuses an Admin                                                                                             | Cosmetic; the API is authoritative. Documented                                                                                                                                                           |
| F4  | Info     | Refusal audits are written after rollback and hold no secret                                                                                                                                                | Sound                                                                                                                                                                                                    |

**Re-review 2 (commit `c4aeb3d`), independent, read-only:** A1 is closed; **no High or Critical
remains.**

- **F1 is closed, with no race.** The check and the issue run under the same exclusive lock
  as linking, and only link and unlink write `users.person_id`.
- **Every credential path was enumerated:** reset, reactivate, MFA reset, reissue and create are
  guarded. Activation and reset completion only consume tokens, which a link revokes or expires,
  and no endpoint extends an expiry. Sessions come only from the holder's own sign-in. The
  self-service password change and MFA changes act on the caller's own account only.
- **Other checks:** administrators cannot change an account's email, and no impersonation
  feature exists.
- **The F2 and delivery-risk descriptions are accurate.**

| #      | Severity | Finding                                                                                                                                                                                                                                        | Status                                                                                                                  |
| ------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Low-1  | Low      | The `bootstrap-owner` CLI (`bootstrap.service.ts`, `prepareOwnerAccount`) reuses an existing INVITED account without checking whether it is linked to a Person. It needs shell access on the server and works only when no active Owner exists | **Fixed with B13-8:** the command refuses a linked pending account; regression test in `identity-bootstrap.int-spec.ts` |
| Info-1 | Info     | The `403` message reveals that the account is linked; `users.read` holders can already see this                                                                                                                                                | Accepted                                                                                                                |
| Info-2 | Info     | `user_update` is not a recovery operation (it changes only the display name). A future email change must be added to the recovery operations                                                                                                   | Noted for later phases                                                                                                  |

## B13-7 and B13-8: recovery delivery and pre-link credentials (2026-11-08)

**Decisions:**

- **B13-7 (approved):**
  - Recovery links for linked accounts must go directly to a previously verified,
    employee-controlled channel before production recovery is enabled.
  - The manual procedure is interim, for controlled testing only.
- **B13-8 (approved, strengthened):** pre-link credentials and sessions must not open protected
  self-service information. Session revocation alone is not sufficient.

**What is enforced (commits `7ce445a`, `e52cbf6`):**

| B13-8 control                                        | Enforcement                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Revoke all sessions at link                       | `ACCOUNT_LINKED`; open sign-in challenges revoked; version bump                                                                                                                                                                                                      |
| 2. Revoke reset and activation tokens                | Reset links revoked, activation links expired, at link                                                                                                                                                                                                               |
| 3. Pre-link passwords cannot authenticate            | An untrusted password becomes `RESET_REQUIRED` in the same statement as the link. MFA factors enrolled under it are revoked. DB CHECK `users_linked_credential_trusted`                                                                                              |
| 4. Verifiable provenance; fail closed when uncertain | `issuer_trusted` on links and `credential_trusted` on accounts. Trusted means the issuer held organization-wide `workforce.read_protected` at issue **and** at redemption (or bootstrap). Existing data is untrusted; the migration fails closed with an Owner guard |
| 5. Verified identity before replacement credentials  | `identityVerification.method` required for every linked-account recovery (`400`, audited, before any link)                                                                                                                                                           |
| 6. Legitimate linking preserved                      | An HR Officer or Owner links. A trusted password signs in again with SELF access. An untrusted one recovers through B13-6/B13-7                                                                                                                                      |
| 7. Audit without secrets                             | Link, recovery and refusal events carry booleans, counts and the method enum only                                                                                                                                                                                    |

**Tests:**

- `account-link-credentials.int-spec.ts`, 12 tests:
  - Admin activates and keeps the password and a session, then HR links;
  - Admin resets and keeps the password, then HR links;
  - legitimate holder;
  - recovery with and without an identity check;
  - linked pending account;
  - surviving untrusted links (defence in depth);
  - races: link against reset completion, and link against activation;
  - deactivation and reactivation;
  - unlinked account unaffected;
  - MFA factors revoked at link;
  - trust re-checked at redemption.
- `credential-provenance-migration.int-spec.ts`: fail-closed backfill and the abort guard.
- `identity-bootstrap.int-spec.ts`: refuses a linked account.
- Contract tests.
- Browser test: `workforce.e2e` "B13-7/B13-8".

**Mutation checks:** each control disabled in turn makes the suite fail:

- no session revocation;
- no `RESET_REQUIRED`;
- every reset link trusted;
- every invitation trusted;
- no identity check;
- bootstrap ignores links;
- no MFA revocation;
- no re-check at redemption, for resets and for activation.

**Independent re-review of `7ce445a` (read-only):**

| #    | Severity | Finding                                                                                                                                                                          | Status                                                                                                             |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| R8-1 | Medium   | MFA factors enrolled under an untrusted password survived the link. The legitimate holder met an attacker's authenticator after recovery (lock-out, not access)                  | **Fixed** in `e52cbf6`: revoked at link (not an administrator MFA reset; separation of duties unaffected); test 11 |
| R8-2 | Low      | Trust was fixed at issuance; an issuer who lost authority before redemption still produced a trusted password                                                                    | **Fixed** in `e52cbf6`: re-checked at activation and reset completion; test 12                                     |
| R8-3 | Low      | An HR- or Owner-issued link for an **unlinked** account needs no identity check, yet stays trusted after a later link ("trusted" means authorized issuer, not verified identity) | Accepted by design, documented. The issuer is authorized personnel (the B13-7 residual risk below)                 |
| R8-4 | Low      | Invitation create reads the existing account without `FOR UPDATE`                                                                                                                | Acceptable: serialized against linking by the exclusive access-control lock                                        |
| R8-5 | Info     | The reactivation audit key `credentialState` is masked by the redactor (cosmetic, pre-existing)                                                                                  | Noted                                                                                                              |
| R8-6 | Info     | A `403` on invitation create reveals that a pending account is linked (since B13-6); `users.read` already shows it                                                               | Accepted                                                                                                           |

The review found no path that leaves a linked account with a usable untrusted credential or
session. It covered activation, reset completion, self password change, sign-in and hash upgrade,
MFA sign-in, existing sessions, deactivation and reactivation, unlink and relink, and the races,
which are serialized on the user row lock.

**Two questions, answered separately:**

1. **Unauthorized administrator escalation (H1, A1, F1, F2): CLOSED.** No Critical or High
   remains. An ordinary Administrator cannot obtain or keep a usable credential or session for a
   linked account, nor reach that Person's protected details or restricted documents.
2. **Authorized personnel receiving usable manual recovery links: REMAINS — High operational
   risk, accepted only as interim, NOT PRODUCTION-READY (B13-7).**
   - Owners and HR Officers receive working links.
   - The identity check is a recorded method, not independent evidence.
   - So an authorized operator could take over a linked account, including restricted
     self-visible documents. The audit trail is the only deterrent.
   - Production recovery requires delivery to a previously verified, employee-controlled channel,
     which is not built (no email provider is configured).

**Confirmation review of `e52cbf6` (independent, read-only):** no Critical or High. It confirmed
the redemption re-check, and that bootstrap invitations stay trusted.

| #    | Severity | Finding                                                                                                                                                                                            | Status                                                                                                           |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| C8-1 | Medium   | The link-time MFA revocation was not counted by the separation-of-duties rule, so the person who linked could also issue the reset, enrol their own authenticator and impersonate the holder alone | **Fixed** in `4839033`: counted as an MFA reset; the linker's reset is refused (`separation_of_duties`); test 11 |
| C8-2 | Low      | Factors were kept when the untrusted account was already awaiting a reset (`RESET_REQUIRED`)                                                                                                       | **Fixed** in `4839033`: revoked for any untrusted credential; test 13                                            |
| C8-3 | Low      | Reset completion re-read the issuer's grants without the access-control lock                                                                                                                       | **Fixed** in `4839033`: shared lock first, same order as other mutations                                         |
| C8-4 | Info     | Test 12 did not cover the linked-account refusal or the issuer-active check                                                                                                                        | **Fixed** in `4839033`: both covered; mutation-checked                                                           |

**Final confirmation review of `4839033` (independent, read-only):** all four findings above are
fixed, and **no Critical, High or Medium path to unauthorized administrator escalation remains**.

- **Separation of duties** is symmetric and covers both paths that issue a credential: a direct
  reset and a reactivation. So linking, then deactivating and reactivating, is also refused to
  the person who linked.
- **Lock order** is the same everywhere: the access-control lock, then `users`. No inversion.
- **Informational:**
  - A code comment contradicted the new rule. Corrected in `a08afda`, comment only.
  - Separation of duties applies only when an authenticator was actually revoked. A linker can
    reset an account that had none, but that bypasses no MFA, and account control and B13-6
    still apply.
  - After 24 hours the linker may reset, the same window as the existing rule.
  - A race between the new shared lock and a link is not tested.
