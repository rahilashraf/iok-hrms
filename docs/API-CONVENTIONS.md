# IOK-HRMS — API Conventions

Status: established in Phase 1 / Batch 2. Every later module follows these conventions.

## Errors (`application/problem+json`)

Every error response, including unknown routes, rate limits and malformed bodies, uses
RFC 9457 problem details:

```json
{
  "type": "urn:iok-hrms:problem:validation-failed",
  "title": "Validation failed",
  "status": 400,
  "code": "VALIDATION_FAILED",
  "detail": "The request body is invalid.",
  "instance": "/api/v1/users",
  "correlationId": "0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d",
  "errors": [
    {
      "location": "body",
      "path": "email",
      "code": "invalid_format",
      "message": "Invalid email address"
    }
  ]
}
```

- Clients branch on `code` (see `ERROR_CODES` in `@iok/contracts`), never on `title` or `detail`.
- Application code throws `AppException(code, { detail })`. Its `detail` must be client-safe:
  no secrets, internal identifiers, SQL or raw input.
- Framework exceptions (`NotFoundException`, `ForbiddenException`, …) are reduced to status and
  code; their messages are dropped.
- Any other error becomes a generic `500 INTERNAL_ERROR`. It is logged server-side with
  its redacted message and stack, under the response's correlation ID.
- Unknown routes, inside or outside `/api/v1`, return `404 ROUTE_NOT_FOUND`. For a missing
  record, throw `AppException('NOT_FOUND')`.

### `409 POSSIBLE_DUPLICATE` (Phase 2)

A create that resembles existing records (Batch 2.3: Persons; Batch 2.4: engagements and
assignments) returns `409` with code `POSSIBLE_DUPLICATE` and extension members:

- `subject` (`"person"`, `"engagement"` or `"assignment"`);
- `candidates`: only records the caller may see, as `{id, displayName, status, matchedRules}`.
  Rules are identifiers (`legal_name`, `work_email`, `work_phone`), never the matched values;
- `hiddenCandidates`: a boolean, `true` when other matches exist that the caller may not see.
  It is an intentional, limited disclosure (existence only: no id, name, contact, age category,
  matched rule or count); see `docs/phase-2/BATCH-2.3-NOTES.md`;
- `duplicateConfirmationToken`: present only when no candidate is hidden. Resubmit the same
  request with `duplicateConfirmationToken` and `duplicateConfirmationReason` to confirm it is a
  different record. The token is single use, valid for 10 minutes, and bound to the actor, the
  exact request and the exact candidate set; any change gives a new `409`.

Engagements and assignments (Batch 2.4) do not use tokens. Engagement candidates are
`{id, kind, startDate, endDate, phase, identical}`; assignment candidates are
`{id, startDate, endDate, phase}`. They belong to the Person being changed, which the caller can
already see, so nothing is hidden (`hiddenCandidates: false`).
The caller confirms by resubmitting with a justification: `concurrentJustification` for an
overlapping engagement of the same kind (decision P15), `duplicateJustification` for an exact
duplicate assignment. The justification is stored and audited; it is ignored when there is no
candidate. A stored justification is never reused: a correction that changes a matching field
and still overlaps needs a fresh justification in that request. Only these field names are
accepted (see `docs/phase-2/BATCH-2.4-NOTES.md`).

### Hidden records: `404` versus `403` (Phase 2)

Records the caller may not see (age-protected Persons without `workforce.read_minors`, and from
Batch 2.8 out-of-scope Persons) give `404 NOT_FOUND`, indistinguishable from a missing record.
`403 FORBIDDEN` means the record is visible but the operation is not permitted, or the route's
permission is not held at all (the same answer for every target, so it reveals nothing).

## Request validation

Validate every request input with zod before business logic runs:

```ts
@Post('items/:id')
create(
  @ValidatedParams(z.object({ id: z.uuid() }).strict()) params: Params,
  @ValidatedQuery(querySchema) query: Query,
  @ValidatedBody(bodySchema) body: Body,
) { ... }
```

