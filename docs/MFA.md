# IOK-HRMS — Multi-Factor Authentication (TOTP)

Status: established in Phase 1 / Batch 6b (backend); web screens in Batch 7. Related documents:

- [`API-CONVENTIONS.md`](API-CONVENTIONS.md): sessions and errors.
- [`ACCOUNTS.md`](ACCOUNTS.md): activation, resets and bootstrap.
- [`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md): administration.

## Policy

**MFA is mandatory for Owner, Admin and Payroll Staff (decision Q2) and optional for everyone else.**

It is decided on the server from the account's **currently effective** role grants (`mfaRequiredByGrants`). It is re-evaluated on every request and at every sign-in.

| The account has…                                                                | MFA         |
| ------------------------------------------------------------------------------- | ----------- |
| any grant of Owner, Admin or Payroll Staff                                      | required    |
| any grant conferring a permission beyond the holder's own data (non-SELF scope) | required    |
| only SELF-scoped access (the Employee role), or no roles                        | optional    |
| an enrolled authenticator (even voluntarily)                                    | always used |

How the policy behaves:

- **One requiring grant is enough.** An extra Employee grant never lowers the requirement.
- **Custom roles cannot weaken it.** Any custom role reaching beyond the holder's own data requires MFA, whatever it is called.
- **Extension point:** future privileged custom roles are covered automatically. A per-role "requires MFA" flag can be added later if a SELF-only role ever needs it.
- **Employees are never forced to enrol** merely because they work at IOK.
- **An enrolled account always uses MFA,** until it is turned off (allowed only when its roles don't require it).

## Official authenticator app: Google Authenticator

**Google Authenticator is the official and only recommended MFA app for IOK HRMS.** The web
app's enrollment, verification and recovery screens name only Google Authenticator. Users
install it from the App Store or Google Play before setting up two-step verification.

Adding an IOK HRMS account in Google Authenticator:

1. **Scan the QR code:** in Google Authenticator, tap **+**, choose **Scan a QR code**, and point
   the camera at the code on the enrollment page. The account appears as **IOK HRMS** with the
   user's email address (the issuer is `MFA_ISSUER`, default `IOK HRMS`).
2. **Or enter the setup key:** tap **+**, choose **Enter a setup key**, enter `IOK HRMS` as the
   account name, type or paste the key shown under the QR code, keep **Time based** selected,
   and tap **Add**.
3. Enter the 6-digit code Google Authenticator shows to confirm, then store the recovery codes.

**Not detected or enforced.** Standard TOTP (RFC 6238) codes carry no information about the app
that generated them, so IOK HRMS does not, and cannot, detect or require a particular app. The
recommendation is guidance and support policy; the server simply verifies standard TOTP codes.

## TOTP

- **Standard:** RFC 6238 via `otpauth` 9.5.2 (MIT; uses Node's HMAC and `crypto.timingSafeEqual`).
- **Parameters:** SHA-1, 6 digits, 30-second steps. These are the parameters Google Authenticator, the official IOK HRMS app, supports (it silently ignores anything else). Security rests on the following, not on the hash function:
  - the 160-bit CSPRNG secret;
  - single use of each time step;
  - attempt limits.
- **Clock skew:** ±1 step (±30 s).
- **Replay protection:** a credential stores the highest accepted step (`last_used_step`). A code at or below it is rejected. The check runs under the credential's row lock, so the same code can never succeed twice, even concurrently.
- **Verified against** the RFC 6238 SHA-1 test vectors (`totp.spec.ts`).
- **Not implemented:** SMS, email OTP, passkeys and WebAuthn.

## Secret storage and keys

- **Encryption:** TOTP secrets are encrypted at rest with **AES-256-GCM** (`SecretBox`).
  - Each secret has a random 96-bit IV and a 128-bit tag.
  - Associated data binds each ciphertext to its account and credential row, so a ciphertext copied to another row fails to decrypt (tested).
- **When secrets are erased:** a revoked credential's ciphertext is set to null.
- **Keys** come only from the environment, never from code or the database:

  | Variable                       | Meaning                                                                                                                                                                              |
  | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `MFA_ENCRYPTION_KEY`           | **Required in every environment.** Base64 of 32 random bytes. The API refuses to start without a valid key (variable name only in the error), so MFA can never be silently disabled. |
  | `MFA_ENCRYPTION_PREVIOUS_KEYS` | Optional, comma-separated retired keys used only to decrypt during rotation.                                                                                                         |

  Generate a key with:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ```

  On Railway, store it as a service variable. It must never be in the repository, logs or the database.

- **Rotation:**
  1. Set the new key as `MFA_ENCRYPTION_KEY` and move the old one to `MFA_ENCRYPTION_PREVIOUS_KEYS`.
  2. Each secret is re-encrypted with the new key the next time it is used. `totp_credentials.key_id` shows which key encrypted each row; it is a 16-hex fingerprint, not secret.
  3. Remove the old key once no active row references its `key_id`.
  4. Rows nobody uses never re-encrypt. Their owners must re-enrol, or an operator re-encryption script (deferred) must run first.
- **Losing the key** makes every TOTP secret unreadable. Affected users can still sign in with recovery codes; otherwise they need an administrative MFA reset. Back the key up with the same care as the database credentials, but **separately** from database backups. A database backup alone must not be enough to read secrets.
- **Other secrets are hashed:** recovery codes and challenge tokens are stored only as SHA-256 hashes.

## Sign-in flow

```
POST /auth/login {email, password}
  ├─ MFA not required ─────────────► 200 session (cookie) + {…, mfa: {required:false,…}}
  └─ required (password verified) ─► 202 {mfaChallenge: {token, purpose, expiresAt, attemptsAllowed}}   (no cookie)
        purpose VERIFY (enrolled):
          POST /auth/mfa/challenge/verify  {challengeToken, code}          → 200 session (MFA verified)
          POST /auth/mfa/challenge/recover {challengeToken, recoveryCode}  → 200 session (MFA verified)
        purpose ENROLL (required, not enrolled; enrollment only):
          POST /auth/mfa/challenge/enrollment         {challengeToken}       → secret + otpauth URI
          POST /auth/mfa/challenge/enrollment/confirm {challengeToken, code} → 200 session + 10 recovery codes
```

### Challenge properties

**The token:**

- **A bearer token:** 256 bits, returned once, stored as a SHA-256 hash. It travels in JSON bodies, never in cookies or URLs.
- **Single use:** it is consumed by a conditional update in the same transaction that issues the session, so it cannot be replayed or completed twice concurrently.
- **Short-lived:** VERIFY challenges expire after 5 minutes and ENROLL after 10 minutes (`MFA_CHALLENGE_TTL_SECONDS`, `MFA_ENROLLMENT_TTL_MINUTES`).
- **Superseded by a newer sign-in:** a new password sign-in revokes the account's earlier open challenges.
- **Tied to the account state at password time:** it carries the account version from that moment. A password reset, MFA reset, deactivation or any other account change voids it, and it is also revoked explicitly.

**Attempts:**

- **Per challenge:** 5 (`MFA_CHALLENGE_MAX_ATTEMPTS`), claimed atomically _before_ the code is checked. A burst of concurrent guesses cannot exceed the limit (tested). Exhausting it revokes the challenge.
- **Per account:** every MFA attempt also counts toward the **progressive sign-in lockout** shared with password attempts. A correct password does **not** reset the counter before the second factor succeeds, so password and MFA guessing share one budget, and each failure lengthens the next lockout.
- **Never permanent:** MFA attempts are bounded by their challenge and are not themselves refused by the lock. A lock set by the user's own password step therefore cannot block that sign-in's second factor.
- **Per IP:** the sign-in limit (`LOGIN_RATE_LIMIT_PER_IP`) also applies to the challenge endpoints.

**Errors:**

- `401 MFA_CODE_INVALID` reports the attempts remaining.
- `401 MFA_CHALLENGE_INVALID` means "sign in again".
- The login endpoint keeps its single sign-in failure message for unknown accounts and wrong passwords. A challenge is returned only after a correct password.

**What a challenge cannot do:**

- **It is not a session.** It cannot reach any endpoint except the four `challenge/*` routes, which carry the `@MfaChallengeRoute()` marker. They are listed separately and enforced in `test/route-protection.int-spec.ts`.
- **An `ENROLL` challenge** permits only starting and confirming enrollment.
- **No session cookie** is set until the second factor succeeds.

### First Owner (bootstrap) and other new privileged accounts

1. The operator runs `iok-cli bootstrap-owner` (Batch 5) and hands over the activation link.
2. The Owner activates (sets a password). No session is created.
3. The Owner signs in. The password is correct, but the Owner role requires MFA and none is enrolled, so the response is `202` with an **ENROLL** challenge.
4. The web app calls `challenge/enrollment`. It shows the secret as a QR code of `otpauthUri`, plus the base32 secret for manual entry, and asks for the 6-digit code.
5. `challenge/enrollment/confirm` verifies the code. In one transaction it:
   - activates the authenticator;
   - generates 10 recovery codes;
   - consumes the challenge;
   - issues the session (MFA verified).

   The recovery codes are shown once.

Invited Admins and Payroll Staff follow steps 2–5 after accepting their invitation.

## Session assurance and role changes

Sessions record `mfa_verified_at`. On **every** authenticated request, the guard computes the requirement from the same grants it uses for authorisation:

- **Required but unverified:** if MFA is required and the session is password-only, the request gets **`403 MFA_REQUIRED`**. Only three routes stay reachable, marked `@AllowWithoutMfa()`:
  - `GET /auth/me`, whose `mfa` field shows the state;
  - `GET /auth/mfa`;
  - `POST /auth/logout`.
- **Re-checked inside transactions:** access-control mutations repeat the check inside their locked transaction.
- **How a session gets verified:** the client must sign in again, and that sign-in demands the second factor. There is no in-session step-up endpoint. The restricted challenge, never the ordinary session, carries a sign-in's second factor.

| Scenario                                                                                                   | Effect                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An Employee (password-only session) is made Admin / Payroll Staff / Owner, or gets an org-wide custom role | Next request → `403 MFA_REQUIRED` (audited `auth.mfa.step_up_required`, throttled); new sign-in → ENROLL challenge. No window where the new role is usable without MFA. |
| A user loses their last privileged role                                                                    | Still enrolled → still verified at sign-in; they may turn MFA off (`POST /auth/mfa/disable`).                                                                           |
| A privileged user is deactivated                                                                           | Sessions and open challenges revoked; the authenticator is kept (it is the person's factor).                                                                            |
| A deactivated account is reactivated                                                                       | No roles; reset link; if still enrolled, sign-in needs the existing authenticator.                                                                                      |
| An administrator resets a privileged account's password                                                    | MFA is **not** removed; open challenges die; the new password plus the authenticator are needed.                                                                        |
| An administrator resets someone's MFA                                                                      | Authenticator, recovery codes, challenges and sessions revoked; re-enrol at next sign-in if required.                                                                   |

## Recovery codes

- **Format:** 10 codes of 16 Crockford base32 characters (80 bits each), shown as `XXXX-XXXX-XXXX-XXXX`. Case, spaces, hyphens and the confusable letters O, I and L are tolerated when entered.
- **Storage:** only SHA-256 hashes are stored. Plaintext codes are shown **once**, when generated at enrollment or regeneration, and are never returned by any other endpoint.
- **Single use:** a code is consumed in the same transaction that issues the session. A concurrent double redemption, or two codes on one challenge, yields exactly one session; the losing code stays unused (tested).
- **Regeneration:** `POST /auth/mfa/recovery-codes {code}` requires a current TOTP code. It invalidates the previous set.
- **Remaining count:** shown in `GET /auth/mfa` and in the user detail.
- **Advice for users:**
  - Print them or store them in a password manager, separately from the phone that runs Google Authenticator.
  - Never email or photograph them.
  - Regenerate them after using several.

## Self-service management (full session)

| Endpoint                            | Requirement (beyond a session that satisfies MFA)               | Effect                                                                                           |
| ----------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /auth/mfa`                     | none (also allowed before MFA is satisfied)                     | `{required, enrolled, verified, enrolledAt, recoveryCodesRemaining, pendingEnrollmentExpiresAt}` |
| `POST /auth/mfa/enrollment`         | `{currentPassword, code?}`; `code` required when replacing      | Starts (or restarts) enrollment; one pending at most; expires                                    |
| `POST /auth/mfa/enrollment/confirm` | `{code}` from the new authenticator                             | Activates (replacing any previous), new recovery codes, marks this session verified              |
| `POST /auth/mfa/recovery-codes`     | `{code}`                                                        | New codes; old set revoked                                                                       |
| `POST /auth/mfa/disable`            | `{currentPassword, code}`; refused (`409`) if roles require MFA | Revokes authenticator and codes                                                                  |

These operations are limited to 5 per user per 15 minutes. Re-authentication (password and/or code) prevents a hijacked session from binding the attacker's authenticator.

## Administrative MFA recovery

`POST /users/:id/mfa/reset {reason}` (`users.manage`) is for someone who lost both their authenticator and their recovery codes. For an account linked to a Person it also needs organization-wide `workforce.read_protected` (decision B13-6, 2026-11-08; `USER-ADMINISTRATION.md`).

**Who may do it:**

- **Account control** applies (see [`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md)): only an Owner can reset an Owner's or Admin's MFA, and Admins cannot reset Owners or Payroll Staff.
- **Never one's own:** there is no self-service bypass.
- **The actor must have completed MFA,** which the guard ensures.
- **Separation of duties:** the same administrator may not reset both a person's **password** and their **MFA** within 24 hours, in either order. Doing both would hand over the account completely, so a second authorised administrator must do the other. Refusals are audited as `access.escalation_blocked` with reason `separation_of_duties`.

