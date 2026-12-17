# Batch 4.8 F1 — Attendance foundation and day views (notes)

**Authorization.** On 2026-12-17 the Owner approved readiness decisions G1–G4 and authorized **F1 only**, from `main` `5102b0e` (OPEN-DECISIONS §0ad). A1, F2–F6 and Phase 4.9 are not authorized.

**Out of scope:**

- any API, schema or migration change (A1 adds the missing reads);
- daily attendance lists, timesheets, the attendance dashboard, exception queues, approvals, policies, kiosk and PIN administration (F2–F6);
- employee correction-request history (needs G3, `GET /me/attendance/correction-requests`, in A1);
- the exception-linking action (G4: deferred).

## 1. What is built

| Part                                     | Files                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Pure helpers (formatting, layout, DST)   | `apps/web/src/lib/attendance.ts` (+ `attendance.spec.ts`)                                          |
| Timeline (three lanes + text lists)      | `apps/web/src/components/attendance/timeline.tsx`                                                  |
| Totals, assignment table, exceptions     | `apps/web/src/components/attendance/day-detail.tsx`                                                |
| Day navigation                           | `apps/web/src/components/attendance/day-nav.tsx`                                                   |
| My Attendance (`/my-attendance`)         | `components/attendance/my-attendance.tsx`, `app/(app)/my-attendance/page.tsx`                      |
| Correction request ("Something's wrong") | `components/attendance/correction-dialog.tsx`                                                      |
| Kiosk PIN (`/my-attendance/pin`)         | `components/attendance/pin-form.tsx`, `app/(app)/my-attendance/pin/page.tsx`                       |
| Person-day (`/attendance/people/:id`)    | `components/attendance/person-day.tsx`, `app/(app)/attendance/people/[id]/page.tsx`                |
| Attendance landing (`/attendance`)       | `components/attendance/attendance-home.tsx`, `app/(app)/attendance/page.tsx`                       |
| Navigation                               | `lib/navigation.ts`, `components/shell/sidebar-nav.tsx`; "View attendance" on the profile          |
| Browser tests                            | `apps/web/e2e/attendance.e2e.ts`, `e2e/support/attendance-world.ts`, `e2e/support/timed-policy.ts` |

Navigation: **My Attendance** (Workforce section) for any `attendance.read` holder, SELF included; **Attendance** (its own section) for `attendance.read` at ORGANIZATION, PROGRAM or ASSIGNED_PEOPLE scope. The Phase 4 placeholder is gone. Visibility is usability only: the API decides every request.

## 2. APIs used (all existing, no change)

| Screen        | Reads and writes                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- |
| My Attendance | `GET /me/attendance/day`; `GET /me/schedule` (when `schedules.read` is held)                                              |
| Correction    | `POST /me/attendance/correction-requests` with `Idempotency-Key` and the CSRF token                                       |
| Kiosk PIN     | `POST /me/attendance/pin` (password + authenticator code verified by the API in the same request)                         |
| Person-day    | `GET /attendance/people/:id/day`; `GET /schedules/expected-segments`; `GET /assignments/:id`, `GET /people/:id` for names |

Every request goes through the existing same-origin forwarder with `cache: 'no-store'`; the API also sends `Cache-Control: no-store` on attendance reads.

## 3. Privacy rules applied in the UI

- **Exactly what the API returns.** FULL readers see the API's Person-level totals. CLIPPED readers see only `coveredSessionMs` and, when the API sends it, `otherAssignmentsMs` (labelled "scheduled, not time worked", no details). Nothing is summed, subtracted or inferred, so no hidden total can be reconstructed.
- **Expected duties are narrowed, never widened.** The schedule API filters segments for the caller; for a CLIPPED view the page also drops every segment whose assignment is not in the attendance view, so a duty the attendance API withheld is never shown. `UNCOVERED` segments are never shown.
- **Names only from the API.** Assignment and Person names come from `GET /assignments/:id` and `GET /people/:id`, which the API scopes and age-protects; otherwise "Assignment 1", "Person". Page titles are generic (no names).
- **Protected Persons.** A 404 or 403 shows one message ("not available … with your access") for missing, hidden and age-protected Persons alike.
- **No stale cross-day data.** `useApiQuery` keeps the previous response while a new one loads; the day screens show a response only when its `personId` and `date` match the request and nothing is loading.
- **No browser storage.** Nothing attendance-related is written to local or session storage, URLs carry only the Person id and date, and the PIN form clears the password, code and PINs after every attempt (success or failure). The PIN is never echoed.
- **Mutations.** The correction request uses one `Idempotency-Key` per payload (a retry of the same payload replays, a changed payload is a new operation) and reports success only on the API's 201. The PIN form sends once, without retries. Conflicts and validation errors are shown with the API's explanation; nothing is retried silently. Audit stays in the API.
- **MFA.** Sessions that end or lose MFA go to sign-in through the existing handling. On the PIN form, `MFA_REQUIRED` has two causes; the form reads the MFA status: an account with an authenticator (a session that has not proved it) goes to sign-in as elsewhere, and an account without one sees the API's explanation.
- **PIN fields** are masked text inputs, not password inputs, so a browser never offers to save the PIN as the account password; password managers are asked to ignore them.