- Use `.strict()` object schemas, so unknown fields are rejected rather than silently ignored.
- Query values arrive as strings; use `z.coerce` for numbers.
- A failure returns `400 VALIDATION_FAILED`, listing every field error at once. Errors carry the
  location, dotted path, zod code and message; submitted values are never echoed back.
- Put request and response schemas shared with the web app in `packages/contracts`.

## Correlation IDs

- Header: `X-Correlation-Id`, in both directions.
- A caller-supplied ID is kept only if it is 8–128 characters of `[A-Za-z0-9._:-]`; otherwise
  a UUID is generated.
- The ID appears in every log line for the request, every problem response, and every audit
  event written during the request. Code reads it with `getRequestContext()`.

## Logging

- Structured JSON (pino) on stdout, at the level set by `LOG_LEVEL`.
- One `http.request` line per request: method, path **without query string**, status, duration
  and correlation ID. Headers, cookies, bodies and query values are never logged.
- Every log object and message passes through `redact()` / `redactString()` (`src/common/redaction.ts`):
  - secret-looking keys are replaced: password, token, secret, cookie, session, PIN, OTP/TOTP,
    recovery codes, API keys, connection strings, SIN, bank account;
  - credentials embedded in URLs, bearer tokens, JWTs and `key=value` pairs are masked.
- Even so, do not log personal data that isn't needed. Prefer identifiers to names, emails or
  records.

## Security middleware

Order: correlation → request log → security headers → `Cache-Control: no-store` → rate limit
→ JSON body parser → routes → JSON 404.

- Helmet with a deny-all CSP (JSON API only), `X-Frame-Options: DENY`, `no-referrer`,
  same-origin CORP/COOP. HSTS is on in production (`HTTP_HSTS_ENABLED`).
