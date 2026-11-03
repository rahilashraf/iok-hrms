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
- CORS is not enabled. The web app reaches the API through its same-origin proxy (decision Q9).
- `TRUST_PROXY_HOPS` must equal the number of proxies actually in front of the API. Never trust
  all hops: clients could then spoof their IP and evade limits.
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
