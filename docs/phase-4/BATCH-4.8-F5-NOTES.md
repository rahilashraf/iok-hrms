# Batch 4.8 F5 — Kiosk and PIN administration frontend (notes)

**Authorization.** On 2026-12-20, after PR #68 (F4) merged as `main` `7e6ee27`, the Owner authorized **F5 only**: the kiosk device and employee PIN administration screens, built on the existing Next.js application and the existing kiosk device, location network and attendance identity APIs (OPEN-DECISIONS §0ai). The employee kiosk capture app (`/kiosk`) is unchanged. F6 and Phase 4.9 are not authorized.

**Out of scope (not built):** any API, contract, schema, migration, permission or dependency change; anything in §5 that has no endpoint. Phase 4 is not production-ready.

## 1. Endpoint inventory

All routes are existing (`KIOSK_ROUTES`, `packages/contracts/src/kiosk.ts`). Nothing was added or changed in the API.

| Operation                                   | Endpoint                                                          | Authority (API)                                                 | UI                              |
| ------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------- |
| List devices (status, location filters)     | `GET /attendance/kiosks`                                          | ORGANIZATION `kiosks.manage` + MFA                              | Device list                     |
| Device detail                               | `GET /attendance/kiosks/:id`                                      | same                                                            | Device page                     |
| Register (one-time enrollment code)         | `POST /attendance/kiosks` + `Idempotency-Key`                     | same                                                            | "Register a device"             |
| Edit name, location, actions, network check | `PATCH /attendance/kiosks/:id` (`version`)                        | same                                                            | "Edit"                          |
| Suspend, resume, revoke (reason)            | `POST /attendance/kiosks/:id/suspend\|resume\|revoke` (`version`) | same                                                            | Confirmation dialogs            |
| New enrollment code (one-time)              | `POST /attendance/kiosks/:id/re-enroll` + `Idempotency-Key`       | same                                                            | Pending devices only (see §5)   |
| Location networks                           | `GET\|PUT /attendance/kiosk-networks/:workLocationId`             | same                                                            | "Location networks"             |
| Attendance identity (never a PIN)           | `GET /attendance/identities?personId=`                            | `attendance.manage_pins` covering the Person; age protection    | PIN page                        |
| Assign or change the attendance number      | `POST /attendance/identities/:personId/number`                    | `manage_pins` covering **every** open assignment (or ORG) + MFA | "Assign a number"               |
| Issue or reset a PIN (one-time)             | `POST /attendance/identities/:personId/pin` + `Idempotency-Key`   | same; never one's own Person                                    | "Issue a PIN" / "Reset the PIN" |
| Unlock, suspend, restore                    | `POST /attendance/identities/:personId/unlock\|suspend\|restore`  | same                                                            | Confirmation dialogs            |
| Person search                               | `GET /people?q=&status=ACTIVE`                                    | `workforce.read` (implied by `manage_pins` → `attendance.read`) | PIN search                      |

## 2. Screens

| Screen            | Route                            | Notes                                                                                                                                                                                                                     |
| ----------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kiosk devices     | `/attendance/kiosks`             | Status and location filters; status and connection badges, location, last contact, app version and actions; "Register a device".                                                                                          |
| Device            | `/attendance/kiosks/[id]`        | Status (connection, heartbeat, app version, clock difference, enrollment code validity) and configuration; Edit, New enrollment code (pending only), Suspend, Resume, Revoke. A revoked device offers nothing (terminal). |
| Location networks | `/attendance/kiosks/networks`    | One work location at a time; up to 20 addresses or networks; saved as the API normalizes them.                                                                                                                            |
| Kiosk PINs        | `/attendance/pins`               | Person search (active Persons the reader may see), and a link to the reader's own PIN page in My Attendance.                                                                                                              |
| Person PIN        | `/attendance/pins/[personId]`    | Attendance number, whether a PIN is set (and how and when, never the value), state, eligibility today, lockouts; number, PIN, unlock, suspend and restore actions.                                                        |
| Navigation        | sidebar, Attendance home, crumbs | "Kiosks" (ORGANIZATION `kiosks.manage`) and "Kiosk PINs" (`attendance.manage_pins`); a "Kiosks and PINs" card on the Attendance home.                                                                                     |

Existing components are reused: `FormDialog`, `Dialog`, `ErrorWithReload`, `EmptyState`, `StatusBadge`, `PolicyReason`, `useApiQuery`, `useAction`, `useIdempotentOperation`, `useOrganizationReference`.

## 3. Authorization and privacy in the UI

