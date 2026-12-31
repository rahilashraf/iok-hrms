# Phase 4 — Kiosk Security

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).** **Batch 4.2 (2026-11-21) implements the kiosk device and PIN authentication parts; the implemented contract, deviations and residuals are in [BATCH-4.2-NOTES.md](BATCH-4.2-NOTES.md).**

> **Terminology (since 2026-12-25, EMPLOYEE-ID.md).** The kiosk "attendance number" is the Person's permanent **employee ID**: 5–10 digits, not all zeros, entered manually at profile creation, possibly sequential, and visible in the workforce directory. It is not a secret. At the kiosk the person types the employee ID on the keypad and presses **Next**, then the PIN (4 to 6 digits) and **Confirm** (labelled **OK** before the 2026-12-31 kiosk hotfix). Protection rests on the PIN together with the per-Person and per-(device, Person) lockouts and the per-device throttle (§4.4), never on the ID being hard to guess. Earlier sections keep the historical term "attendance number" where they record the original decision.

## Approved constraints

- Registered on-site kiosks only, for self-service punches.
- The PIN is not a web login and gives no profile access.
- PINs are hashed; devices are registered and revocable; rate limits apply.
- No PINs, device secrets or credentials are ever committed.
- Minors' data is protected.

Sources: DECISIONS, HRMS-SPEC §3 and §10, CLAUDE.md.

## 1. Trust model

A kiosk attendance action needs **all** of the following:

1. **A registered, active device:** a device credential, verified on every request (§2).
2. **On-site controls** as approved: a network allowlist in flag mode (§3, P4-D7).
3. **Employee identification and PIN verification** (§4), which yield a short-lived **interaction token** (§4.5).
4. **Attendance eligibility** of the Person (§4.6) and **authorization of the specific action** under the policy (ARCHITECTURE §6–7).

A public kiosk URL by itself authorizes nothing. The kiosk web app is served publicly, but every API call it makes requires the device credential.

## 2. Device lifecycle

### 2.1 Enrollment

```mermaid
sequenceDiagram
  participant Admin as Admin (kiosks.manage, MFA)
  participant API
  participant Tab as Tablet (kiosk app)
  Admin->>API: POST /attendance/kiosks {name, workLocationId, permittedActions}
  API-->>Admin: device (status PENDING_ENROLLMENT) + one-time enrollment code (shown once, TTL 15 min)
  Admin->>Tab: types the code on the tablet's enrollment screen (on premises)
  Tab->>Tab: generates a non-extractable key pair (P4-D6 option A)
  Tab->>API: POST /kiosk/enroll {code, publicKey, deviceInfo}
  API->>API: verify code hash, TTL and single use; bind publicKey; status ACTIVE
  API-->>Tab: deviceId, credentialVersion
```

**Enrollment rules:**

