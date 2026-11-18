# Phase 4 — Proposed API Contracts

**Status: PROPOSED. No endpoint is implemented.**

**Existing conventions apply** (`docs/API-CONVENTIONS.md`):

- `/api/v1` prefix;
- JSON with Zod contracts in `packages/contracts`;
- `application/problem+json` errors with `code` and `correlationId`;
- `version` for optimistic concurrency;
- `Idempotency-Key` on creating or state-changing POSTs;
- cursor pagination;
- session cookie with CSRF for web routes.

**Error codes** below are new unless marked existing.

## 1. Two client classes

| Class                           | Authentication                                                                                                                                                                                                                          | Routes                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Web (administrators, employees) | Existing session cookie, CSRF, MFA rules                                                                                                                                                                                                | `/api/v1/attendance/**` |
| Kiosk device                    | Device signature headers (`X-Kiosk-Device`, `X-Kiosk-Nonce`, `X-Kiosk-Timestamp`, `X-Kiosk-Signature`, P4-D6 option A), plus an interaction token (`X-Kiosk-Interaction`) where noted. **No cookie. No CSRF** (no ambient credentials). | `/api/v1/kiosk/**` only |

Kiosk routes are mounted under a separate guard. **No web route accepts device or interaction credentials, and no kiosk route accepts a session cookie** (AT41).

## 2. Kiosk device lifecycle (web)

| Method and path                                                 | Request                                                              | Response                                                     | Authorization              | Notes                                                                                                                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /attendance/kiosks`                                       | `{name, workLocationId, permittedActions[], networkMode}`            | `{device, enrollmentCode, enrollmentExpiresAt}`              | `kiosks.manage` (ORG), MFA | Idempotency-Key. The code is shown once and stored hashed. Audit `attendance.kiosk.created`. Errors: `409 CONFLICT` (name), `400 VALIDATION_FAILED`. |
| `GET /attendance/kiosks` / `GET /attendance/kiosks/:id`         | filters: status, location                                            | devices with lastSeenAt, appVersion, skew, credentialVersion | `kiosks.manage`            | No secrets, no key material                                                                                                                          |
| `PATCH /attendance/kiosks/:id`                                  | `{version, name?, workLocationId?, permittedActions?, networkMode?}` | device                                                       | `kiosks.manage`            | Audit                                                                                                                                                |
| `POST /attendance/kiosks/:id/suspend` / `…/resume` / `…/revoke` | `{version, reason}`                                                  | device                                                       | `kiosks.manage`            | Revocation takes the device row `FOR UPDATE`. Outstanding interaction tokens fail. Audit.                                                            |
| `POST /attendance/kiosks/:id/re-enroll`                         | `{version, reason}`                                                  | `{enrollmentCode, expiresAt}`                                | `kiosks.manage`            | Rotation or replacement                                                                                                                              |
| `PUT /attendance/kiosk-networks/:workLocationId`                | `{cidrs[]}`                                                          |                                                              | `kiosks.manage`            | P4-D7                                                                                                                                                |

## 3. Kiosk device routes (device-authenticated)

| Method and path               | Request                                                                                                                                                                                                         | Response                                                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /kiosk/enroll`          | `{code, publicKey (SPKI base64), deviceInfo}`                                                                                                                                                                   | `{deviceId, credentialVersion, serverTime}`                        | Unauthenticated except for the code. Rate-limited per IP and per device record. Errors: `401 ENROLLMENT_INVALID` (generic).                                                                                                                                                                                                                                                                                                    |
| `GET /kiosk/nonce`            | —                                                                                                                                                                                                               | `{nonce, expiresAt}`                                               | Device-signed with a timestamp                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /kiosk/heartbeat`       | `{appVersion, clientTime}`                                                                                                                                                                                      | `{serverTime, status}`                                             | Updates last-seen; records skew                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /kiosk/identify`        | `{attendanceNumber, pin}`                                                                                                                                                                                       | `{interactionToken, expiresAt, displayName, state, actions[]}`     | Device-signed. Generic `401 KIOSK_IDENTIFICATION_FAILED` for an unknown number, wrong PIN, locked, ineligible. `429 KIOSK_THROTTLED` (device). Never reveals which. `state` = `{session: NONE or OPEN since, break: NONE or OPEN since, staleSession?}`. `actions` = the permitted actions with presence choices `[{occurrenceId, label, slotLabel, congregation, startAt, endAt, withinWindow}]`. **No other personal data.** |
| `POST /kiosk/actions`         | Interaction token; Idempotency-Key; `{action: CLOCK_IN, CLOCK_OUT, BREAK_START, BREAK_END, PRESENCE_CONFIRM, RECORD_ORPHAN_CLOCK_OUT, START_NEW_AFTER_STALE; occurrenceId?; declaredAssignmentId?; clientTime}` | `{result: RECORDED, eventId, recordedAt (server), state, message}` | One transaction (ARCHITECTURE §2). Errors: `409 ALREADY_CLOCKED_IN`, `409 NOT_CLOCKED_IN`, `409 BREAK_ALREADY_OPEN`, `409 NO_OPEN_BREAK`, `409 ALREADY_CONFIRMED`, `409 OCCURRENCE_NOT_ELIGIBLE`, `401 INTERACTION_EXPIRED`, `401 DEVICE_NOT_REGISTERED`, `403 ACTION_NOT_PERMITTED` (device or policy). Replay returns the stored response with `Idempotency-Replayed: true`.                                                 |
| `POST /kiosk/end-interaction` | Interaction token                                                                                                                                                                                               | `204`                                                              | Invalidates the token early                                                                                                                                                                                                                                                                                                                                                                                                    |

