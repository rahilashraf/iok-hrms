# IOK-HRMS — Audit Log (read side)

Status: Phase 1 / Batch 9 (decision Q11). The write side, an append-only `audit_events`
table, has existed since Batch 2 ([`API-CONVENTIONS.md`](API-CONVENTIONS.md)). This
document covers reading it.

## Who can read it

- **Permission.** `audit.read`, organisation-wide. It is its own permission (decision Q3):
  - the built-in **Owner** role holds it;
  - **Admin**, **Payroll Staff** and **Employee** do not;
  - an Owner can include it in a custom role (for example "Auditor"). It is delegable and
    sensitive.
- **MFA.** Holding it requires MFA, like any non-SELF access.
- **Activation.** The permission was catalogued as RESERVED until this batch. Migration
  `20261104180000_activate_audit_read` marks it ACTIVE. Role memberships are unchanged.
- **Enforcement.** The API enforces it on every request through the existing guard. There is
  no separate authorization path.

## `GET /api/v1/audit/events`

| Parameter                  | Rule                                                                    |
| -------------------------- | ----------------------------------------------------------------------- |
| `action`                   | One dotted lowercase action (`auth.login.failed`)                       |
| `category`                 | `auth`, `access`, `identity` or `organization` (action prefix)          |
| `outcome`                  | `SUCCESS`, `DENIED`, `FAILURE`                                          |
| `actorUserId`              | UUID of the acting account                                              |
| `subjectType`, `subjectId` | Lowercase type (`user`, `role`, …) and record ID; the ID needs the type |
| `correlationId`            | 8–128 characters `[A-Za-z0-9._:-]` (the "Reference" on error messages)  |
| `from`, `to`               | ISO 8601 instants, inclusive; `from` must not be after `to`             |
| `pageSize`                 | 1–100, default 50                                                       |
| `cursor`                   | `nextCursor` from the previous page                                     |

- **Ordering.** Newest first: `occurred_at DESC`, then `id DESC` as a deterministic
  tie-breaker. Pagination is **keyset** (cursor = last row's time and ID), so pages never
  repeat or skip rows when new events arrive.
- **Bounded.** Each request reads at most `pageSize + 1` rows through the existing indexes.
  There is no total count, no `pageSize` above 100 and no export endpoint.
- **Validation.** The query is strict: unknown parameters, malformed values and tampered
  cursors return `400 VALIDATION_FAILED`. Errors are problem+json with a correlation ID, and
  responses are `no-store`.
- **Response.** `{ events, nextCursor }`. Each event has:
  - `id`, `occurredAt`, `action`, `outcome`, `source`;
  - `actor` (`type`, `userId`, current `displayName`, or `label` for SYSTEM/CLI);
  - `subject` (`type`, `id`, and `displayName` for user subjects);
  - `correlationId`, `reason`, `details`;
  - `approximateIp` (for example `203.0.113.x`).
- **Never returned.** The full IP address, the user agent, credentials, tokens and request
  bodies. `reason` and `details` were redacted when written; they are redacted again on read
  (defence in depth for rows written outside the writer).
- **Read-only.** No other method exists on `/audit/*`. The table's triggers reject UPDATE,
  DELETE and TRUNCATE. Reading does not write audit rows; refused requests are audited by
  the guard as before (`access.denied`).

The known Phase 1 actions are listed in `AUDIT_ACTIONS` (`@iok/contracts`). A unit test fails
if the API records an action that is not in the list. The viewer is described in
[`FRONTEND.md`](FRONTEND.md#audit-log-batch-9).

## Deferred

- Auditing of audit reads ("who looked at what"). Not recorded yet, to avoid flooding the
  log; to be decided with the reporting work in Phase 9.
- Retention and archiving policy; export for external review. Both need an approved decision.
