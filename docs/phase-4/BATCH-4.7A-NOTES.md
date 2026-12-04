# Batch 4.7A — Kiosk frontend (notes)

**Authorization.** The Owner authorized Batch 4.7A only on 2026-12-04, from approved `main` `2a42e76`. The authorized scope is the minimum functional kiosk interface on APIs already merged into `main`. Phases 4.6 and 4.8 are not authorized. The statements "the forwarder remains deferred to Batch 4.7" and "no frontend is authorized" in BATCH-4.2-NOTES §9 and OPEN-DECISIONS §0e are superseded **for this batch only**.

**Out of scope:**

- real PINs, production device registration, a pilot on real premises (a pilot would be a deployment), kiosk MDM;
- the refuse-mode network allowlist;
- device-key rotation from the tablet (`/kiosk/rotate` exists; an administrator re-enrolls instead);
- any API, schema or migration change.

Nothing here depends on PR #49 or PR #50.

## 1. What is built

| Part                                         | Files                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Forwarder: kiosk device routes               | `apps/web/src/lib/server/forward.ts`                                                      |
| Device signing and storage                   | `apps/web/src/lib/kiosk/signing.ts`, `device-store.ts`                                    |
| Kiosk API client and outcome classification  | `apps/web/src/lib/kiosk/client.ts`                                                        |
| Offered actions, messages, confirmation text | `apps/web/src/lib/kiosk/actions.ts`                                                       |
| Kiosk UI (`/kiosk`)                          | `apps/web/src/app/kiosk/page.tsx`, `apps/web/src/components/kiosk/*`                      |
| Tests                                        | `*.spec.ts` beside each module, `apps/web/e2e/kiosk.e2e.ts`, `e2e/support/kiosk-world.ts` |

`/kiosk` is a separate client class (API-CONTRACTS §1). It has no application shell, no navigation and no user session. It sends `credentials: 'omit'`, so no cookie is ever sent. A PIN identifies a person for one short interaction token; it never creates a web session.

## 2. Forwarding boundary

Every kiosk request goes through the same-origin forwarder, which applies these rules:

- **Kiosk namespace:** any path whose first segment is `kiosk`, in any letter case.
  - Only the seven exact lower-case device routes are forwarded: `enroll`, `rotate`, `nonce`, `heartbeat`, `identify`, `end-interaction`, `actions`. Anything else returns `404`.
  - Any query string, even an empty `?`, returns `400`.
- **Kiosk routes:**
  - The five `X-Kiosk-*` headers are relayed unchanged.
  - `Cookie`, `X-CSRF-Token` and `Idempotency-Key` are never relayed.
  - `Set-Cookie` is never returned.
- **Every other route:** all `X-Kiosk-*` headers are dropped.
- **Unchanged:**
  - Raw body bytes are relayed byte for byte, with the same 1 MB limit.
  - The trusted-proxy rule for `X-Forwarded-For`.
  - `Origin` and `Sec-Fetch-*` are still relayed, so the API's cross-origin check still applies.
  - `Idempotency-Replayed` passes through.
  - Every response is `no-store`.
- **No authentication in the forwarder.** The API verifies every signature, nonce, device status and interaction token.

Covered by unit tests (`forward.spec.ts`) and browser probes (`kiosk.e2e.ts`, "forwarder boundary"):

- forged signatures;
- an Owner's session cookie and CSRF token sent to a kiosk route;
- `KIOSK` in upper case;
- a query string;
- kiosk headers sent to a web route.

## 3. Device and signing

- **Enrollment:**
  - The enrollment code is unsigned and single-use.
  - The tablet generates a WebCrypto ECDSA P-256 key pair whose private half is non-extractable.
  - IndexedDB (`iok-kiosk` / `device` / `credential`) stores exactly `{deviceId, credentialVersion, privateKey}`. The key is an opaque `CryptoKey` and stays non-extractable.