**What the reset does,** in one transaction:

1. revokes the authenticator (erasing the secret), the recovery codes and open challenges;
2. ends every session;
3. bumps the account version and audits `identity.mfa.reset`.

The **password is unchanged**, so the reset alone gives nobody access. At the next sign-in the person must enrol a new authenticator if their roles require MFA.

**Procedure:** verify the person's identity out of band (in person or by a known phone number) and record how in the `reason`.

**Deferred: emergency recovery.** If a **sole Owner** loses their authenticator _and_ recovery codes, no other Owner can perform the reset. Emergency Owner recovery (an audited operator procedure) remains deferred, as decided in Batch 5. No public or self-service bypass exists. Operators should keep **at least two Owners**, or keep the Owner's recovery codes in a safe.

## Audit events

| Action                                  | When                                                            |
| --------------------------------------- | --------------------------------------------------------------- |
| `auth.mfa.challenge_issued`             | Password verified, challenge issued (purpose, expiry)           |
| `auth.mfa.enrollment_started`           | A pending authenticator was created (via sign-in or session)    |
| `auth.mfa.enrollment_confirmed`         | Authenticator activated (whether it replaced one)               |
| `auth.mfa.recovery_codes_generated`     | New set (count, previous revoked)                               |
| `auth.mfa.verified`                     | Challenge completed (method: totp / recovery_code / enrollment) |
| `auth.mfa.verification_failed`          | Wrong code, challenge changed, exhausted (FAILURE)              |
| `auth.mfa.recovery_code_used`           | A recovery code was redeemed (remaining count)                  |
| `auth.mfa.disabled`                     | Turned off by the user                                          |
| `auth.mfa.step_up_required`             | A session lacking required MFA was refused (throttled)          |
| `identity.mfa.reset`                    | Administrative reset (reason)                                   |
| `access.escalation_blocked`             | Unauthorised reset, or separation-of-duties refusal             |
| `access.denied` (`cause: mfa_required`) | An access mutation refused for missing MFA assurance            |

