# IOK-HRMS — User Administration

Status: established in Phase 1 / Batch 6 (backend). The web pages (`/users`, `/users/[id]`)
arrived in Batch 8: see [`FRONTEND.md`](FRONTEND.md#administration-batch-8). Related documents:

- [`ACCOUNTS.md`](ACCOUNTS.md): invitations, activation, password resets and the Owner bootstrap.
- [`ACCESS-CONTROL.md`](ACCESS-CONTROL.md): roles, grants and delegation rules.
- [`API-CONVENTIONS.md`](API-CONVENTIONS.md): errors, sessions and CSRF.

A **user** is an authentication identity: who can sign in and what they may do. It is not an
employee record. People, engagements and assignments arrive in Phase 2, and one person may
then have one user account.

## Identity fields

| Field                  | Source                                   | Notes                                                                               |
| ---------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `id`                   | `users.id` (UUIDv7)                      | Stable identifier                                                                   |
| `email`                | `users.email` (citext, unique)           | Sign-in identity. **Not editable in Phase 1** (see [Email changes](#email-changes)) |
| `displayName`          | `users.display_name`                     | Editable by administrators                                                          |
| `status`               | `INVITED`, `ACTIVE`, `DEACTIVATED`       | Changed only by invitation acceptance and the lifecycle operations below            |
| `credentialState`      | `NONE`, `PASSWORD_SET`, `RESET_REQUIRED` | Whether the account can sign in with a password                                     |
| `createdAt`            | `users.created_at`                       |                                                                                     |
| `activatedAt`          | the accepted invitation's `accepted_at`  | `null` for accounts created otherwise (e.g. reactivated)                            |
| `lastLoginAt`          | `users.last_login_at`                    | Updated by successful sign-in                                                       |
| `lockedUntil`          | `users.locked_until`                     | Shown only while a temporary sign-in lockout is in force (support needs it)         |
| `version`              | `users.version`                          | Optimistic concurrency for `PATCH`; bumped by every account change                  |
| `roles`                | effective grants                         | Currently effective role grants                                                     |
| `effectivePermissions` | effective grants                         | Permission keys with scopes; always empty unless the account is `ACTIVE`            |
| `grants`               | `user_role_grants`                       | Full history (newest 100), including revoked grants and why they ended              |

The directory never returns password hashes, session tokens or their hashes, invitation or
reset tokens, CSRF values, or the failed-sign-in counter. Response schemas are strict
(`@iok/contracts`, `users.ts`), and a test checks that no credential-like field appears.

## Endpoints (`/api/v1`)

| Method and path                              | Requirement                                                                                                                | Purpose                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `GET /users`                                 | `users.read` organisation-wide                                                                                             | Directory: search, filters, pagination                                      |
| `GET /users/:id`                             | `users.read` covering that user (SELF: one's own account only)                                                             | Account detail. `grants` only with `grants.read` for that user, else `null` |
| `PATCH /users/:id`                           | `users.manage` + control of the account                                                                                    | `{version, displayName, reason?}`                                           |
| `POST /users/:id/deactivate`                 | `users.manage` + `roles.assign` + control                                                                                  | `{reason}`                                                                  |
| `POST /users/:id/reactivate`                 | `users.manage` + control (of the roles held at deactivation); **linked account: + `workforce.read_protected` Org (B13-6)** | `{reason}`; returns a one-time reset link                                   |
| `GET /users/:id/sessions`                    | `users.manage` + control                                                                                                   | The 50 most recent sessions: `ACTIVE`, `REVOKED` or `EXPIRED`               |
| `POST /users/:id/sessions/:sessionId/revoke` | `users.manage` + control                                                                                                   | `{reason}`; ends one active session                                         |
| `POST /users/:id/sessions/revoke-all`        | `users.manage` + control                                                                                                   | `{reason}`; ends all active sessions → `{revokedCount}`                     |
| `POST /password-resets`                      | `users.manage` + control; **linked account: + `workforce.read_protected` Org (B13-6)**                                     | Batch 5 administrator reset (unchanged route)                               |

Users manage **their own** account through the self-service endpoints:

- `GET /auth/sessions`, `DELETE /auth/sessions/:id` and `POST /auth/sessions/revoke-others`;
- `POST /auth/password/change`.

The administrative endpoints refuse one's own account (`403`, audited as
`access.escalation_blocked` with reason `own_account`).

### Directory query (`GET /users`)

| Parameter  | Values                                              | Default       |
| ---------- | --------------------------------------------------- | ------------- |
| `q`        | 1–100 characters; part of the display name or email | none          |
| `status`   | `INVITED`, `ACTIVE`, `DEACTIVATED`                  | all           |
| `roleId`   | role UUID (built-in or custom)                      | none          |
| `sort`     | `displayName`, `email`, `createdAt`, `lastLoginAt`  | `displayName` |
| `order`    | `asc`, `desc`                                       | `asc`         |
| `page`     | 1–10000                                             | 1             |
| `pageSize` | 1–100                                               | 25            |

How the query behaves:

- **Search** is case-insensitive. `%`, `_` and `\` match literally, never as wildcards.
- **Ordering** is stable: the sort field, then `id`. Display names sort case-insensitively, and accounts that have never signed in sort last.
- **The role filter** matches only grants that are currently effective: not revoked, inside their validity period, and of an active role.
- **Bounded queries:** each request runs one ordered `LIMIT/OFFSET` query for the page's IDs and one count. Only that page's rows are loaded.
- Unknown parameters are rejected (`400 VALIDATION_FAILED`).

## Who may administer whom (account control)

Changing an account counts as holding its access. Every operation on another user's account checks this **inside the locked transaction**:

- editing, deactivating or reactivating it;
- viewing or ending its sessions;
- resetting its password.

The actor must be able to grant **every role the account holds**, applying the delegation rules of [`ACCESS-CONTROL.md`](ACCESS-CONTROL.md). The roles that count are:

- **all unrevoked grants**, including future-dated grants and grants of inactive roles, which could become effective again;
- the roles of any **pending invitation**;
- for a **deactivated** account, the roles it held when it was deactivated. Deactivation never lowers the bar for administering an account.

Consequences:

- Only an Owner administers an Owner (multiple Owners are supported).
- Admins cannot administer Payroll Staff, or anyone holding a permission the Admin lacks.
- Nobody administers their own account through these endpoints. Profile and lifecycle operations therefore cannot raise one's own access: they never grant roles, and self-targeting is refused.
- Built-in roles stay immutable, and custom roles stay Owner-controlled (unchanged). Roles are granted and revoked only through `/access/grants`.

## Account lifecycle

```
            invitation accepted                 deactivate
 INVITED ───────────────────────► ACTIVE ─────────────────────► DEACTIVATED
    │                              ▲  │                              │
    │ deactivate                   │  │ reset (RESET_REQUIRED)       │ reactivate
    └──────────────────────────────┼──┼──────────────────────────────┤
                                   │  ▼                              ▼
                                   └── ACTIVE + PASSWORD_SET ◄── ACTIVE + RESET_REQUIRED
                                        (reset link used)          (no roles, reset link)
```

### Deactivation

Deactivation runs in one transaction, in this order:

1. Re-checks the actor's authority, session and account under the access-control lock.
2. Locks the account row and refuses an already deactivated account (`409`).
3. Requires account control. Only an Owner can deactivate an Owner, and never themselves.
4. Protects the last active Owner. The rules above already make that unreachable through the API; the check here and a database trigger are defence in depth.
5. Sets `DEACTIVATED`.
6. Revokes the pending invitation (reason `account_deactivated`) and any pending reset links.
7. Revokes every active session (`ACCOUNT_INACTIVE`). The account's next request gets `401`.
8. **Revokes every unrevoked role grant** with reason `ACCOUNT_DEACTIVATED`. The grant rows and their history stay. Each revocation is audited as `access.grant.revoked` with `viaDeactivation: true`.
9. Audits `identity.user.deactivated` with the reason and what was ended.

Afterwards:

- Sign-in fails, because only `ACTIVE` accounts can sign in.
- Old links fail.
- New invitations for the email are refused (`409`), as are new resets (`409`) and new grants (`409`).

Nothing except reactivation brings the account back.

### Reactivation

Reactivation sets the account `ACTIVE` with `RESET_REQUIRED` and issues a **one-time password-reset link**. This goes through the same mechanism as an administrator reset, so the same delivery rules apply: the link is returned once when delivery is `MANUAL`.

- **The person proves control** of the account by choosing a new password through the link. The old password **never** works again.
- **No role is restored.** Grants revoked by deactivation stay revoked. An authorised administrator grants roles again through `POST /access/grants`, which applies delegation rules and is audited.
- **Reactivating needs the same authority as deactivating.** An Admin cannot reactivate a former Owner or former Payroll Staff.
- An account deactivated while it was still `INVITED` is reactivated the same way: it receives a reset link, not the old invitation.

### No deletion

Accounts are never deleted. Grants, invitations, reset tokens and audit events cannot be deleted at all (database triggers), and there is no separate soft-delete state: **deactivation is the soft delete**. A future "erase personal data" requirement would need its own approved design that preserves the audit trail.

### Email changes

**Changing an email address is disabled in Phase 1.** `PATCH /users/:id` rejects an `email` field with `400`.

The email is the sign-in identity, and an unverified administrative change would let an administrator redirect someone else's account to an address they control. That is an account takeover.

Deferred design, to be approved before implementation:

1. An administrator requests a change. Uniqueness is checked: the new email must not belong to any account, whatever its status.
2. A one-time link is sent to the **new** address. A notice is sent to the **old** address, through the email provider that is not yet available.
3. The change commits when the link is used. It happens under the account row lock, and it revokes sessions, pending resets and the pending invitation.
4. The old and new addresses are audited as identifiers. Emails are not secrets, but they are personal data.

Until then, if an invited person's email was mistyped:

1. Revoke the invitation, or deactivate the `INVITED` account.
2. Invite the correct address.

For an active account, contact the operator. A one-off, audited, reviewed migration is the only path.

## Session administration

- **Listing** shows non-sensitive metadata only: state, timestamps, user agent and a coarsened IP address (e.g. `203.0.113.x`). Tokens and token hashes are never shown.
- **Revocation** needs no password. It takes effect on the user's next request.
- **The revocation reason** is `ADMIN_REVOKED`, so it can be told apart from the user's own sign-outs.
- **Audit:** `identity.user.session_revoked` (subject: the session) and `identity.user.sessions_revoked` (`signedOutCount`).
- Revoking a session that is not active, or that belongs to another user, returns `404`.

## Concurrency and locking

Every mutation runs through `AccessMutations`:

1. Takes the access-control advisory lock.
2. **Re-checks that the actor's session is still active and their account is still `ACTIVE`.** A sign-out, session revocation or deactivation committed after the request was authenticated stops the mutation (`401`, audited `access.denied` with `cause: session_ended`).
3. Re-reads the actor's grants and requires each listed permission organisation-wide.
4. Locks the target account (`SELECT … FOR UPDATE`).

Lock order:

```
access-control lock → users → invitations / password_reset_tokens → sessions → user_role_grants
```

Sign-in and session validation lock or re-check the account row, so they serialise with deactivation. Tested interleavings (`test/users-concurrency.int-spec.ts`):

| Race                                                           | Outcome                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Two administrators editing one account                         | The second waits for the lock, then gets `409` (version)                           |
| Deactivation during sign-in (before or while the row is held)  | Sign-in fails, or its new session is revoked by the deactivation waiting behind it |
| Deactivation between session validation and the activity write | The request is refused (`401`)                                                     |
| Deactivation vs password reset (either order)                  | Reset refused (`409`), or its link revoked by the deactivation                     |
| Reactivation vs password reset                                 | Serialised; the later link supersedes the earlier                                  |
| Deactivation vs invitation acceptance (either order)           | Activation refused, or the grants it just created are revoked                      |
| Two Owners deactivating each other (the only two)              | Exactly one remains; the second request finds its session ended                    |
| Deactivating an Owner while they revoke the other's Owner role | Never zero Owners                                                                  |
| Role revocation / privilege loss during an operation           | Refused (`403`); nothing changes                                                   |
| Session revoked during a request                               | The mutation does not run (`401`)                                                  |
| Duplicate email updates                                        | Not possible: email changes are rejected                                           |

## Audit events

| Action                                                             | When                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `identity.user.updated`                                            | Display name changed (previous and new value, optional reason)          |
| `identity.user.deactivated`                                        | Deactivated (reason, previous status, counts of what was ended)         |
| `access.grant.revoked` (`viaDeactivation: true`)                   | Each grant ended by a deactivation                                      |
| `identity.user.reactivated`                                        | Reactivated (no grants restored), plus `identity.password_reset.issued` |
| `identity.user.session_revoked` / `identity.user.sessions_revoked` | Administrative session revocation                                       |
| `identity.password_reset.issued`                                   | Administrator reset (Batch 5 event, unchanged)                          |
| `access.escalation_blocked`                                        | Operation on an account beyond the actor's authority, or on one's own   |
| `access.last_owner_blocked`                                        | Would leave no active Owner                                             |
| `access.denied`                                                    | Missing permission, or authority or session ended mid-request           |

State changes and their audit events commit together, which a test verifies by failing the audit write. Refusals are audited after the rollback. No event contains a password, token, link or session value.

## Examples

These were captured from a local server against a throwaway database with synthetic accounts. Tokens are redacted.

```
GET /api/v1/users?q=a&sort=displayName&pageSize=2
200 {"users":[{"id":"01a1a31e-…","email":"amina.rahman@example.test","displayName":"Amina Rahman",
      "status":"ACTIVE","credentialState":"PASSWORD_SET","createdAt":"2026-11-03T20:34:24.516Z",
      "lastLoginAt":null,"roles":[{"grantId":"…","roleId":"…","roleKey":"EMPLOYEE",
      "roleName":"Employee","scopeType":"SELF"}]}, …], "page":1,"pageSize":2,"total":4}

GET /api/v1/users/:id
200 {…summary…, "version":2, "updatedAt":"…", "activatedAt":"2026-11-03T20:34:24.591Z",
     "lockedUntil":null, "effectivePermissions":[{"key":"leave.request","scopes":["SELF"]}, …],
     "grants":[{…,"revokedAt":null,"revocationReason":null}], "pendingInvitation":null}

PATCH /api/v1/users/:id {"version":2,"displayName":"Bilal A. Khan","reason":"Preferred name"}
200 {…,"displayName":"Bilal A. Khan","version":3}
  same version again → 409 "The account was changed by someone else. Reload it and try again."
  with "email"       → 400 VALIDATION_FAILED (unrecognized_keys: "email")

POST /api/v1/users/:id/deactivate {"reason":"Left the organisation"}
200 {"user":{"status":"DEACTIVATED","roles":[],…},
     "ended":{"grants":1,"signedOut":0,"invitations":0,"passwordResets":0}}

POST /api/v1/users/:id/reactivate {"reason":"Rejoined"}
200 {"user":{"status":"ACTIVE","credentialState":"RESET_REQUIRED","roles":[],…},
     "reset":{"id":"…","userId":"…","createdAt":"…","expiresAt":"…"},
     "delivery":{"channel":"MANUAL","delivered":false},
     "resetUrl":"http://localhost:3000/reset-password#token=<redacted>"}

GET /api/v1/users/:id/sessions
200 {"sessions":[{"id":"…","state":"ACTIVE","createdAt":"…","lastSeenAt":"…","idleExpiresAt":"…",
     "absoluteExpiresAt":"…","revokedAt":null,"revokedReason":null,"userAgent":"curl/8.5.0",
     "approximateIp":"127.0.0.x"}]}
POST /api/v1/users/:id/sessions/:sessionId/revoke {"reason":"Lost device"}
200 {"id":"…","state":"REVOKED","revokedReason":"ADMIN_REVOKED",…}   (the user's next request: 401)

Admin → POST /api/v1/users/<payroll staff>/deactivate  → 403 "You cannot administer this account."
Owner → POST /api/v1/users/<own id>/deactivate         → 403 "You cannot perform this operation on your own account."
```

## Known limitations

- **No email changes:** see the deferred design above.
- **Offset pagination.** It is bounded, and fine at IOK's scale (hundreds of accounts). Pages can shift if accounts are created between requests; keyset pagination can be added if needed.
- **No self-service profile editing.** One's own display name is changed by another administrator.
- **Reactivation restores no roles.** This is by design: they must be granted again.
- **Repeated deactivation.** If an account is deactivated, reactivated (with no roles) and deactivated again, reactivating it is checked against the roles from the last deactivation that ended any roles. This errs on the side of requiring more authority.
- **No email delivery** (links are handed over manually). MFA is enforced for administrators (Batch 6b, [`MFA.md`](MFA.md)).
- **No frontend yet.**

## Future frontend requirements

- **Users list:** search box, status and role filters, sortable columns and pagination driven by `total`. Inactive accounts should be visually distinct.
- **User detail:** status and credential state badges, roles, effective permissions and grant history (when `grants` is not null), and a pending-invitation indicator.
- **Actions:**
  - Show actions only when the API would allow them. The server still decides; a `403` must be handled gracefully.
  - Require a reason for deactivation, reactivation and session revocation.
  - Send `version` with edits, and on `409` reload and show the change.
- **One-time links:** show a reactivation or reset link once, with copy and hand-over guidance. Never store it, and never show it again after leaving the page.
- **Sessions tab:** state, coarsened IP and user agent, with revoke-one and revoke-all actions.
- **Own account:** link to the self-service session and password pages instead of the administrative actions.
- **Screenshots** follow the mandatory screenshot rule for frontend batches.

## Recovering accounts linked to a Person (decision B13-6, 2026-11-08)

**Rule (enforced by the API).** For an account linked to a Person (`users.person_id` set), every
administrative operation that can make the account usable by its operator also requires
**organization-wide `workforce.read_protected`**, in addition to `users.manage` and account
control:

- a password reset (`POST /password-resets`);
- an MFA reset (`POST /users/:id/mfa/reset`);
- a reactivation (`POST /users/:id/reactivate`; the link survives deactivation);
- an invitation reissue for a pending linked account (`POST /invitations/:id/reissue`);
- a new invitation for the email of a pending linked account (`POST /invitations`), which would
  reuse that account after its invitation expired or was revoked (re-review finding F1, closed
  2026-11-08).

The check runs in the same transaction and **before** any token is created. A refusal leaves no
usable credential and is audited: `access.escalation_blocked`, `reason: linked_account_recovery`,
the operation, and no secret. An ordinary Administrator is refused even for an account they
invited, activated or otherwise control. Deactivating and ending sessions remove access and are
unchanged.

**Links issued before a link.** Linking an account (B13-1):

- **revokes** its pending password-reset links;
- **expires** a pending invitation link, which an authorized person may reissue.

So a **link** handed out before the account belonged to a Person cannot become a way into it.

**Credentials and sessions from before the link (decision B13-8, approved 2026-11-08).**
Linking an account also:

- **ends every session** of the account (`ACCOUNT_LINKED`) and its open sign-in challenges, so
  the holder signs in again;
- **stops an untrusted password from working** (`RESET_REQUIRED`).

A password is **trusted** only if it was set by redeeming a one-time link issued by someone holding
organization-wide `workforce.read_protected` (an Owner or HR Officer), or by the operator bootstrap
command, or by the holder changing such a password. An account an ordinary Administrator invited,
activated, reset or reactivated while it was unlinked is **untrusted**. So is every account whose
password predates this rule: provenance is unknown, so it fails closed.

An authenticator and recovery codes enrolled under an untrusted credential are removed at the
link too. For separation of duties this counts as an MFA reset, so **the person who linked cannot
also issue the password reset**: another Owner or HR Officer does.

After such a link, the person regains access only through an Owner or HR Officer, who verifies
their identity and issues a reset under the procedure below; the person chooses the new password.
The link response and the profile message say which case applied
(`security.credentialResetRequired`). The database refuses a linked account with a usable
untrusted password (`users_linked_credential_trusted`).

**Unchanged safeguards:**

- A reset never changes the account's email or any recovery destination. Administrators cannot
  change an account's email (Batch 6).
- Issuing a reset revokes every session and open sign-in challenge and sets `RESET_REQUIRED`.
- Completing it does not sign anyone in.
- An enrolled authenticator still has to be used at the next sign-in.
- One administrator cannot reset both the password and the MFA of the same account
  (separation of duties).
- Every step is audited without tokens or links: `identity.password_reset.issued`,
  `identity.password_reset.completed`, `identity.mfa.reset`, `identity.user.reactivated`,
  `identity.invitation.created`, `identity.invitation.reissued` and refusals.

### Identity verification (decision B13-7, enforced)

Every recovery of a linked account must say how the account holder's identity was verified,
**before** any link exists:

- the field is `identityVerification: { "method": "IN_PERSON" | "VIDEO_WITH_PHOTO_ID" }`;
- it applies to a password reset, an MFA reset, a reactivation, an invitation reissue or a new
  invitation;
- without it the request is refused with `400` (`identityVerification`), audited as
  `access.escalation_blocked` with `reason: identity_verification_required`, and no link is
  created;
- the method is recorded in the operation's audit event;
- ID numbers are never recorded.

The web dialogs ask for it whenever the account is linked.

### Recovery-token delivery: production readiness

**NOT PRODUCTION-READY for accounts linked to a Person** (decision B13-7, approved 2026-11-08:
production recovery requires direct delivery to a previously verified, employee-controlled
channel; the procedure below is approved **only as an interim process for controlled testing** and
is not evidence that production recovery is secure). The only delivery channel is
**manual**: the API returns the one-time link to the administrator who issued it, because no
email provider exists (decision Q1). Holding that link is **not** proof of the employee's
identity, and nothing technical stops its issuer from using it.

**Until that channel is built and verified**, linked accounts may be recovered only under this
restricted procedure, and only for controlled testing:

1. **Who.** Only an Owner or an HR Officer (organization-wide `workforce.read_protected`)
   recovers a linked account; the API enforces this.
2. **Verify identity first.** In person, or on a video call with photo ID, against the Person's
   record.
3. **Record it.** Choose the method in the dialog (`identityVerification`, required by the API),
   and write the date and verifier in the reason. Never write ID numbers or other protected values.
4. **Issue the link only after verification**, and hand it **directly** to the employee: in
   person, or to their verified IOK work email if one is on record. Never use a channel the issuer
   controls.
5. **The issuer must not open, test or keep the link.** The employee sets their own password, and
   enrols an authenticator if their roles require one.
6. **Rotate if the link may have been exposed.** If the link was seen or could have been used by
   anyone else, issue a new one (which revokes the old) and record why.
7. **Review it.** A second Owner or HR Officer reviews every linked-account recovery in the weekly
   audit review (`SECURITY-OPERATIONS.md`).

**Residual risk (documented, not removed by B13-6, B13-7 or B13-8):**

- **Impersonation by the authorized operator.** An Owner or HR Officer who receives a manual link
  could misuse it to sign in as the employee. Through `/me` they could then read data they already
  may read (protected details). They could also read the employee's self-visible documents in
  **restricted** categories, which an HR Officer without `documents.read_restricted` could not
  otherwise read. In later phases they could act as the employee.
- **Mitigations:** detection (the reset and the following `/me` reads are audited under the
  account), the procedure above, and least privilege. Removing the risk needs direct delivery to an
  employee-controlled, previously verified channel (B13-7).