- **Never stored:** names, attendance numbers, PINs, states or results. This is checked in E2E, including that `localStorage`, `sessionStorage` and cookies are empty.
- **Signed requests:**
  - Every device request is signed with the contracts' IOK-KIOSK-V2 canonical text and a fresh single-use nonce.
  - The body is serialized once; the same bytes are hashed and sent.
  - A unit test verifies the signature against an independently rebuilt canonical text.
- **Heartbeat:**
  - Sent at start-up and every 5 minutes. It carries the app version `web-4.7a` and the client time.
  - The server time only corrects the clock in the header.
- **Refused devices:**
  - A revoked or unknown device shows "This device is not registered for attendance" with no PIN pad (AT3 (B)).
  - A suspended device shows the same screen. It keeps its key and recovers with "Check again" after it is resumed.
  - Only a device that is not registered offers to remove its key and set up again with a new code, which takes two taps.

## 4. Screens and states (FRONTEND-AND-UX §4.3)

| State                                                                                               | Behaviour                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not enrolled                                                                                        | Enrollment code form only (AT1 (B)). A refused code: "This code was not accepted"; throttling: "Too many attempts".                                                                                |
| PIN pad                                                                                             | Five-digit attendance number, then a six-digit PIN. The PIN is masked; its accessible name gives only the count of digits entered.                                                                 |
| Invalid number or PIN                                                                               | "Number or PIN not recognised.", the same message for every cause.                                                                                                                                 |
| Throttled                                                                                           | "Please wait a moment and try again.", with no count.                                                                                                                                              |
| Identity confirmation (P4-D9)                                                                       | "Is this you?" with the server's display name (P4-D10); "Yes, it's me" or "Not me".                                                                                                                |
| Not clocked in                                                                                      | Clock in. Also "Record a clock-out", marked for supervisor review (orphan clock-out, AT11).                                                                                                        |
| Clocked in                                                                                          | Clock out; Start break when the BREAK category is offered.                                                                                                                                         |
| On break                                                                                            | End break; Clock out (which closes the break).                                                                                                                                                     |
| Stale session                                                                                       | "Still clocked in since Tue 08:30": "Clock out now" within the maximum length, and "Start a new session" (reviewed).                                                                               |
| No longer eligible, session open                                                                    | Closing actions only (KIOSK-SECURITY §4.6).                                                                                                                                                        |
| Presence (PRESENCE category)                                                                        | The server's choices as large cards: label, congregation and start time. Choices outside the window are noted for review. An optional "Not listed" choice records unscheduled presence for review. |
| Sending                                                                                             | "Sending… please wait." No success is shown yet.                                                                                                                                                   |
| Success                                                                                             | Shown only after a parsed 2xx (AT62). Server message and server time, e.g. "Clocked in at 08:31". A replay shows "Already recorded at 08:31". Flagged presence shows "Recorded for review…".       |
| State changed (409 with `attendanceState`)                                                          | The actions screen with the server's current state and "Nothing new was recorded."                                                                                                                 |
| No answer after sending (timeout, network error, 5xx, unreadable answer)                            | "Not confirmed — please tap Try again." The retry resends the identical signed body (same idempotency key) with a fresh nonce, so a committed first attempt is replayed and never duplicated.      |
| Retry refused before the server's replay lookup (throttling, rate limit, device or routing refusal) | Stays "Not confirmed", with a note. It is never shown as "Not recorded", because the first attempt may have been recorded.                                                                         |
| Request never sent (no nonce, signing failure) or a definite refusal                                | "Not recorded" (P4-D8, AT84 (B)). Nothing is queued.                                                                                                                                               |
| Offline                                                                                             | A banner: "No connection. Attendance cannot be recorded until the connection returns."                                                                                                             |
| Inactivity                                                                                          | 15 s after the last touch: "Returning to start. Touch the screen to continue." At 20 s: back to the PIN pad, and the interaction token is ended.                                                   |
| After a confirmation                                                                                | Back to the PIN pad after 5 s, or immediately with "Done".                                                                                                                                         |

**Online only.** P4-D8 rules out an offline queue, and the API has no offline-capture endpoint. When the server cannot be reached the kiosk records nothing and says so. A missed punch is recovered as an audited manual event by a supervisor (Batch 4.3B API).