No event contains a secret, code, recovery code, challenge token or provisioning URI. Log and audit redaction also removes `otpauth://` URIs and secret-named fields by value. State changes and their audit events commit together; a test verifies this by failing an audit write.

## Examples

Captured from a local server with synthetic accounts; secrets and tokens are redacted.

```
POST /api/v1/auth/login {"email":"owner@example.test","password":"…"}
202 (no Set-Cookie) {"mfaChallenge":{"token":"<redacted-token>","purpose":"ENROLL","expiresAt":"2026-11-03T21:33:38.851Z","attemptsAllowed":5}}

POST /api/v1/auth/mfa/challenge/enrollment {"challengeToken":"<redacted-token>"}
200 Cache-Control: no-store
{"secret":"<redacted>","otpauthUri":"otpauth://totp/IOK%20HRMS:owner%40example.test?issuer=IOK%20HRMS&secret=<redacted>&algorithm=SHA1&digits=6&period=30",
 "algorithm":"SHA1","digits":6,"period":30,"expiresAt":"2026-11-03T21:33:38.851Z"}

POST /api/v1/auth/mfa/challenge/enrollment/confirm {"challengeToken":"…","code":"000000"}
401 {"code":"MFA_CODE_INVALID","detail":"The code is incorrect. Attempts remaining for this sign-in: 4."}

POST /api/v1/auth/mfa/challenge/enrollment/confirm {"challengeToken":"…","code":"<current code>"}
200 Set-Cookie: iok_session=… {"user":{…},"session":{…},"csrfToken":"…","mfa":{"required":true,"enrolled":true,"verified":true},
     "recoveryCodes":["<redacted-code>", … 10]}

GET /api/v1/auth/mfa
200 {"required":true,"enrolled":true,"verified":true,"enrolledAt":"2026-11-03T21:23:38.964Z","recoveryCodesRemaining":10,"pendingEnrollmentExpiresAt":null}

POST /api/v1/auth/login (again) → 202 {"mfaChallenge":{"purpose":"VERIFY",…}}
POST /api/v1/auth/mfa/challenge/verify (same code as enrollment, same 30 s step) → 401 MFA_CODE_INVALID (replay)
POST /api/v1/auth/mfa/challenge/recover {"challengeToken":"…","recoveryCode":"<redacted-code>"} → 200 session, 9 codes remain

Password-only session after being granted Admin → GET /api/v1/users → 403 {"code":"MFA_REQUIRED",…}
```

