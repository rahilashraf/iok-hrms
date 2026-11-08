# IOK-HRMS — Accounts: Invitations, Activation, Bootstrap and Password Reset

Status: established in Phase 1 / Batch 5 (backend). The web pages that open these links
(`/activate`, `/reset-password`) arrived in Batch 7, and the pages that issue them
(Invitations, user details) in Batch 8; see [`FRONTEND.md`](FRONTEND.md). Related: [`ACCESS-CONTROL.md`](ACCESS-CONTROL.md) for roles
and delegation, [`API-CONVENTIONS.md`](API-CONVENTIONS.md) for sessions and errors.

Nobody has a default or committed password. Every account gets its first password through a
one-time link, which is either an invitation from an administrator or, for the very first
Owner, an invitation created by the operator bootstrap command.

## Concepts

| Thing                | Meaning                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVITED` account    | A `users` row with no credential and no grants. Cannot sign in.                                                                                   |
| Invitation           | One per pending activation: who, the **intended** roles and scopes, who invited, expiry, status (`PENDING`, `ACCEPTED`, `REVOKED`, `SUPERSEDED`). |
| Password reset token | Issued by an administrator for an active account. Status `PENDING`, `USED` or `REVOKED`.                                                          |
| One-time token       | 256 random bits, base64url (43 characters). Only its SHA-256 hash is stored.                                                                      |
| Delivery             | How a link reaches the person. Separate from creation: the API reports exactly what happened.                                                     |

Invitation, invitation-role and reset rows are never deleted (database triggers): they are the
history of how each account got access.

## Invitation lifecycle

```
POST /invitations ──► PENDING ──(link used, re-authorised)──► ACCEPTED   account ACTIVE, grants created
                        │  │
                        │  ├─(revoke)───────────────► REVOKED
                        │  ├─(reissue / replaced)──────► SUPERSEDED   (a new PENDING invitation replaces it)
                        │  └─(acceptance refused)──────► REVOKED      reason recorded, e.g. inviter_authority_lost
                        └─ past expires_at: link refused; listed with expired=true until replaced
```

### Creating (`POST /api/v1/invitations`, needs `users.manage` and `roles.assign`)

```json
{
  "email": "new.person@example.org",
  "displayName": "New Person",
  "roles": [{ "roleId": "<uuid>", "scopeType": "ORGANIZATION" }],
  "reason": "Optional, audited"
}
```

- Each role must exist, be active, be grantable at the scope, and pass the same **delegation
  rules as a direct grant**: only an Owner may invite with the Owner role; otherwise the actor
  must hold every permission of the role organisation-wide (SELF-only permissions excepted).
  An Admin can therefore invite Employees and Admins, but not Owners or Payroll Staff.
- **Existing email:** an `ACTIVE` or `DEACTIVATED` account is refused with `409`. It is never
  changed: no role, credential or name is altered. This includes the actor's own account, so an
  invitation cannot be used for a self-grant.
- **Duplicate:** a still-pending invitation for the email is refused with `409`; reissue it
  instead. If the pending invitation has expired, the new one supersedes it.
- **Linked pending account (B13-6, B13-7):** if the email's pending account is linked to a
  Person, a new invitation also needs organization-wide `workforce.read_protected` (it reuses the
  account) and a recorded identity check (`identityVerification`).
- **Provenance (B13-8):** each invitation and reset link records whether its issuer held
  organization-wide `workforce.read_protected` (`issuer_trusted`); the account records it when the
  link is redeemed (`credential_trusted`). Linking an account whose password is not trusted stops
  that password (`USER-ADMINISTRATION.md`).
- **Concurrency:** all invitation mutations take the access-control advisory lock and re-read
  the actor's authority inside the transaction. Two administrators inviting the same email at
  once are serialised: one succeeds, the other gets `409`. A partial unique index also allows
  only one pending invitation per account.
- **Response (`201`):** `{ invitation, delivery, activationUrl? }`. `activationUrl` is present
  only when `delivery.channel` is `MANUAL`, and only in this response.

### Listing, revoking, reissuing

| Method and path                   | Requirement                                                                                   | Notes                                                                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /invitations?status=PENDING` | `users.manage`                                                                                | Summaries only: never a token, hash or link. Latest 200.                                                                                             |
| `POST /invitations/:id/revoke`    | `users.manage`                                                                                | `{reason}`. Only pending invitations (`404` otherwise). Delegation applies.                                                                          |
| `POST /invitations/:id/reissue`   | `users.manage` + `roles.assign`; **linked account: + `workforce.read_protected` Org (B13-6)** | Optional body `{identityVerification}`, required for a linked account (B13-7). New token and expiry; the old link stops working. Delegation applies. |