## 4. Correction-request kinds offered

`MISSING_PUNCH` (type and a Toronto local time on the day, converted to an instant with an explicit offset) and `OTHER`. Not offered:

- `WRONG_TIME` needs the id of the recorded event, and no self-service read returns event ids (backend dependency, below);
- `WRONG_ASSIGNMENT` is never acceptable (C5).

A local time that a daylight-saving change skips or repeats is refused with a request to use "Something else"; it is never guessed.

## 5. Layout and accessibility

- The timeline graphic is a wide-screen aid (`aria-hidden`, `md` and up). The same content is always shown as text lists: stacked on phones, three columns on wide screens.
- The assignment table becomes one stacked card per assignment below `md` (no horizontal scrolling, found by axe `scrollable-region-focusable` during development and fixed).
- Existing components only (Card, Alert, FormDialog, Field, Select, TextArea, StatusBadge); 44 px controls; labelled inputs with linked hints and errors.

## 6. Tests

- Unit (`attendance.spec.ts`, 19 tests): durations (never a zero for a missing value), labels for every exception type, derivation notices, current status, timeline layout, Toronto offsets and DST gaps and overlaps, correction-request building and validation.
- Browser (`attendance.e2e.ts`, 10 tests, real API and production build, synthetic world):
  - employee today (open session, "Clocked in since", navigation, no administration access);
  - employee past day (worked and scheduled separately, duties, breaks; 6 h 45 min net as derived by the API);
  - correction request (client validation, one stored request with the right instant);
  - kiosk PIN (trivial PIN refused, step-up success, fields cleared, nothing in browser storage);
  - ORGANIZATION reader: FULL day with both programs;
  - PROGRAM reader: CLIPPED day, no other program's duty, name or totals;
  - age-protected Person: not available to the program reader, same message as a missing Person; visible to the owner;
  - recompute pending shown, then cleared after derivation; "On break since";
  - keyboard: day navigation and the dialog (focus inside, Escape returns focus);
  - axe (WCAG 2.0–2.2 A/AA) and no horizontal scrolling at 1440, 768, 390 and 320 px, for the employee, program and owner views and the dialog.
- **Fixtures.** The attendance policy rows, roles, grants and the account link are inserted as in the existing worlds. Past duties use the API's explicit audited backfill (D5). Derivation is drained by running the API's own built recompute job against the disposable e2e database, because background jobs are disabled under `NODE_ENV=test`.
- **Shared synthetic policy (`e2e/support/timed-policy.ts`).** The database refuses a policy revision dated on or before any recorded attendance event unless a recalculation created it (D-1). Once this suite records attendance, the kiosk suite (which runs later in the same disposable database) could no longer create its own backdated policy. Both worlds now use one helper: the first call in a run creates both synthetic variants (employee correction requests on and off; the kiosk suite keeps "off", as before), and later calls only add bindings. The kiosk tests are otherwise unchanged.

## 7. Missing backend dependencies and limitations

- **A1 (G1):** daily attendance and timesheet reads. Until then `/attendance` lists nothing and the Person profile has only a "View attendance" link (no 14-day section).
- **A1 (G2):** the approvals list `personId` filter; no approval state is shown on day views.
- **A1 (G3):** `GET /me/attendance/correction-requests`; My Attendance shows only the confirmation of a request just sent, and withdrawal is not offered.
- **WRONG_TIME self requests** need a self-service read of event ids (not in A1 as approved): recorded as a follow-up for the Owner.
- **Self-service authenticator enrollment** has an API (`POST /auth/mfa/enrollment`) but no web page; an employee without an authenticator cannot set a PIN from the web (the form explains this).
- **For Owner confirmation (review note):** a CLIPPED reader with `workforce.read` sees the names of the covered assignments (position and program) from `GET /assignments/:id`, as on the existing scheduling screens. The attendance contract withholds program **identifiers** from supervision-only readers (L3); names come only from the workforce API's own authorization. Without `workforce.read`, generic labels are shown.
- The time zone is IOK's (`America/Toronto`), as everywhere in the web app.
- Unchanged: TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.