## Frontend integration (Batch 7/8)

**Sign-in:**

- On `202`, keep `mfaChallenge.token` **in memory only**. Never store it in localStorage or URLs.
- `VERIFY`: show a 6-digit field and a "use a recovery code" link.
- `ENROLL`:
  1. Call `challenge/enrollment`.
  2. Render `otpauthUri` as a QR code, generated client-side and never sent elsewhere.
  3. Show the base32 `secret` for manual entry.
  4. Confirm with a code.
  5. Show the recovery codes once, with "I have stored these safely".
- **Errors:** on `MFA_CODE_INVALID`, show the remaining attempts. On `MFA_CHALLENGE_INVALID`, return to the sign-in form. On `RATE_LIMITED`, honour `Retry-After`.

**Any request:**

- On `403 MFA_REQUIRED`, show "Additional verification required", then sign the user out and back in, or start a new sign-in.
- `GET /auth/me` returns `mfa.required`, `mfa.enrolled` and `mfa.verified` for routing.

**Settings:** a security page uses `GET /auth/mfa` and the session endpoints (enrol, replace, regenerate codes, disable when allowed).

**Administration:** the user detail shows `mfa`, with enrolled, required, enrolled-at and the remaining recovery-code count. A reset action calls `POST /users/:id/mfa/reset` with a required reason and shows the separation-of-duties message on `403`.

## Known limitations and trade-offs

- **SHA-1/6/30 TOTP** is chosen for compatibility. A phishing proxy could still relay a code in real time; WebAuthn (out of scope) would resist that.
- **No in-session step-up.** Assurance changes require signing in again (simple and explicit).
- **Enrolled accounts always use MFA.** An optional MFA cannot be "skipped" per sign-in.
- **Emergency Owner recovery** (sole Owner without authenticator or codes) is deferred.
- **Lazy rotation.** Secrets re-encrypt on use; a bulk re-encryption operator script is deferred.
- **In-memory rate limits** (per instance), like the existing sign-in limits.
- **Two concurrent sign-ins of one account** do not race: the newer sign-in revokes the older challenge.