Revoking and reissuing apply the delegation rules to the invitation's roles: an Admin cannot
cancel or re-send an Owner's invitation for an Owner.

### Activation (public)

The link is `APP_PUBLIC_URL/activate#token=<token>`. The token travels in the URL **fragment**,
which browsers never send to servers, so it stays out of access logs, proxies and `Referer`
headers. The web page posts it in a JSON body:

| Method and path             | Body                | Success                                             |
| --------------------------- | ------------------- | --------------------------------------------------- |
| `POST /activation/verify`   | `{token}`           | `200 {email (masked), displayName, expiresAt}`      |
| `POST /activation/complete` | `{token, password}` | `200 {activated: true, email (masked)}`. No cookie. |

Completing an activation:

1. Checks the token and the password policy (same Argon2id policy as password changes),
   then hashes the password before taking any lock.
2. In one transaction, under the access-control lock, it locks the account and the
   invitation, then **re-authorises everything at this moment**, not when the invitation was
   made:
   - the invitation is still pending and unexpired, and the account is still `INVITED`;
   - every intended role is still active and grantable at its scope;
   - the inviter is still `ACTIVE`, still holds `users.manage` and `roles.assign`
     organisation-wide, and could still grant each role (delegation rules, fresh grants);
   - for a bootstrap invitation, no active Owner exists yet.
3. On success it creates the credential, sets the account `ACTIVE` / `PASSWORD_SET`, creates
   the grants (`granted_by` = the inviter), marks the invitation `ACCEPTED` and audits all of
   it atomically. The link can never be used again.
4. If re-authorisation fails, the invitation is revoked with the reason (committed), the
   attempt is audited as `identity.invitation.rejected`, and the user gets the generic
   invalid-link answer. Nothing is activated or granted. An administrator must invite again.

Activation **does not sign the user in**: they sign in normally afterwards. This keeps a single
sign-in path, where MFA is enforced: Owners, Admins and Payroll Staff receive an enrollment-only
challenge at their first sign-in and must register an authenticator before any session exists
(Batch 6b, [`MFA.md`](MFA.md)).

## Administrator-initiated password reset

Decision Q10: no self-service "forgot password" until an email provider is configured. An
administrator issues a reset; the user sets a new password through a one-time link.

| Method and path                 | Requirement    | Body / result                                                         |
| ------------------------------- | -------------- | --------------------------------------------------------------------- |
| `POST /password-resets`         | `users.manage` | `{userId, reason}` → `201 {reset, delivery, resetUrl?}`               |
| `POST /password-reset/verify`   | public         | `{token}` → `200 {email (masked), expiresAt}`                         |
| `POST /password-reset/complete` | public         | `{token, password}` → `200 {reset: true, email (masked)}`. No cookie. |

Issuing a reset, atomically:

- refuses one's own account (use password change), and accounts that are not `ACTIVE` with a
  password (`409`: pending accounts need their invitation reissued);