- CORS is not enabled. The web app reaches the API through its same-origin proxy (decision Q9):
  `apps/web` forwards `/api/v1/*` to `API_INTERNAL_URL` with header allowlists, relays
  `Set-Cookie` and problem+json unchanged, and marks responses `no-store`
  ([`FRONTEND.md`](FRONTEND.md#same-origin-api-forwarding)).
- **Client IP trust boundary (Batch 9).** In the deployed topology (browser → edge → web app →
  API) the web app's forwarder sends at most **one** validated address in `X-Forwarded-For`:
  the one appended by the edge proxy it trusts (`WEB_TRUSTED_PROXY_HOPS`). It never relays
  the client's own chain. The API therefore trusts exactly one hop, the forwarder:
  `TRUST_PROXY_HOPS=1`. **Do not** count the edge proxy as well. With 2, the API would take an
  address the client wrote and lose per-IP rate limiting and accurate audit IPs. Never trust
  all hops.
- **Batch 10 hardening.** Production refuses to start unless `TRUST_PROXY_HOPS=1`, and refuses
  `RATE_LIMIT_ENABLED=false`. Rate limits, audit IPs and session IPs use `clientIp()`: `req.ip`
  only when it is a valid IP literal, otherwise the socket peer, so a malformed forwarded value
  never becomes a rate-limit key.
- The rate limit is a global, in-memory, per-client fixed window. Health endpoints are exempt.
  Running several instances multiplies the effective limit. Sensitive endpoints add their own
  database-backed lockouts in later batches (decision: progressive temporary lockout).

## Audit trail

`AuditService.record(event, tx?)` appends to `audit_events`.

```ts
await prisma.$transaction(async (tx) => {
  const role = await tx.role.update({ ... });
  await audit.record(
    {
      action: 'access.role.updated',                 // dotted lowercase, 2–6 segments
      actor: { type: 'USER', userId: actorId },      // or { type: 'SYSTEM' | 'CLI', label }
      subject: { type: 'role', id: role.id },
      outcome: 'SUCCESS',                            // SUCCESS | DENIED | FAILURE
      reason: 'Quarterly access review',             // when the action requires one
      details: { changedFields: ['name'] },          // small facts, not records
    },
    tx,                                              // same transaction as the change
  );
});
```

- **Always pass `tx` for business changes.** The audit row then commits or rolls back with the
  change, and a failed audit write aborts the change.
- `correlationId`, `source` (`API` inside a request, otherwise `SYSTEM`), client IP and user
  agent are filled in from the request context.
- `details` is redacted and limited to 16 KiB. It corresponds to the specification's
  `safeDiff`. Record changed field names and identifiers, never full records or secret values.
- Free text people write (`reason`, SYSTEM/CLI actor labels) and the stored user agent pass
  through `redactFreeText()`. It masks:
  - credentials: `password=…`, `password is …`, tokens, bearer credentials, JWTs, connection
    strings, long opaque keys;
  - sensitive identifiers: SIN, card numbers, bank account and transit numbers.

  The surrounding words are kept, so "temporary password is [REDACTED]" still explains what
  happened. A value is checked before redaction (length, non-empty) and again after it: a
  reason that redaction pushes past 1,000 characters is rejected, not truncated. Redaction is a
  safety net, so still avoid writing secrets into reasons.

- `subject.type` must be a lowercase identifier and `subject.id` a record identifier (UUID,
  slug, numeric ID or email). Free text, URLs, JWTs and long opaque tokens are rejected. An
  explicit `correlationId` must have the same safe format as the request header.
- The database enforces the rules too:
  - triggers reject `UPDATE`, `DELETE` and `TRUNCATE` for every role, including the table owner;
  - CHECK constraints enforce actor consistency, action format, subject pairing and the size
    and shape of `details`.
- `actor_user_id` has no foreign key on purpose: audit history must outlive any change to the
  user row.
- Reading the audit log (API and UI) arrives in later Phase 1 batches, behind its own
  permission (decision Q3/Q11).

## Authentication and sessions

Status: established in Phase 1 / Batch 3.

### Protecting routes

- A global guard requires a valid session on **every** route. Mark the rare exceptions with
  `@Public()` (today: the two health checks and `POST /auth/login`). A test enumerates all
  registered routes and fails if the public list changes, so a route can't become public by
  accident.
- Read the caller with `@CurrentAuth() auth: AuthContext`. It gives `auth.user` (id, email,
  display name) and `auth.session`. Never log or return `auth.token`.
- Batch 4 adds permission checks on top of this guard.

### Sessions

- Server-side sessions, not JWTs. The token is 256 random bits, sent only in an HttpOnly
  cookie; the database stores only its SHA-256 hash.
- Cookie: `__Host-iok_session` (Secure, HttpOnly, SameSite=Lax, Path=/, no Domain) in
  production. For local plain-HTTP development only: `iok_session` without Secure.
  Production configuration refuses to run with insecure cookies.
- Timeouts: 30 minutes idle (sliding, written at most once a minute) and 12 hours absolute,
  both configurable.
- Missing, unknown, revoked and expired sessions all get the same `401 UNAUTHENTICATED`, and
  the cookie is cleared.
- Every sign-in issues a new session (no fixation), and any session the browser presented is
  revoked. A deactivated account, or one whose password was invalidated, loses access on the
  next request.

### Concurrency guarantees

- **Session validation.** A request is authorised only against state committed before its
  validation finished.
  - Within the activity-write interval (default 60 s), validation is a single SQL statement
    that reads the session and its user together, from one snapshot.
  - When activity is due, the decisive step is a conditional `UPDATE`. It re-checks, against
    the latest committed rows, that the session is unrevoked and unexpired and the account is
    active with a password. If anything changed after the read (logout, revocation, password
    change, deactivation, reset), no row matches, the request gets `401`, and the session is
    never extended.
  - _Unavoidable in-flight behaviour:_ a revocation that commits after a request's validation
    does not stop that request. It applies from the user's next request.
- **Sign-in and password change.** Argon2 runs outside any transaction. The transaction that
  issues the session (or changes the password) then:
  1. locks the `users` row;
  2. re-reads the account state and the stored hash with a fresh statement;
  3. proceeds only if the account is still active with a password and the hash is exactly
     the one that was verified.

  Otherwise nothing is written. A sign-in gets the generic `401 INVALID_CREDENTIALS` (audited
  as `account_changed`; the attempt stays counted); a password change gets `401`. A password
  change also requires its own session to still be active.

- **Lock order** is always `users` → `password_credentials` → `sessions`. **Every future change
  to account state or credentials must update the `users` row in the same transaction**, so it
  serialises with sign-in and password change: it either commits before their check (and is
  seen) or waits until they commit (and then revokes the session they issued).

### CSRF

State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) pass two checks:

1. **Origin / Fetch Metadata (every request, including sign-in).** `Origin` must be in
   `ALLOWED_ORIGINS`, and `Sec-Fetch-Site` must be `same-origin` (or `none`). Requests without
   either header come from non-browser clients, which carry no victim cookies.
2. **Session-bound token (authenticated requests).** Send the `csrfToken` from the sign-in or
   `GET /auth/me` response in the `X-CSRF-Token` header. It is
   HMAC-SHA256(session token, context): stable for a session, rotated with it, and it reveals
   nothing about the session token.

Request bodies are JSON only, so a cross-site HTML form cannot post credentials (login CSRF).

### Sign-in protection

- Every failure (unknown email, wrong password, inactive or locked account) returns the same
  `401 INVALID_CREDENTIALS` message and costs one Argon2 verification, so neither the
  response nor its timing reveals whether an account exists.
- In-memory limits per client IP and per normalised email run before any hashing, and apply
  identically to unknown emails: `429` with `Retry-After`.
- Progressive temporary lockout, stored in the database. Each attempt atomically claims a
  failure slot before the password is checked, so concurrent guesses can't exceed the
  threshold. The lock lasts `base × 2^(failures − threshold)` seconds, capped, and always
  expires. A successful sign-in resets the counter.

### Passwords

- Argon2id with m=19 MiB, t=2, p=1 and a 32-byte output (OWASP minimum). Input is NFKC-normalised.
  A hash made with older parameters is upgraded at the user's next sign-in.
- Policy: 12–128 characters, no composition rules. The API rejects:
  - passwords in the ~49k-entry common-password list (checked locally), including common
    words decorated with digits or symbols;
  - repetitive passwords;
  - passwords containing the user's email, name or the organisation name;
  - a new password equal to the current one.
- Changing a password requires the current one. It revokes every other session and _rotates_
  the current one: the user stays signed in with a new cookie and a new CSRF token.

### Endpoints (`/api/v1`)

| Method and path                     | Auth           | Purpose                                                                                                                             |
| ----------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `POST /auth/login`                  | public         | `{email, password}` → `200` session body plus cookie, or `202 {mfaChallenge}` (no cookie) when MFA is required ([`MFA.md`](MFA.md)) |
| `POST /auth/logout`                 | session + CSRF | `204`; revokes the session, clears the cookie                                                                                       |
| `GET /auth/me`                      | session        | `200` user, session and CSRF token                                                                                                  |
| `POST /auth/password/change`        | session + CSRF | `{currentPassword, newPassword}` → `200` rotated session plus cookie                                                                |
| `GET /auth/sessions`                | session        | `200` the caller's active sessions (IP coarsened)                                                                                   |
| `DELETE /auth/sessions/:id`         | session + CSRF | `204`; revokes one of the caller's own sessions (`404` otherwise)                                                                   |
| `POST /auth/sessions/revoke-others` | session + CSRF | `200 {revokedCount}`                                                                                                                |

Request and response schemas are in `@iok/contracts` (`auth.ts`, `mfa.ts`). Session responses
include `mfa: {required, enrolled, verified}`.

**Multi-factor authentication (Batch 6b).** Sessions record whether they proved the second
factor. When an account requires MFA (privileged or org-wide roles, or enrolled), every route
except `GET /auth/me`, `GET /auth/mfa` and `POST /auth/logout` answers `403 MFA_REQUIRED` to a
session that did not. Challenge-bound routes (`POST /auth/mfa/challenge/*`) take no session:
they are authorised only by the sign-in challenge token and are listed separately from public
routes. Error codes: `MFA_REQUIRED` (403), `MFA_CHALLENGE_INVALID` (401, sign in again),
`MFA_CODE_INVALID` (401). Details: [`MFA.md`](MFA.md).

Accounts are created through invitations, and passwords are reset by administrators through
one-time links (public `POST /activation/*` and `POST /password-reset/*`, permissioned
`/invitations` and `POST /password-resets`): see [`ACCOUNTS.md`](ACCOUNTS.md). The only public
routes are `GET /health/live`, `GET /health/ready`, `POST /auth/login` and those four link
endpoints; a test fails if another public route appears.

### Audit events

| Action                         | When                                                |
| ------------------------------ | --------------------------------------------------- |
| `auth.login.succeeded`         | Sign-in succeeded                                   |
| `auth.login.failed`            | Sign-in failed                                      |
| `auth.login.locked`            | A lockout started                                   |
| `auth.login.blocked`           | An attempt was made while locked (throttled)        |
| `auth.logout.succeeded`        | Signed out                                          |
| `auth.session.revoked`         | A session was revoked                               |
| `auth.session.revoked_others`  | All other sessions were revoked                     |
| `auth.session.expired`         | A session expired (recorded once)                   |
| `auth.session.ended`           | A session ended because the account became inactive |
| `auth.session.replay_rejected` | A revoked session was used again (throttled)        |
| `auth.password.changed`        | Password changed                                    |
| `auth.password.change_failed`  | Password change failed                              |

None records a password, token, cookie, hash or the attempted email.

## Authorization

Status: established in Phase 1 / Batch 4. Full model, catalogue and rules:
[`ACCESS-CONTROL.md`](ACCESS-CONTROL.md).

- **Deny by default.** Every authenticated route declares `@RequirePermissions(...)`
  (organisation-wide, all listed), `@RequirePermissionsForResource(...)` (with
  `authz.assert(auth, permission, target)` in the handler), `@RequireAnyPermission(...)`
  (Phase 2, Batch 2.1: at least one listed ACTIVE permission at any evaluable scope; minimal
  reference data only), or `@SelfService()`. Anything else gets `403 FORBIDDEN`.
- **Organization and workforce changes (Phase 2).** Run them through
  `AccessMutations.run(auth, permissions, work, { lock: 'shared' })`. It takes the
  access-control advisory lock in shared mode and re-checks the session, MFA and the
  permissions inside the transaction, so a concurrent revocation (exclusive lock) is never
  interleaved. Lock rows `FOR UPDATE`, compare `version`, and record the audit event with `tx`.
- **Idempotent creates (Phase 2, Batch 2.1).** Create routes accept an optional
  `Idempotency-Key: <uuid>` header. Read it with `@IdempotencyKeyHeader()` and call
  `IdempotencyService.run(tx, { actorUserId, key, scope, body }, parseStored, work)` **inside**
  the mutation transaction, after authorization (`src/common/idempotency/`). How it behaves:
  - **Scope:** keys are per actor.
  - **Identical replay:** the same key and the same canonical request (the route scope,
    including path ids, and the validated body with keys sorted) within **24 hours** returns
    the stored status and body, with `Idempotency-Replayed: true`. Nothing is written and
    nothing new is audited.
  - **Different request:** the same key with a different payload or route gets
    `409 CONFLICT`.
  - **Concurrency:** requests with the same key are serialised by a transaction-scoped
    advisory lock (lock order: access-control lock → idempotency lock → rows), so they create
    one record.
  - **Failures** roll back and are never stored, so a corrected request may reuse the key.
  - **Replay authorization:** replays still require the actor's current authority.
  - **Malformed keys:** a key that is not a UUID gets `400 VALIDATION_FAILED`.
  - **What is stored:** only a SHA-256 of the request; the request body is never stored. The
    successful response _is_ stored for the window, so use this only on routes whose response
    contains no protected-tier data.
  - **Expiry:** expired rows are purged on later writes (bounded; no background job).
  - **Browsers:** the web forwarder relays `Idempotency-Key` and `Idempotency-Replayed`.
- **Protected columns.** Never set `iok.allow_legal_identity_change` or
  `iok.allow_organization_settings_change` outside the designated handler or migration
  ([`ORGANIZATION.md`](ORGANIZATION.md#protected-legal-identity)).
- **Effective dates.** Calendar dates in the organization time zone. Compute "today" with
  `localDate(clock.now(), timezone)` (`src/common/local-date.ts`), never with `current_date`.
- **Freshness.** Permissions are evaluated from the database on every request, so changes
  apply from the next request.
- **Scopes.** Only `ORGANIZATION` and `SELF` are evaluated in Phase 1. Other scopes cover
  nothing until their resolvers exist.
- **Self-approval.** Approvals must also call `assertNotSelfApproval`.

| Method and path                                      | Requirement                                                                          | Purpose                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GET /access/me`                                     | self-service                                                                         | The caller's roles and effective permissions with scopes                                                 |
| `GET /access/permissions`                            | `roles.read`                                                                         | The permission catalogue                                                                                 |
| `GET /access/roles`, `GET /access/roles/:id`         | `roles.read`                                                                         | Roles with their permissions                                                                             |
| `POST /access/roles`                                 | `roles.manage`                                                                       | Create a custom role `{name, description?, permissionKeys, grantableScopes}`                             |
| `PATCH /access/roles/:id`                            | `roles.manage`                                                                       | Change a custom role `{version, name?, description?, permissionKeys?, grantableScopes?}`                 |
| `POST /access/roles/:id/deactivate` / `activate`     | `roles.manage`                                                                       | `{reason}`                                                                                               |
| `GET /access/users/:userId/grants`                   | `grants.read` for that user (organisation, or SELF for one's own)                    | Grant history                                                                                            |
| `POST /access/grants`                                | `roles.assign`                                                                       | `{userId, roleId, scopeType, validUntil?, reason?}`                                                      |
| `POST /access/grants/:id/revoke`                     | `roles.assign`                                                                       | `{reason}`                                                                                               |
| `GET /invitations`                                   | `users.manage`                                                                       | Invitation summaries (never tokens or links)                                                             |
| `POST /invitations`, `POST /invitations/:id/reissue` | `users.manage` + `roles.assign`                                                      | Issue or replace a one-time activation link ([`ACCOUNTS.md`](ACCOUNTS.md))                               |
| `POST /invitations/:id/revoke`                       | `users.manage`                                                                       | `{reason}`                                                                                               |
| `POST /password-resets`                              | `users.manage`                                                                       | `{userId, reason}`; administrator-initiated reset                                                        |
| `/organization/*` (Phase 2, Batch 2.1)               | `organization.read` / `organization.manage` / `organization.manage_identity` (Owner) | Organization, legal employer, programs, positions, work locations ([`ORGANIZATION.md`](ORGANIZATION.md)) |

## Own-record routes (`/me/*`, Phase 2 Batch 2.5)

`GET /me/person`, `/me/person/protected-details` and `/me/assignments` take no identifier:
the caller's account link decides the Person. The route guard requires the permission at some
scope; the service requires it to cover the linked Person (`403` otherwise) and answers
`404 NOT_FOUND` when the account is not linked. They run under the access-control lock
(shared) so an unlink in progress is either seen or waited for. Link and unlink return
`409 CONFLICT` for state, uniqueness and stale-version conflicts, `403` for the self-link ban
and account control, and `404` for hidden or missing Persons (checked first).
