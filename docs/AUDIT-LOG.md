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
| `category`                 | `auth`, `access`, `identity`, `organization` or `workforce` (prefix)    |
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

## Audited reads of protected people data (Phase 2, Batch 2.3; decision P31)

Most reads are not audited (directory and profile queries are routine). Two people reads are:

- `GET /people/:id/protected-details` records `workforce.person.protected_viewed` with
  `details.view = "protected_details"`;
- `GET /people/:id/history` records the same action with `details.view = "history"` and the
  number of protected revisions, whenever it returns any protected snapshot.

The audit event is written in the same transaction as the read: if it cannot be recorded, the
request fails and no protected data is returned. People audit events carry ids, field names,
categories and decisions only; never names, dates of birth, contact values or third-party
details. Workforce actions: `workforce.person.{created, updated, age_reclassified,
deactivated, reactivated, duplicate_confirmed, protected_viewed, protected_updated}`,
`workforce.contact.{created, updated, archived}`,
`workforce.emergency_contact.{created, updated, archived}`.

Engagements and assignments (Batch 2.4) add `workforce.engagement.{created, corrected, ended,
cancelled, concurrent_confirmed}` and `workforce.assignment.{created, corrected, transferred,
ended, cancelled, duplicate_confirmed}`. Their details hold ids, kinds, categories, changed
field names and dates; the reason or justification text is the event `reason`. These events are
not audited reads, and they never contain compensation or contact data.

## Account links (Phase 2, Batch 2.5)

`workforce.account.linked` and `workforce.account.unlinked` (subject: the Person) record the
actor, the account id, the Person id, the operation, the previous and resulting link state,
the reason, and (unlink) the revoked grant ids. Each grant revoked by an unlink also records
`access.grant.revoked` (subject: the account; `revocationReason: ACCOUNT_UNLINKED`). A refused
self-link is `access.escalation_blocked` with `reason: own_account_link`. No email,
credential or protected value is recorded. Reading one's own protected details through
`/me/person/protected-details` is not audited.

## Deferred

- Auditing of audit reads ("who looked at what"). Not recorded yet, to avoid flooding the
  log; to be decided with the reporting work in Phase 9.
- Retention and archiving policy; export for external review. Both need an approved decision.