- **The code:** 10 characters from an unambiguous alphabet (about 50 bits). Stored as SHA-256 only. Single use; expires after 15 minutes.
- **Enrollment request limits** (review F14): `POST /kiosk/enroll` carries only the code, so a failed attempt cannot always be tied to one device record. Failed enrollments are therefore also limited per source IP (5 per 15 minutes) and globally (30 per hour, with a security notice), database-backed.
- **On failure:** a failed attempt cannot be tied to a device record, so a pending device is cancelled only on expiry or by an administrator; failures count toward the per-IP and global limits.
- **Who enrols:** only `kiosks.manage` (ORGANIZATION scope, restricted; approved), with MFA (existing rule for access beyond one's own data).
- **Device naming and location:** each device has a unique name, for example "School entrance tablet", and exactly one WorkLocation. Its **permitted actions** are a subset of CLOCK, BREAK and PRESENCE; a masjid-office tablet might be PRESENCE plus CLOCK.

### 2.2 Device credential (P4-D6)

| Option                  | Mechanism                                                                                                                                                                                                                                                                          | Strengths                                                                                                                                                                                                                                 | Limits                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Approved (P4-D6)** | WebCrypto ECDSA P-256 key pair generated in the browser with `extractable: false`, kept in IndexedDB. Every API request is signed over method, path, body hash, a single-use server-issued nonce (no timestamp window, review F14), and deviceId. The server holds the public key. | The private key cannot be exported by script; copying site data to another browser does not copy a usable key. Replay is defeated by the single-use nonce; device clock skew therefore never refuses a request. Rotation means re-keying. | A compromised, unlocked device can still be used in place. Some browser storage resets would require re-enrollment, which is acceptable. |
| B                       | A long random device secret (256-bit) in an HttpOnly, Secure, SameSite=Strict cookie scoped to `/api/kiosk`, with a server-side hash and rotation on use                                                                                                                           | Simple                                                                                                                                                                                                                                    | The cookie can be exported and replayed from another machine (for example via devtools or a backup). Weaker against cloning.             |
| C                       | MDM-managed client certificate (mutual TLS)                                                                                                                                                                                                                                        | Strong device binding                                                                                                                                                                                                                     | Railway's edge TLS termination makes mutual TLS impractical without extra infrastructure; operational burden                             |

**Operational controls** recommended with any option: Samsung tablets in a locked kiosk mode (Android screen pinning, or Samsung Knox / MDM kiosk mode if IOK has it), a dedicated browser profile, screen lock disabled only while pinned, and physical mounting.

### 2.3 Rotation, revocation, health and replacement

- **Rotation:** `kiosks.manage` triggers rotation. Under option A the device generates a new key and proves possession of the old one; `credential_version` increments, and the old key is refused immediately.
- **Revocation:** `REVOKED` status, effective immediately. Every capture transaction locks the device row `FOR SHARE` and checks its status, so a revocation that commits first refuses any later request (CONCURRENCY §4.7). A revoked device shows "This device is not registered" and offers nothing else.
- **Last seen and health:** every authenticated request updates `last_seen_at`, throttled to once a minute. A heartbeat every 5 minutes reports app version and clock skew. The management view shows devices not seen for more than 30 minutes (configurable).
- **Replacement:** revoke the old device, enrol the new one with the same location and name suffix. History keeps the old device id on old events.
- **Suspension:** `SUSPENDED` (temporary, for example during building works) refuses capture but keeps the key.

## 3. On-site enforcement (P4-D7)

| Control                                                                              | What it shows                             | Limitation                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device enrollment and possession (§2)                                                | The request comes from an enrolled tablet | A stolen tablet, or one taken home, still works until revoked                                                                                                                          |
| Network restriction: the API accepts kiosk calls only from IOK's public egress IP(s) | The tablet is on an IOK network           | IPs change with the ISP; Railway sees the client IP via the proxy chain (the existing trusted-proxy configuration must be honoured); does not prove the device is in a particular room |
| Browser geolocation                                                                  | Approximate position                      | Spoofable, inaccurate indoors, needs permission. **Not proposed as proof.**                                                                                                            |
| Wi-Fi SSID or BSSID                                                                  | —                                         | Not available to web apps                                                                                                                                                              |

**Approved (P4-D7 option b):**

- device possession (A) **plus** a per-location network allowlist in **flag** mode: requests from outside the list are accepted, with a `NETWORK_UNEXPECTED` device event, a security notice **and** a `NETWORK_UNEXPECTED` attendance exception on the captured event that blocks approval (review F7). Trade-off: flag mode never loses evidence but adds reviewer work for every off-network capture; refuse mode loses evidence that must then be entered manually (P4-D7);
- **refuse** mode is not enabled by any batch; moving to it requires separate Owner authorization;
- physical controls: mounting, kiosk mode, revoke on loss.

**No combination proves physical presence.** The design treats a kiosk event as "captured on an enrolled IOK device", nothing more.

## 4. Employee PINs

### 4.1 Identification (P4-D3)

| Option                  | Flow                                                                                                                                  | Assessment                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Approved (P4-D3)** | Attendance number (non-secret, 4–6 digits, unique, assigned per Person; since ID-1 the employee ID, 5–10 digits), then PIN (6 digits) | Lockout is per (device, Person) and then per Person (§4.4), and does not need PIN uniqueness. PINs may repeat across people, so setting a PIN never reveals that it is taken. Guessing must target one number at a time. |
| B                       | PIN only (unique 6–8 digit PIN identifies the Person)                                                                                 | Fast, but every guess is tried against everyone: with 400 people and 6 digits, about 1 in 2,500 random guesses succeeds. Enforcing uniqueness leaks other people's PINs at creation. **Not recommended.**                |
| C                       | Choose name from a list, then PIN                                                                                                     | Exposes the workforce directory on a public device. **Rejected** (privacy).                                                                                                                                              |
| D                       | Badge or NFC card plus PIN                                                                                                            | Stronger and faster; needs hardware and card issuance. Possible later.                                                                                                                                                   |

### 4.2 Issuance and reset (P4-D4)

- **Approved (P4-D4 option c):** a user with `attendance.manage_pins` covering **every** current assignment of the Person, or ORGANIZATION scope, issues a **random** 6-digit PIN (review F15). The PIN unlocks kiosk actions for all of the Person's programs, so a single-program manager cannot issue it for a multi-program Person (P4-D4, P4-D5 as corrected). It is shown once on screen to be handed over privately, and is never emailed or logged.
- **Self-service:** Persons with a linked web account and MFA may also set or reset their own PIN in My Attendance. **Step-up** (review F15): the request carries the current password and a fresh TOTP code, verified server-side in the same request; a session alone is not enough.
- **Rules:**
  - no PIN equal to the attendance number (since ID-1: no PIN that contains the employee ID or is contained in it), or with a trivial pattern (000000, 123456, repeated or sequential digits);
  - optionally, a forced change at first kiosk use is **not** proposed, because kiosk PIN change flows lengthen queues.
- **Reset:** issuing a new PIN invalidates the old one immediately (`pin_version`) and clears the Person's lockout.

### 4.2a Owner-chosen custom PINs (Owner decision 2026-12-30)

Added before go-live at the Owner's request. Everything in §4.2 still applies; this adds one option.

- **Lengths:** a kiosk PIN is **4, 5 or 6 digits**, kept as text, so leading zeros count (`0482` and `482` are different, and `482` is invalid). The kiosk pad accepts 4 to 6 digits and waits for **Confirm**: it never submits on its own, so a 4-digit prefix of a longer PIN is never sent by accident.
- **Who:** only an **Owner** (the built-in Owner role, organization-wide) may enter a PIN of their choice for someone else. The API enforces this. Everyone else with `attendance.manage_pins`, including organization-wide PIN administrators, can still only issue the random PIN. A refusal is `403 FORBIDDEN`, audited as `access.denied` with `{where: "custom_kiosk_pin"}`. The self-administration rule (§0r item 1) applies to the Owner too.
- **Random PINs are unchanged:** still 6 digits, shown once. Self-set PINs (`/me/attendance/pin`) also stay 6 digits.
- **Entry:** the PIN is typed twice, and a mismatch is refused (`customPinConfirmation`). The §4.2 trivial-PIN rules apply at every length: one repeated digit, a run of consecutive digits, and no PIN that contains the employee ID or is contained in it. With 4 digits the last rule refuses more PINs, which is intended. A reason that contains the PIN is refused, because the reason is kept in the audit log.
- **Never readable:** the custom PIN is never returned (`{pin: null, custom: true}`), logged or audited. The audit event `attendance.pin.issued` records only `{issuance: "CUSTOM" | "GENERATED"}`, never the PIN, its length or any digest. Validation messages never echo it.
- **Idempotency records:** the idempotency record stores a SHA-256 of the request, and an unkeyed hash of a body containing a 4-digit PIN could be reversed in 10⁴ tries. So the PIN is first replaced by an HMAC keyed with the PIN pepper. A replay is still `409 REPLAY_NOT_ALLOWED`, and the same key with a different PIN is `409 CONFLICT`.
- **Replacement:** setting a custom PIN works like any reset. The previous PIN, random or custom, stops working at once (`pin_version` + 1). Lockouts are cleared, open kiosk interactions end, a suspension is kept, and the employee ID never changes. No identity is recreated. Existing 6-digit PINs keep working until they are replaced: the hash input for a 6-digit PIN is byte-for-byte unchanged.
- **No schema change:** the database stores only the Argon2id hash, with no length constraint. `pin_set_method` stays `ADMIN_ISSUED` for both kinds; the audit event tells them apart.

**Reusing physical door codes: not recommended.**

The system cannot detect a reused code, and does not import, integrate with or compare against any door system. The Owner should avoid reusing a door, alarm, gate, phone or bank code as a kiosk PIN, because:

- a door code is usually shared by many people and seldom changed, so it no longer identifies one Person: anyone who knows it can clock in or out as that Person;
- it is often written down, given to contractors or visitors, or seen over a shoulder at the door, so it is much less secret than a personal PIN;
- one disclosure then compromises two systems, and changing the door code would not change the kiosk PIN (or the reverse);
- after someone leaves, the door code may be retired on a different schedule than their kiosk access.

If an employee asks for a familiar number, prefer 6 digits, or at least a code used nowhere else. Change the PIN at once if it may have been disclosed.

### 4.3 Storage and verification

- **Hash:** `argon2id(pepper ‖ personId ‖ PIN)`, using the existing Argon2id parameters, with a 32-byte random **pepper** held in the environment (never in the database). This defeats offline guessing of the roughly 10⁶ PIN space from a database leak alone.
- **Pepper rotation:** dual peppers with a version on each hash.
- **Verification:**
  - look up the Person by attendance number (the employee ID, exactly as typed);
  - if the number is unknown, run `verifyDummy` for timing parity;
  - verify the hash and compare in constant time.
- **Never stored or logged in plaintext:** PIN values are redacted in logs (the existing redaction rules already cover `pin` and `kioskPin`).

### 4.4 Brute force, enumeration and lockout (P4-D5)

The state is **database-backed** (a `kiosk_auth_attempts` table plus per-Person counters), not in-memory, so it survives restarts and multiple instances.

| Control           | Approved default (P4-D5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per Person        | 5 consecutive failures **on one device** lock that Person on that device for 15 minutes, doubling for each earlier lock on that device within 24 h up to 24 h (§4.4a); a successful identification on any device lifts these device locks but not the escalation. 10 failures across **at least 3 distinct devices** within 24 h lock the Person on every device, doubling up to 4 h (review F15). **25 failures within 30 days on any devices** lock the Person on every device until an administrator unlocks or resets the PIN, with a notice at the 10th (§4.4a). An alert goes to administrators on every Person-wide lock and after the second device lock in a day. Attempts made while locked are refused without verification and count only toward the device throttle, so they neither extend the lock nor accumulate. |
| Per device        | 20 failures in 10 minutes throttle the device to one attempt per 10 seconds, plus a security notice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Organization-wide | More than 100 failures per hour across devices raises a security notice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Unknown number    | Counts toward the device limit only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**§4.4a Short-PIN hardening (Owner decision 2026-12-30, custom PINs; revised after independent review).**

The Person-wide lock needs failures on at least three devices, and IOK runs one or two kiosks, so in practice the only limit was the device lock: 5 guesses per 15 minutes, about 480 a day. That is negligible against 10⁶ six-digit PINs (about 0.05% a day), but it would find a 4-digit PIN (10⁴) within about 10 days. Three rules are added. None needs a schema change, and none depends on the PIN length (no length is stored), so they apply to every PIN.

1. **Escalating device locks.** Each earlier lock of the same Person on the same device within 24 hours doubles the next lock: 15 min, 30 min, 1 h, 2 h, 4 h, 8 h, 16 h, then at most 24 h. Only a **PIN reset or an administrator unlock** restarts the escalation (`failure_epoch_at`). A successful identification does not, and neither does a Person-wide lock (review F1, F2): otherwise the real Person's daily clock-in would hand an attacker a fresh 15-minute lock every day.
2. **A success lifts the Person's device locks everywhere** (review F3). Locks and consecutive counts on every device end when the Person identifies correctly on any device, so an attacker at the main tablet cannot keep a Person off it for up to 24 hours while they still identify on the other. The escalation history and the cumulative count are kept.
3. **A device-independent cumulative limit** (review F2, A1). **25 wrong PINs within 30 days**, on any devices and from any networks, counted since the last PIN reset or administrator unlock, lock the Person on **every** device until an administrator unlocks or resets the PIN (bounded at 30 days). Successful identifications do not restart this count. The lock is a `PERSON_LOCKED` security event with `{cumulativeLimit: true}`, which notifies organization-wide PIN administrators. The **10th** wrong PIN in the window raises a `PERSON_REPEATED_DEVICE_LOCKS` notice with `{wrongPins: 10, windowDays: 30}`. It is skipped when a repeated-attempts notice for the Person was already raised in the last 24 hours, for example by a second device lock at the same failure. Without it, an attacker who guessed only a few times between the real Person's clock-ins would stay below every lock and never be noticed. A 7-day window was rejected in review for the same reason: it allowed about 24 silent guesses a week.

The existing rules stay: 10 failures across at least 3 devices in 24 h lock the Person everywhere (that count still restarts at a success or after the lock); the device throttle; the organization-wide notice. A genuine Person who mistypes a few times a week is never escalated and never reaches the cumulative limit.

**Guessing budget (worst case).** An attacker who knows the employee ID guesses without pause, at one or two kiosks, and is never challenged. The real Person keeps identifying normally. The cumulative limit dominates: at most 24 guesses in any 30 days without a lock, with a notice to administrators at the 10th, and the 25th locks the Person until an administrator acts or 30 days pass. One kiosk reaches 25 in about 4 hours (locks of 15, 30, 60 and 120 minutes after guesses 5, 10, 15 and 20). Two kiosks do not help, and neither do the victim's successes. "Unlocked weekly" means an administrator unlocks **without** changing the PIN after each lock; a PIN reset restarts the count and makes the earlier guesses worthless.

| PIN length | 1 day   | 30 days | 1 year, never unlocked | 1 year, unlocked weekly |
| ---------- | ------- | ------- | ---------------------- | ----------------------- |
| 4 digits   | 0.25%   | 0.25%   | 3.0%                   | 13%                     |
| 5 digits   | 0.025%  | 0.025%  | 0.3%                   | 1.3%                    |
| 6 digits   | 0.0025% | 0.0025% | 0.03%                  | 0.13%                   |

"Never unlocked" is 25 guesses per lock cycle of about 30 days, so about 12 cycles (300 guesses) a year. A silent attacker who stays below the limit gets at most 24 per 30 days, the same order, and is announced at the 10th. Before these rules, a 4-digit PIN would have been found with certainty within 30 days. The first two designs were also weaker: escalation counted since the last success allowed about 70 guesses a day with two kiosks (about 20% a month), and a 7-day window allowed about 1,250 silent guesses a year (about 12%). Each guess also needs physical presence at an enrolled kiosk on the IOK network.

**Residual risk and operating rule.** Treat a repeated-attempts notice as a possible guessing attempt: ask the Person whether they mistyped. After a cumulative-limit lock, **reset the PIN** (random, or a new custom PIN) rather than only unlocking. Find out who was at the kiosk. Unlocking without a reset gives the same attacker another 25 guesses. With 4 digits, a persistent insider who is never challenged and whose victim is always unlocked has a real chance over a year (about 13%). The Owner accepts this by choosing 4 digits; prefer 6. Changing devices does not help an attacker: escalation is per device, but the cumulative limit counts every device. Changing networks does not help either: no limit is keyed on the source address, which is a diagnostic flag only.

**Availability trade-off (accepted by the Owner on 2026-12-30, including deliberate lockouts affecting multiple employees; all controls below retained).** The cumulative limit deliberately relaxes review F15's property that a stranger at one tablet can lock a Person only on that tablet.

- **One colleague:** anyone who knows a colleague's employee ID can, in about 4 hours of wrong PINs at one kiosk, lock that colleague on every kiosk until an administrator acts.
- **Many colleagues** (review A2): after its throttle, a kiosk still accepts one attempt every 10 seconds (about 360 an hour). Interleaving victims, one person left alone with a kiosk overnight could lock roughly 50 employees with known or sequential IDs; two kiosks, about twice that.
- **Mitigations:**
  - every lock notifies administrators at once, and the organization-wide notice (more than 100 failures an hour) fires within the first hour of a mass attempt;
  - nothing is silent; a PIN manager can unlock or reset each Person in seconds;
  - supervisors can record attendance manually meanwhile.
- **Response:** if many Persons are locked from one kiosk, unplug or physically secure that tablet, review who had access, then unlock the affected Persons (or reset their PINs if the attempts may have been guesses).
- **The alternative** is no cumulative limit, which leaves about 20% a month of guessing success for 4-digit PINs.

A correct PIN from a Person who is no longer eligible (recorded as `INELIGIBLE`) still lifts their device locks, but does not restart the 3-device count: only `SUCCESS` attempts do (review A4). This is slightly stricter than before.

**Pepper rotation and retries** (review F7). The idempotency record of a custom-PIN request stores an HMAC keyed with the **current** PIN pepper. If the pepper is rotated between a request and its retry, the retry no longer matches the stored hash and is refused as `409 CONFLICT` instead of `409 REPLAY_NOT_ALLOWED`. Either way, nothing is applied twice and the PIN is never echoed. The administrator checks the identity's "PIN set" time to see whether the first request took effect. Rotate the pepper only when no PIN issuance is in progress.

The offline view is unchanged: with the database and the **pepper**, a 4-digit PIN falls quickly. Without the pepper (it is held only in the environment), the stored hashes and the idempotency records give nothing to guess against.

**Targeted-lockout abuse** (P4-D5 condition): someone who knows a colleague's employee ID (which is visible in the directory and may be sequential) can, with a few failures at one tablet, only lock that colleague on that tablet, and the colleague's next correct PIN on another tablet lifts it. A Person-wide lock needs failures on at least three devices, or 25 failures in 30 days (see the availability trade-off above). Both raise an administrator alert, and a PIN manager can unlock with a reason. AT81 verifies this.

**Enumeration resistance:**

- unknown number, wrong PIN and locked Person all return the **same** response, `401 KIOSK_IDENTIFICATION_FAILED` with the text "Number or PIN not recognised", in the same time;
- a locked Person is told nothing different at the kiosk; lockouts are visible only to administrators;
- the `kiosk_auth_attempts` rows store the device, an **HMAC** of the attendance number keyed with the pepper (review F21; a plain hash of a 4–6 digit number is trivially reversible), the outcome and the time, never the PIN.

### 4.5 The interaction token

- After a successful PIN, the API returns an opaque **interaction token**:
  - 256-bit random, stored hashed;
  - bound to (device, Person, pin_version, credential_version);
  - **rule** (review F14): valid for up to **3 committed actions within 60 seconds** of issue (for example "end break" then "confirm Dhuhr"), whichever limit comes first. "End interaction" or the idle reset revokes it early.
- **Check order:** device signature and nonce, then the idempotency replay lookup, then the token (CONCURRENCY §5). A replayed request returns its stored result without consuming the token.
- It authorizes **only** the kiosk action endpoints for that Person on that device.
- **It is not a session:** no cookie, no `/me` access, no profile, no schedule beyond the Person's eligible kiosk actions, and no web route accepts it (AT41).
- **Revocation:** a PIN reset or device revocation invalidates outstanding tokens through the bound versions.

### 4.6 Eligibility and revocation when access changes

- A PIN works only while the Person has at least one **current** ACTIVE assignment whose resolved policy allows KIOSK recording. This needs no separate "effective dates"; it is part of the approved architecture baseline, but no decision addresses HRMS-SPEC's credential "effectiveDates" explicitly, so it is listed for Owner confirmation as **P4-O1** (OPEN-DECISIONS §1a; REQUIREMENTS N4).
- **An open session can always be closed** (review F21): if eligibility lapses while a session is OPEN (for example the assignment ended at midnight), the Person can still identify to clock out or end a break of that session. No other action is offered.
- **When eligibility ends**, PIN verification fails with the same generic response, and the administrator view shows "not eligible". Causes: an engagement or assignment ends, the Person becomes inactive or merged, or the policy changes to NONE or manual-only.

### 4.7 Safeguarding and kiosks (P4-D10)

- The kiosk never displays age, protection status or reasons.
- **Identity confirmation display:**
  - approved (P4-D10): preferred first name plus last-name initial;
  - for age-protected Persons: **first name only** (approved, P4-D10);
  - never a photo (P9 excludes photos).
- **Safeguarding-based kiosk restrictions:** a requirement such as "this Person may not use the school-entrance kiosk" would be expressed as device permitted-actions plus assignment policy (`recording_methods` without KIOSK). The kiosk then simply shows no actions for that Person, with no reason on screen; the reason lives only in administration.
- Safeguarding **enforcement** (Phase 3 eligibility) stays inactive, and Phase 4 does not activate it.

## 5. Kiosk privacy

The kiosk shows only:

- the identity confirmation (§4.7);
- that Person's current attendance state and permitted actions;
- for PRESENCE, the eligible occurrences (label, slot, time). **Batch 4.4:** only the identified Person's own published PRESENCE responsibilities of today and yesterday whose window has opened, unconfirmed; slot series and congregation keys, never another Person, program name or reason; a refusal of a requested occurrence is the same `409 OCCURRENCE_NOT_ELIGIBLE` whatever the cause.

It **never** shows:

- other people, directories or lists;
- schedules beyond those choices;
- history, totals, exceptions, compensation, documents or protected details.

**Clearing:**

- the screen resets to the PIN pad after every confirmation (5 seconds) and after 20 seconds of inactivity;
- in-memory state is cleared, and nothing personal is written to local storage;
- error messages are generic.

## 6. Threat model

| Threat                                     | Controls                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PIN guessing                               | Number plus PIN; per-Person lockout; per-device throttle; peppered Argon2id; generic errors (§4)                                                                                                                                                                                                            |
| Shared PINs (buddy punching)               | PINs are personal and the employee ID is needed; identity confirmation shows the name (P4-D9); audit per device; periodic review of anomalies (two people with consecutive punches always from the same device, and so on). Not fully preventable without biometrics, which are **out of scope** (privacy). |
| Employee impersonation                     | As above; correction trail; the employee sees their own punches in My Attendance                                                                                                                                                                                                                            |
| Kiosk impersonation (a fake client)        | Device signature (§2.2); the public URL is useless without a key                                                                                                                                                                                                                                            |
| Stolen or cloned device credential         | Non-extractable key (option A); revocation; network allowlist; last-seen anomalies                                                                                                                                                                                                                          |
| Unauthorized remote attendance (from home) | Device possession; network allowlist (P4-D7); `NETWORK_UNEXPECTED` flag                                                                                                                                                                                                                                     |
| Replay of a captured request               | Signed single-use server nonce; idempotency keys; interaction tokens (≤ 3 actions within 60 s)                                                                                                                                                                                                              |
| Duplicate submissions                      | Device-scoped idempotency (24 h replay); session state machine                                                                                                                                                                                                                                              |
| Concurrent clock-in on two kiosks          | Person lock; one-open-session index (CONCURRENCY §4.1)                                                                                                                                                                                                                                                      |
| Device revocation race                     | Device row `FOR SHARE` in capture versus `FOR UPDATE` in revocation                                                                                                                                                                                                                                         |
| Cross-program leakage                      | Program-scoped reads; multi-program details hidden (PERMISSIONS §3)                                                                                                                                                                                                                                         |
| Minor whereabouts                          | Attendance about protected Persons gated by `workforce.read_minors`; minimal kiosk display; no location history exposed to unscoped users; device locations visible only to `kiosks.manage`                                                                                                                 |
| Manual correction abuse                    | Reason required; author cannot approve; audit; reports of corrections per actor; reopen restricted                                                                                                                                                                                                          |
| Self-approval                              | API rule plus test; Person–User link checked                                                                                                                                                                                                                                                                |
| Timestamp manipulation                     | Server time only; client time stored as untrusted; manual times bounded (past, within the assignment)                                                                                                                                                                                                       |
| Approval races                             | Approval bound to the derivation hash under the Person lock                                                                                                                                                                                                                                                 |
| Denial of service                          | Global per-IP limit (existing); per-device throttle; Argon2 cost bounded per device; kiosk endpoints limited to enrolled devices before any hashing (the device signature is checked first)                                                                                                                 |
| Public kiosk privacy                       | §5                                                                                                                                                                                                                                                                                                          |
| Lost tablet                                | Revoke; the key is useless elsewhere (option A); no personal data stored on the device                                                                                                                                                                                                                      |

## 7. Audit and security log

- **Audit events**, new DEVICE actor type:
  - device lifecycle: created, enrolled, rotated, suspended, revoked;
  - PIN issued or reset (never the value);
  - lockouts;
  - every manual event, correction, approval, reopen and recalculation.
- **Kiosk actions** are evidence in `attendance_events`, with `device_id`. Successful identifications are audited at the event, not separately.
- **Kiosk security log** (`kiosk_auth_attempts`): failures, throttles and revoked-device attempts. Retention per P4-D24.

## 8. Batch 4.2 implementation (2026-11-21)

Implemented as designed above, with the Owner decisions 4.2-Q1 to 4.2-Q4 (OPEN-DECISIONS §0d). Differences and clarifications, all narrowing:

- **§2.1 Enrollment:** failed enrollments never cancel a device (F14); per-IP 5 / 15 min and global 30 / h, database-backed (`kiosk_auth_attempts` `ENROLLMENT_FAILED`), with `ENROLLMENT_IP_LIMIT` / `ENROLLMENT_GLOBAL_LIMIT` security events and notices.
- **§2.3 Rotation (4.2-Q1):** `re-enroll` on an ACTIVE device issues a one-time rotation code; `POST /kiosk/rotate` is signed by the current key with a nonce and carries the new key plus a proof signed by it; `credential_version` + 1 atomically; old key, nonces and tokens invalid; device id kept. **Lost key:** revoke and register a new device; there is no code-only replacement.
- **§2.2 Signed text (V2 after the closeout):** `IOK-KIOSK-V2`, method, route, SHA-256 of the raw body, nonce (empty only for `GET /kiosk/nonce`), SHA-256 of the `X-Kiosk-Interaction` token (empty when absent), device id, credential version (BATCH-4.2-NOTES §3.3). Query strings are refused. A body must be JSON captured as raw bytes (every byte signed); routes that take no body refuse one; both refusals happen before a nonce is consumed. `GET /kiosk/nonce` is the bounded bootstrap (≤ 10 outstanding per device; denial-of-service residual R-4.2-4).
- **§3 Network:** per-location allowlist only, flag mode only; no allowlist means no flag. The attendance exception on captures is Batch 4.3.
- **§4.1 Attendance number (4.2-Q4):** five digits (within the approved 4–6), random from a CSPRNG or chosen by an administrator, unique, never reused (including by the same Person), changes need a reason and invalidate tokens.
  - **Superseded 2026-12-25 (ID-1 to ID-5, EMPLOYEE-ID.md):** the attendance number is the permanent employee ID: 5 to 10 digits, not all zeros, entered manually at profile creation (no random generation), zero-equivalent IDs refused, never reused, corrected only by an Owner with a reason (tokens invalidated, PIN kept). The kiosk still looks up the exact value typed; the HMAC in `kiosk_auth_attempts` covers the longer values unchanged.
    - **What changes for guessing:** IDs are now entered manually, so they may be sequential or otherwise predictable, and they are shown in the workforce directory to anyone who can read it. The ID is therefore treated as public: it was never a secret (option A above).
    - **What protection rests on:** the 6-digit PIN, the per-(device, Person) and per-Person lockouts (§4.4), the per-device throttle, the peppered Argon2id hash, and generic refusals. None of these depend on the ID being hard to guess.
- **§4.3 Hash input:** the ASCII string `pepperHex ‖ personId ‖ pin` (a byte-exact form of the approved input; the Argon2 binding does not accept arbitrary binary input reliably).
- **§4.4 Locked or suspended identities:** no real verification; a dummy Argon2 run; the attempt counts toward the device throttle only. The organization threshold and repeated device locks raise notices.
- **§4.2 PIN administration (4.2-Q3):** issue, suspend, restore and unlock share one boundary; reset and unlock never lift a suspension; self-set cannot restore.
- **Signed text V2 (closeout, OPEN-DECISIONS §0e):** a line with the SHA-256 of `X-Kiosk-Interaction` (empty when absent) binds the interaction token to the device signature. Routes that act on a token require the header and use only the verified value; all other routes refuse it. Batch 4.3 capture routes must use the same convention and sign their idempotency parameters. **Done in Batch 4.3A:** `POST /kiosk/actions` authenticates with the interaction-bound V2 text and carries `idempotencyKey` in the signed JSON body; an `Idempotency-Key` header on any kiosk route is refused (4.3-Q2).
- **Retention (closeout):** security events 365 days (proposed; final privacy and retention-policy approval pending), authentication attempts 90 days; no automatic deletion yet.
- **§7 Security log:** plus the append-only `kiosk_security_events` and notices through the Phase 3.5 notification centre (4.2-Q2). Retention: BATCH-4.2-NOTES §7.