- requires the actor to **control the target**: the actor must be able to grant every role the
  target holds, including future-dated grants and pending invitation roles (delegation
  rules; see [`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md)). An Admin cannot reset an
  Owner's or Payroll Staff's password, because that would hand over a more privileged account;
- sets the credential state to `RESET_REQUIRED`, so **the old password stops working
  immediately**;
- revokes all the user's sessions (`PASSWORD_RESET`), any earlier pending reset link and open MFA
  sign-in challenges; **MFA is not removed** (the new password plus the authenticator are needed);
- is refused if the same administrator reset this account's MFA in the last 24 hours
  (separation of duties, [`MFA.md`](MFA.md));
- never reads, returns or reveals the existing password or its hash.

Completing a reset checks the policy, refuses the previous password, then (with the account
row locked) replaces the credential, sets `PASSWORD_SET`, revokes any sessions and marks the
token `USED`. It does not sign the user in.

Lifetime: `PASSWORD_RESET_TTL_MINUTES` (default 60).

## Public endpoint protections

| Threat          | Protection                                                                                                                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guessing tokens | 256-bit tokens; per-IP limit across all four public endpoints (`ACCOUNT_TOKEN_RATE_LIMIT_PER_IP` per `LOGIN_RATE_LIMIT_WINDOW_MS`), applied before any lookup.                                  |
| Enumeration     | Unknown, expired, revoked, superseded and used tokens all get the same `400 INVALID_TOKEN` (a wrongly shaped token fails validation before any lookup). Public endpoints never accept an email. |
| Replay          | Single use, consumed in the same locked transaction that activates or resets.                                                                                                                   |
| CSRF            | No session is involved; cross-site browser requests are rejected by the Origin / Fetch-Metadata check, and bodies must be JSON.                                                                 |
| Leakage         | Tokens and links are never logged, audited or stored. Emails are masked in public responses. Responses are `Cache-Control: no-store`.                                                           |

## Delivery

`INVITATION_DELIVERY` selects how links are delivered. Creating a link and delivering it are
separate facts, and the API never claims a delivery that did not happen.

| Channel       | Behaviour                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual`      | Default (decision Q1). Nothing is sent: `delivery = {channel: MANUAL, delivered: false}` and the link is returned **once** in the create/reissue/reset response to the authorised administrator, who hands it over. |
| `dev-mailbox` | Local development only (refused when `NODE_ENV=production`). Writes each message as a JSON file (mode `0600`, directory `0700`) to `DEV_MAILBOX_DIR`; the response contains no link.                                |
| Email         | **Not implemented.** The intended provider is Google Workspace for `iokfoundation.org`, as another implementation of `AccountLinkDelivery`. No OAuth or email sending exists yet.                                   |

Manual hand-over guidance: give the link only to the intended person through a trusted
channel, never paste it into shared chats or tickets, and revoke or reissue it if it may
have been exposed. Anyone holding a pending link can choose that account's password.

## Owner bootstrap (operator command)

There is no HTTP endpoint and no default account. On a new installation an operator runs:

```bash
pnpm --filter @iok/api cli bootstrap-owner --email owner@example.org --name "First Owner" --operator "Your Name"
```

(In a deployed container: `node dist/cli/iok-cli.js bootstrap-owner …` from `apps/api`.)

**Linked accounts (B13-6/B13-8, re-review Low-1, fixed).** The command refuses an email whose
pending account is linked to a Person (exit `5`, account exists): recovering such an account needs
an Owner or HR Officer and an identity check. Its own link counts as trusted (B13-8): the Owner it
creates holds organization-wide `workforce.read_protected` anyway.

- Creates an `INVITED` account and a `BOOTSTRAP_OWNER` invitation for the Owner role at
  `ORGANIZATION` scope, audited as `identity.bootstrap.owner_invited` (actor `CLI`, labelled
  with `--operator`). **No password is set or accepted by the command.**
- Prints the one-time activation link **only to an interactive terminal**. When stdout is not a
  terminal (e.g. piped or captured by a log collector), pass `--output <file>`: the link is
  written to a **new** file created with mode `0600` (an existing file is refused). Logs go to
  stderr and never contain the link.
- The Owner opens the link, chooses a password (activation as above), then signs in. The first
  sign-in returns an MFA **ENROLL** challenge: the Owner adds the account to Google Authenticator (the official IOK HRMS MFA app) and
  receives recovery codes before the first session is issued ([`MFA.md`](MFA.md)). The
  bootstrap invitation is accepted only while **no active Owner exists**.
- **Idempotent and safe to re-run:** run concurrently or repeatedly, the advisory lock
  serialises the runs.

| Situation                                | Result                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- |
| No Owner, nothing pending                | Exit `0`, link issued                                                |
| A bootstrap invitation is pending        | Exit `4`, nothing changed; `--reissue` replaces it (old link dies)   |
| An active Owner exists                   | Exit `3` "already initialised", audited `identity.bootstrap.refused` |
| The email belongs to an existing account | Exit `5`, nothing changed (accounts are never converted)             |
| Bad arguments or configuration           | Exit `2` (configuration errors name variables, never values)         |

Once an Owner is active the command can never be used again, so it cannot take over or add to
an initialised system. Owner **recovery** (every Owner locked out) is a separate, deferred
procedure and is deliberately not this command.

### On Railway (production considerations)

- Set `APP_PUBLIC_URL` (https, the web app origin) before running, so the link points at the
  real site.
- Run the command **inside the deployed API service** so it uses the private database
  connection and the service's own variables. For example, `railway ssh` into the API service
  gives an interactive terminal; then run `node dist/cli/iok-cli.js bootstrap-owner …` from
  `apps/api`. _Assumption: the Railway CLI's `ssh` command and its terminal behaviour have not
  been verified against this project's deployment; deployment is a later batch._
- Fallback without an interactive terminal: use `--output /tmp/owner-link.txt`, read the file
  once, then delete it.
- Do not run it through a CI job or any channel whose output is retained.

## Payroll Staff setup

An Owner invites Payroll Staff through `POST /invitations` with the `PAYROLL_STAFF` role at
`ORGANIZATION` scope (until the web UI exists, use the API directly; see
[`LOCAL-SETUP.md`](LOCAL-SETUP.md)). The role has no approval capability:
`workforce.read`, `compensation.read`, `compensation.propose`, `payroll.prepare`. Admins
cannot invite Payroll Staff, because they do not hold those permissions.

**There is no separate Payroll Staff bootstrap command** (refinement of decision Q5; see
[`DECISIONS.md`](DECISIONS.md)). Any situation where an Owner exists is covered by the
invitation flow, with an accountable, authorised actor and the delegation rules. The only
situation with no one to invite is "no Owner", which the Owner bootstrap covers. A second
command that grants a privileged role without an authenticated actor would be an unrestricted
escalation path.

## Configuration

| Variable                          | Default                 | Notes                                                                     |
| --------------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `APP_PUBLIC_URL`                  | `http://localhost:3000` | Web app origin for links. Required and https-only in production.          |
| `INVITATION_TTL_HOURS`            | `72`                    | 1–720                                                                     |
| `PASSWORD_RESET_TTL_MINUTES`      | `60`                    | 10–1440                                                                   |
| `INVITATION_DELIVERY`             | `manual`                | `manual` or `dev-mailbox` (refused in production)                         |
| `DEV_MAILBOX_DIR`                 | `.dev-mailbox`          | Relative to the API's working directory; git-ignored                      |
| `ACCOUNT_TOKEN_RATE_LIMIT_PER_IP` | `30`                    | Public link endpoints, per IP per `LOGIN_RATE_LIMIT_WINDOW_MS`, in memory |

## Audit events

| Action                              | When                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `identity.invitation.created`       | Invitation issued (roles, expiry, optional reason)                                             |
| `identity.invitation.reissued`      | Replaced with a new link                                                                       |
| `identity.invitation.revoked`       | Cancelled by an administrator (reason)                                                         |
| `identity.invitation.rejected`      | Acceptance refused on re-authorisation (`DENIED`, reason)                                      |
| `identity.account.activated`        | Invitation accepted (actor: the new user)                                                      |
| `access.grant.created`              | Each grant created at acceptance (actor: the inviter, or `CLI` for bootstrap; `viaInvitation`) |
| `identity.password_reset.issued`    | Reset issued (reason, sessions signed out)                                                     |
| `identity.password_reset.completed` | New password set (actor: the user)                                                             |
| `identity.bootstrap.owner_invited`  | Bootstrap invitation created (actor `CLI` with operator label)                                 |
| `identity.bootstrap.refused`        | Bootstrap refused (`DENIED`, e.g. `already_initialized`)                                       |
| `access.escalation_blocked`         | Invitation, revocation, reissue or reset beyond the actor's authority                          |

None contains a token, link, password or hash.

## Known limitations

- Email delivery is not implemented; links are handed over manually (or via the local dev
  mailbox).
- The public-endpoint rate limit is in memory and per instance, like the sign-in limits.
- No MFA (Batch 6b). User administration (Batch 6) revokes a deactivated account's pending
  invitation and reset links explicitly; see [`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md).
- Emergency Owner recovery is deferred and will be designed separately.
