# Phase 1–4 closure, batch C2: correctness and honesty

Authorized by the Owner on 2026-12-31 ("Phase 1–4 Closure — Initial Development Authorization"). Web and test changes only.

- **No database migration.**
- **No change to attendance policy enforcement.**
- **No new API endpoint.** The only contracts change is metadata (the audit action catalogue).

| Item                                               | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard text                                     | The dashboard said every module was "planned and not yet available. Nothing here is live data." It now lists Workforce, Scheduling and Attendance under "Available now" (Attendance: "some features still in development") and Volunteers, Compensation & Payroll and Leave under "Coming in later phases". A failed security-status read shows "Status unavailable" instead of "Off (optional)".                                                                           |
| BL6: sign-in on error                              | `sessionState()` treated every failed `/auth/me` as signed out, so a rate limit, a server error or an unreachable API sent signed-in people to the sign-in page. Only `401` now means signed out (as does no cookie at all). Every other outcome (`429`, `5xx`, other statuses, redirects, network failures, a non-JSON or off-contract body) is `unavailable`: the app area shows "Service temporarily unavailable" with "Try again", and the sign-in page shows a notice. |
| Unenforced policy settings                         | `approval.required`, `approval.blockingExceptionTypes` and `corrections.employeeRequestsEnabled` are stored with every revision, but no API code or database function reads them. The policy editor shows them read-only under "Recorded, not enforced", with an explanation. A new revision sends the stored values unchanged. The policy summary marks each as "(recorded, not enforced)". Enforcing them needs a separate Owner decision.                                |
| Employee correction-request history and withdrawal | New page `/my-attendance/requests`, linked from My Attendance. It uses the existing `GET /me/attendance/correction-requests` and `POST /me/attendance/correction-requests/:id/withdraw` (SELF `attendance.read`, CSRF, optimistic `version`). It shows status, the decision and its reason, with a status filter and paging. Only requests still waiting for review can be withdrawn, after confirmation. Reviewers are never named.                                        |
| Kiosk network allowlist text                       | The UI said that with no networks registered "every action is flagged". The API compares nothing and flags nothing when a location has no networks (`kiosk-device-auth.ts`; `KIOSK-SECURITY.md` §3, "no allowlist means no flag"). The device and networks screens now say so. `OWNER-DECISION-PACKAGE.md` carries a dated correction note.                                                                                                                                 |
| FU-1: privacy test marker                          | `people-duplicate-privacy.int-spec.ts` built its letters-only marker from the a–f characters of a UUID, so it was often shorter than 8 letters and could be empty. It now maps 12 random hex digits to the letters a–p, so the marker is always 12 letters (48 bits).                                                                                                                                                                                                       |
| X-07: audit catalogue test                         | The test checked only `auth`, `access`, `identity` and `organization` actions. It now covers every area that records audit actions (derived from the catalogue and from `action: '…'` literals, so a new area is included automatically). It also covers template-built actions, through an explicit map that fails on an unknown template, and actions recorded by migrations.                                                                                             |

## X-07: uncatalogued actions found

Widening the test found 68 actions that the API already records but `AUDIT_ACTIONS` did not list. They come from the attendance, scheduling and coverage batches and from the employee-ID batch. Adding them is metadata only:

- the API accepts any well-formed action;
- the list feeds the audit viewer's action filter.

`AUDIT_CATEGORIES` is unchanged, so the category filter still offers only the Phase 1–2 areas. Adding categories would change the API's accepted query values; it is left for a separate decision.

## Not changed

- Policy enforcement, the API and the database.
- PR #50.
- The deployed release's behaviour for genuinely signed-out visitors.