- The API stays authoritative; page guards and hidden buttons are usability only. Every device route needs ORGANIZATION `kiosks.manage` and MFA. A password-only session is sent to sign in (`MFA_REQUIRED`), and a grant revoked mid-session gets "You don't have permission for this change".
- **Self-issuance.** The session has no Person, so the UI cannot recognize the reader's own Person in advance; the API refuses (`SELF_ENTRY`, also for historical self-links and unverifiable link history) and the UI explains it and points to My Attendance.
- **Coverage.** A kiosk PIN works in every program, so changing one needs authority over every open assignment. The UI cannot pre-check this; the API's refusal and explanation are shown.
- **Program and age protection.** Persons outside the reader's scope, and age-protected Persons without `workforce.read_minors`, are not returned by search and are answered like missing ones ("This is not available"). Page titles and breadcrumbs are generic; Person names come only from authorized reads. IOK is one organization, so cross-organization privacy is covered as cross-program and age protection.
- Device and Person identifiers in routes are validated as UUIDs. Work-location names need `organization.read`; without it locations are shown generically and cannot be chosen.

## 4. One-time secrets and idempotency

- **Shown once.** A new PIN or enrollment code is shown only from the creating response, in a dialog with a validity countdown (codes) and a required confirmation ("It will not be shown again"); Escape or Done without the confirmation keeps the dialog open. The value is held only in that dialog's state and dropped on close. It is never written to storage, the URL, the title, logs or the clipboard, and is marked `translate="no"`. Existing PINs are never returned by the API and never shown.
- **Unknown outcomes.** Registration, new enrollment codes and PIN issue/reset send an `Idempotency-Key` from `useIdempotentOperation`. After a network failure or server error the fields are locked and "Send the same request again" resends the identical body with the **same key**. If the first request committed, the API answers `REPLAY_NOT_ALLOWED`; the UI says it was already done, that the secret cannot be shown again, and what to do next (request a new code, or reset the PIN again, which is a new, explicit action with a new key). Nothing is retried automatically.
- Versioned changes (edit, lifecycle, networks, number) are not keyed: a stale `version` gets "This changed since you opened it" and a reload; an unknown outcome asks for a reload instead of a resend.

## 5. Missing or unsupported backend operations (not built)

- **PIN revoke or delete:** no endpoint. Suspend and restore are the supported equivalent.
- **Attendance-identity list or search:** no endpoint. The PIN pages start from the people search.
- **Rotation codes for active devices:** `re-enroll` exists for active devices, but the existing kiosk app cannot use a rotation code, so the UI offers new codes only for devices waiting for setup. A lost key means revoke and register again (KIOSK-SECURITY §2.3).
- **REFUSE network mode:** refused by the API (`NETWORK_MODE_NOT_AUTHORIZED`, P4-D7); the UI offers Flag only.
- **Coverage pre-check:** no endpoint; refusals are explained after the request.

## 6. Tests

- Unit: `apps/web/src/lib/kiosk-admin.spec.ts` (13).
- Browser: `apps/web/e2e/kiosk-admin.e2e.ts` (13) against the real API, the production web build and a disposable database, with synthetic people and accounts and server-generated PINs and codes: navigation and page guards; register and enroll a test tablet; the code shown once and absent from the page and storage afterwards; a stale edit; suspend, resume and revoke with the tablet's response; an unknown outcome on a new enrollment code and a PIN reset, resent with the same key and refused as a replay (audit shows one change); networks; number and PIN issue (`Cache-Control: no-store`, never readable again); unlock, suspend, restore; self-issuance, partial coverage, other-program and age-protected Persons; MFA; a grant revoked mid-session; keyboard; axe (WCAG 2.0–2.2 A/AA) and no horizontal scrolling at 1440, 768, 390 and 320 CSS px.

## 7. Security review

An independent, read-only security review of `7e6ee27..HEAD` found **no Critical, High or Medium** issues. It checked one-time secret handling (local dialog state only; nothing in storage, URL, title, logs or clipboard; `no-store`), idempotency after unknown outcomes, authorization (UI guards usability only; `SELF_ENTRY`, MFA and revoked grants handled), the network mode (Flag only), identifier scoping, XSS and redirects, and the synthetic fixtures.

- **L1 (Low), fixed.** Closing and reopening the PIN or enrollment-code dialog after an unknown outcome lost the key, so a second request (a second PIN or code) could be sent with a new key without warning. The key and the sent body now belong to the page (`usePendingSecretRequest`). Until the outcome is known, a reopened dialog says "The last request was not confirmed", keeps the earlier reason locked, and can only send the identical request with the same key. Covered by the PIN-reset browser test.
- **I1 (Info), clarified.** If a device was set up between opening the dialog and sending, the API returns a rotation code that the kiosk app cannot use. It is still not shown, and the message now says a code was issued, cannot be used and expires unused.
- **I2 (Info), open.** PIN actions are offered on the reader's own Person page; the API refuses them (`SELF_ENTRY`), and the UI explains this. The session carries no Person, so the UI cannot hide them in advance.
- **I3 (Info), open.** The person-search text is in the URL (`?q=`), like the existing people search. Typed names can therefore reach browser history. It is never a secret, and the API records request paths without query strings (request logging and audit context).
- **Not verified by the reviewer:** how each browser applies `no-store` to the back/forward cache. The one-time dialog is closed before navigation, so a restored page would not hold it.