## 5. Layout and accessibility

**Layouts.**

- Portrait 800×1280 and landscape 1280×800, the CSS viewport of Samsung Galaxy Tab-class tablets.
- In landscape, actions and presence choices sit side by side.
- The main screens do not scroll; the E2E checks this in both orientations.
- A long presence list scrolls inside its own panel.

**Accessibility.**

- Touch targets are at least 64 px; body text is at least 20 px; headings are 32 px.
- Keypad keys are labelled ("digit 1"), and a hardware keyboard also works.
- Errors use `role="alert"`; confirmations and announcements use `role="status"`.
- Colour is never the only signal.
- Zoom is not disabled.
- There is no focusable content outside the kiosk app, so focus cannot leave it.

**Automated checks.** axe (WCAG 2.0/2.1/2.2 A and AA rules) is clean on:

- the enrollment screen;
- the PIN pad in portrait;
- the actions screen in portrait and landscape;
- the not-registered screen.

**Not covered.** Screen-reader and on-device checks on real tablets are manual and are not done in this batch.

## 6. Tests

| Suite             | Coverage                                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forward.spec.ts` | 8 kiosk-boundary cases plus the existing forwarder cases                                                                                                                                                         |
| `signing.spec.ts` | Non-extractable key; canonical text and signature verified; tamper detection; header shape; route guard; encodings                                                                                               |
| `client.spec.ts`  | Outcome classification: 2xx and replay; 4xx with state; 5xx, 502, unreadable and network error as "no answer"; timeout; nonce failure as "unreachable"; device refusal; end-interaction; enroll; signing failure |
| `actions.spec.ts` | Offered actions in every state; messages; retry finality; labels; time formatting; confirmation text                                                                                                             |
| `kiosk.e2e.ts`    | 12 browser tests against the real API, listed below                                                                                                                                                              |

The `kiosk.e2e.ts` cases cover:

- enrollment, including a wrong code, and storage contents;
- the generic message for a wrong PIN;
- clock in, break start and end, and clock out;
- "Not me";
- a lost answer followed by a throttled retry ("Not confirmed"), then a replay ("Already recorded", exactly one clock-out);
- unreachable ("Not recorded", nothing queued);
- the idle announcement and reset;
- forwarder-boundary probes;
- suspend and resume;
- revoke;
- axe checks and the no-scroll check in both orientations.

**Synthetic data only.**

- A synthetic Person with a generated attendance number and a PIN generated by the server at run time; no PIN is fixed in source.
- A test kiosk device.
- The published synthetic PIN pepper, which the API refuses in production.

**Fixture rows.** The attendance policy is inserted as fixture rows because the API accepts only policies that take effect from tomorrow (P4-D34).

- The rows pass through the database's own append-only insert guards; no guard is changed.
- The assignment binding and an ORGANIZATION default binding (needed for session rules, 4.3-Q3) stay in the disposable e2e database for the rest of the run.
- No other browser suite captures attendance or relies on there being no default.

## 7. Limitations and follow-ups

1. **Time zone.** Times are shown in the tablet's own time zone. Tablets must be set to the organization's time zone, `America/Toronto`; this is an MDM or setup item.
2. **Header.** The header shows "Attendance" and the time, not the device name: the device API does not return it.
3. **Slot labels.** `slotLabel` and `congregation` are configuration keys, shown as they are. Friendlier display names would need a contract change.
4. **"No scheduled duty" message.** The kiosk cannot show "Recorded. No scheduled duty was found" after a clock-in, because the capture response does not say whether a duty matched. The server's own message is shown instead.
5. **Device-key rotation.** There is no rotation from the tablet. An administrator re-enrolls a device whose key must change.
6. **Not yet done.** Manual checks on a real Samsung tablet, kiosk-mode MDM (pinning, no browser chrome, no zoom), and a manual screen-reader pass are all required before a pilot.
7. **Production prerequisites.** These are unchanged: the PIN pepper, F8, F3, retention (D24), egress IPs and the kiosk runbook. See ROADMAP §Production prerequisites.