**Privacy:** responses never include ids of other Persons, assignment or program names beyond the Person's own presence labels, or any history.

## 4. PIN and identity administration (web)

| Method and path                                | Authorization                                                     | Notes                                                                                                                                                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /attendance/identities?personId=`         | `attendance.manage_pins` covering one of the Person's assignments | Returns attendance number, PIN set (yes/no), set at, locked until, eligibility. **Never** a hash.                                                                                                                             |
| `POST /attendance/identities/:personId/number` | same                                                              | Assigns a unique attendance number (P4-D3)                                                                                                                                                                                    |
| `POST /attendance/identities/:personId/pin`    | same, MFA                                                         | `{reason}` returns `{pin}` **once** (random). Idempotency-Key, with **no response replay** for this route: the replay returns `409 REPLAY_NOT_ALLOWED`, so the PIN is never stored. Audit `attendance.pin.issued` (no value). |
| `POST /attendance/identities/:personId/unlock` | same                                                              | `{reason}`. Audit.                                                                                                                                                                                                            |
| `POST /me/attendance/pin`                      | SELF, re-authentication plus MFA (P4-D4)                          | `{currentPassword, newPin}` validated by the PIN rules                                                                                                                                                                        |

## 5. Attendance capture and corrections (web, administrators)

| Method and path                                   | Request                                                                       | Authorization                                                                                      | Notes                                                                                                                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /attendance/events`                         | `{personId, type, occurredAt, reason, occurrenceId?, assignmentId?}` (manual) | `attendance.manage` covering the relevant assignment (the Person's assignment current on the date) | MANUAL event. Validates: past time, within the assignment's dates, state machine. Idempotency-Key. Errors as kiosk, plus `400 ATTENDANCE_TIME_INVALID`. |
| `POST /attendance/events/:id/correct`             | `{correctedOccurredAt?, declaredAssignmentId?, interval?, reason}`            | same                                                                                               | CORRECTION event (also used to allocate unscheduled intervals)                                                                                          |
| `POST /attendance/events/:id/void`                | `{reason}`                                                                    | same                                                                                               | VOID event                                                                                                                                              |
| `GET /attendance/people/:personId/events?from&to` | —                                                                             | `attendance.read` covering                                                                         | Raw evidence with superseding chains (≤ 31 days)                                                                                                        |

**All writes:**

- run under `AccessMutations.run` (shared access lock), then the Person lock;
- recompute the affected Person-days;
- invalidate affected approvals;
- audit `attendance.event.manual`, `.corrected` or `.voided` with the reason.

## 6. Reads

| Method and path                                                       | Authorization                                     | Response                                                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /attendance/day?programId&date`                                  | `attendance.read` (PROGRAM, ASSIGNED_PEOPLE, ORG) | Rows per Person in scope: status, sessions summary, exceptions count, approval state per in-scope assignment. Protected Persons only with `workforce.read_minors`. |
| `GET /attendance/people/:personId/day?date`                           | `attendance.read` covering the Person             | Full daily view (ARCHITECTURE §11). Another program's assignments are summarized ("other assignments: n min attributed") without details unless covered.           |
| `GET /attendance/people/:personId/timesheet?from&to`                  | same                                              | ≤ 31 days                                                                                                                                                          |
| `GET /attendance/timesheets?programId&from&to`                        | `attendance.read` PROGRAM or ORG                  | Paged                                                                                                                                                              |
| `GET /me/attendance/day?date`, `GET /me/attendance/timesheet?from&to` | SELF `attendance.read`                            | Own data only                                                                                                                                                      |

**Totals** in every view: unique scheduled, attributed scheduled ("scheduled, not worked", SA24), physical, net unique worked, attributed worked.

## 7. Exceptions

| Method and path                                            | Authorization                | Notes                                                                                                                                                 |
| ---------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /attendance/exceptions?programId&status&type&from&to` | `attendance.read`            | Scoped by `owner_program_id` and the Person's assignment coverage                                                                                     |
| `POST /attendance/exceptions/:id/resolve`                  | `attendance.manage` covering | `{version, resolution: RESOLVED or DISMISSED, reason, linkOccurrenceId?, allocateToAssignmentId?}`. Linking or allocating appends a CORRECTION event. |
| `POST /attendance/exceptions/:id/reopen`                   | `attendance.reopen`          |                                                                                                                                                       |
| `POST /attendance/exceptions/bulk-dismiss`                 | `attendance.manage`          | ≤ 100 ids; each checked individually; partial results reported                                                                                        |

## 8. Correction requests (P4-D19)

| Method and path                                                | Authorization                                       | Notes                                                  |
| -------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------ |
| `POST /me/attendance/correction-requests`                      | SELF                                                | `{localDate, kind, proposed, reason}`                  |
| `POST /me/attendance/correction-requests/:id/withdraw`         | SELF                                                |                                                        |
| `GET /attendance/correction-requests?programId&status`         | `attendance.manage`                                 |                                                        |
| `POST /attendance/correction-requests/:id/accept` / `…/reject` | `attendance.manage` covering; **not** the requester | Accepting appends the correction events as the decider |

## 9. Approvals

| Method and path                                      | Authorization                                | Notes                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /attendance/approvals`                         | `attendance.approve` covering the assignment | `{items: [{personId, date, assignmentId, derivationHash}], reason?}`, ≤ 100 items. Each item: not self (`403 SELF_APPROVAL`); not the author of a correction in the derivation (`403 SEPARATION_OF_DUTIES`, P4-D28); hash matches (`409 ATTENDANCE_CHANGED` with the new hash); no blocking exceptions (`409 BLOCKING_EXCEPTIONS`). Results per item. Idempotency-Key. |
| `POST /attendance/approvals/reject`                  | same                                         | Reason required                                                                                                                                                                                                                                                                                                                                                        |
| `POST /attendance/approvals/:id/reopen`              | `attendance.reopen`                          | Reason; audit                                                                                                                                                                                                                                                                                                                                                          |
| `GET /attendance/approvals?programId&status&from&to` | `attendance.read`                            |                                                                                                                                                                                                                                                                                                                                                                        |

## 10. Policies

| Method and path                                                               | Authorization                                                               | Notes                                                                         |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /attendance/policies`, `GET /attendance/policies/:id` (with revisions)   | `attendance.read` (ORG) or `attendance.policies.manage`                     |                                                                               |
| `POST /attendance/policies`                                                   | `attendance.policies.manage` (ORG, P4-D2)                                   | `{name, revision: {mode, rules, effectiveFrom}}`                              |
| `POST /attendance/policies/:id/revisions`                                     | same                                                                        | `effectiveFrom ≥ today`, else `400 RETROACTIVE_CHANGE_REQUIRES_RECALCULATION` |
| `POST /attendance/policy-bindings`, `PATCH …/:id`                             | same (P4-D2 may allow PROGRAM-scoped managers to bind within their program) | `409 POLICY_BINDING_CONFLICT`                                                 |
| `GET /attendance/policy-resolution?assignmentId&date`                         | `attendance.read` covering                                                  | `{revisionId, policyId, level, targetId}`                                     |
| `POST /attendance/recalculations/preview` / `POST /attendance/recalculations` | `attendance.policies.manage` (ORG)                                          | Preview token; chunked commit (POLICY §6)                                     |

## 11. Phase 6 read contract (defined now, built in 4.9 as an internal service)

`ApprovedAttendanceDay`:

- `{personId, date, assignmentId, approvalId, derivationHash, netAttributedMinutes, uniquePersonMinutes, presenceConfirmations[], segments[{occurrenceId, revision, role, coverageAssignmentId, payArrangement?}]}`.

It is an internal service only: no HTTP route in Phase 4.
