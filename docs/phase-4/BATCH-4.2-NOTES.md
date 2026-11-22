# Phase 4, Batch 4.2 — Registered Kiosks and PIN Authentication: Notes

**Authorized:** 2026-11-21, with Owner decisions 4.2-Q1 to 4.2-Q4 (all Option A) and the approved technical reconciliations (OPEN-DECISIONS §0d).
**Baseline:** `main` `39340b8127e4bdf2f1b17f5686755c5ec96cbb54` (tree `bb08878ac0d1c3d6577627ef06e03d4ff6cbb75f`; rahilashraf/iok-hrms#42 merged).
**Branch:** `feature/phase-4-batch-4.2-kiosk-authentication`.
**Verification:** BATCH-4.2-LOCAL-VERIFICATION.md. **Reviews:** BATCH-4.2-SECURITY-REVIEW.md.

## 1. Scope

**Delivered (backend only):**

- registered kiosk devices: creation with a one-time enrollment code, enrollment, suspension, resumption, revocation, **key rotation** (4.2-Q1), and replacement after a lost key;
- ECDSA P-256 request signing with single-use server nonces on every device route;
- per-location network allowlist in **flag** mode only (P4-D7);
- device health (last seen, app version, clock skew; offline threshold);
- attendance numbers (4.2-Q4), peppered Argon2id PINs, issuance, self-set with step-up, unlock, suspension and restoration (4.2-Q3);
- database-backed lockout: per (device, Person), Person-wide, device throttle, organization threshold (P4-D5);
- `POST /kiosk/identify` with generic failures, eligibility (P4-O1), the display name (P4-D10), and an **interaction token** (60 s, 3 actions);
- an append-only security event log and security notices through the Phase 3.5 notification centre (4.2-Q2);
- the DEVICE audit actor foreign key (staged in 4.1, completed here).

**Not delivered (restrictions unchanged):** clock-in/out, timed sessions and breaks, responsibility (Salah) check-ins, `POST /kiosk/actions`, allocations, approvals, the kiosk frontend (4.7), web administration screens, the Next.js forwarder for kiosk routes (4.7), refuse network mode, safeguarding activation, deployment, production migrations, real devices or PINs. **Batch 4.3 has not been started.**

## 2. Lifecycle vocabulary (4.2-Q1)

| Term                  | Trigger                                                        | What happens                                                                                                                                                                                                                                   | Device identity |
| --------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **Enrollment**        | `POST /attendance/kiosks` (or `re-enroll` on a PENDING device) | One-time 10-character code (15 min). The tablet generates a non-extractable key and calls `POST /kiosk/enroll`. Status PENDING_ENROLLMENT → ACTIVE, credential version 1.                                                                      | New             |
| **Rotation**          | `re-enroll` on an ACTIVE device                                | One-time rotation code (15 min). The tablet calls `POST /kiosk/rotate`, **signed with its current key and a nonce**, carrying the code, the new public key and a proof signed by the new key. Version + 1; old key, nonces and tokens invalid. | Kept            |
| **Replacement**       | Administrator                                                  | Revoke the old device (terminal), create a new device for the new tablet. History keeps the old device id.                                                                                                                                     | New             |
| **Lost-key recovery** | Key lost (storage cleared, tablet wiped or lost)               | Same as replacement. **There is no code-only replacement**: a rotation code alone, without the old key, never re-keys a device.                                                                                                                | New             |

`re-enroll` on a SUSPENDED or REVOKED device returns `409 CONFLICT`.

## 3. Implemented contracts

### 3.1 Web (session, `kiosks.manage` ORGANIZATION; MFA by the existing rule)

| Route                                                       | Notes                                                                                                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /attendance/kiosks`                                   | Idempotency-Key, **no-store replay** (`409 REPLAY_NOT_ALLOWED`); `201 {device, enrollmentCode, enrollmentExpiresAt}`; `Cache-Control: no-store`; REFUSE → `400 NETWORK_MODE_NOT_AUTHORIZED` |
| `GET /attendance/kiosks`, `GET /attendance/kiosks/:id`      | Health `ONLINE`/`STALE`/`NEVER_SEEN` (threshold `KIOSK_OFFLINE_AFTER_MINUTES`, default 30); no key material, no code hashes                                                                 |
| `PATCH /attendance/kiosks/:id`                              | Optimistic `version`; REFUSE refused                                                                                                                                                        |
| `POST /attendance/kiosks/:id/suspend` / `resume` / `revoke` | `{version, reason}`; suspension ends interactions (tokens deleted); revocation also deletes nonces; REVOKED is terminal                                                                     |
| `POST /attendance/kiosks/:id/re-enroll`                     | `{version, reason}` → `{enrollmentCode, expiresAt, purpose: ENROLLMENT/ROTATION, device}`; no-store                                                                                         |
| `GET` / `PUT /attendance/kiosk-networks/:workLocationId`    | Up to 20 CIDRs; host bits masked; stored as `inet`                                                                                                                                          |

### 3.2 PIN and identity administration (`attendance.manage_pins`, 4.2-Q3)

| Route                                           | Notes                                                                                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /attendance/identities?personId=`          | Read: coverage of one open assignment (or ORGANIZATION). Number, PIN set, method, suspended, locked until, device locks, eligibility. Never a hash. |
| `POST /attendance/identities/:personId/number`  | `{reason, attendanceNumber?}`: random (CSPRNG) or chosen; retires the previous number; invalidates tokens                                           |
| `POST /attendance/identities/:personId/pin`     | `{reason}` → `{pin}` once, no-store replay; new `pin_version`; clears lockouts; **does not lift a suspension**                                      |
| `POST /attendance/identities/:personId/unlock`  | `{reason}`; clears device and Person-wide locks; **does not lift a suspension**                                                                     |
| `POST /attendance/identities/:personId/suspend` | `{reason}`; invalidates tokens                                                                                                                      |
| `POST /attendance/identities/:personId/restore` | `{reason}`; lifts a suspension only                                                                                                                 |
| `POST /me/attendance/pin`                       | SELF; `{currentPassword, totpCode, newPin}`; step-up in the same request; cannot restore a suspension                                               |

Every management route (everything but the read) needs `attendance.manage_pins` covering **every** open assignment of the Person, or ORGANIZATION scope; a Person with no open assignment needs ORGANIZATION scope. Age-protected Persons additionally need `workforce.read_minors` coverage (otherwise `404`, as for every protected read). A reason is required and audited.

### 3.3 Device routes (`/api/v1/kiosk/**`, device-signed, no cookie, no CSRF)

| Route                         | Nonce | Notes                                                                                                                                                                                                                                     |
| ----------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /kiosk/enroll`          | —     | Code only. `401 ENROLLMENT_INVALID` (generic); `429 KIOSK_THROTTLED` per IP (5 / 15 min) and globally (30 / h)                                                                                                                            |
| `GET /kiosk/nonce`            | No    | Signed bootstrap (empty nonce field in the signed text); ≤ 10 outstanding per device, otherwise `429` (never evicts)                                                                                                                      |
| `POST /kiosk/rotate`          | Yes   | `{code, publicKey, proof}`; `401 ROTATION_INVALID` (generic)                                                                                                                                                                              |
| `POST /kiosk/heartbeat`       | Yes   | Accepted while SUSPENDED (status reported)                                                                                                                                                                                                |
| `POST /kiosk/identify`        | Yes   | `{attendanceNumber, pin}` → `{interactionToken, expiresAt, displayName, state: {session: NONE, break: NONE}, actions[]}`; every failure `401 KIOSK_IDENTIFICATION_FAILED`; `429 KIOSK_THROTTLED`; suspended device `403 DEVICE_SUSPENDED` |
| `POST /kiosk/end-interaction` | Yes   | `X-Kiosk-Interaction` required and **signed** (line 6); no body (`400` if any); `204`, idempotent (an unknown or already-ended token is a no-op); only this device's token is removed                                                     |

**Signed text** (`kioskSigningInput`, contracts):

```
IOK-KIOSK-V2\n{METHOD}\n{/api/v1/route}\n{sha256hex(raw body)}\n{nonce or ''}\n{sha256hex(interaction token) or ''}\n{deviceId}\n{credentialVersion}
```

**Closeout correction (V2).** Line 6 binds the interaction token: the lowercase hex SHA-256 of the exact ASCII value of `X-Kiosk-Interaction`, or the empty string when the request carries none. Version 1 had no such line, so `X-Kiosk-Interaction` on `POST /kiosk/end-interaction` was unsigned; the version tag changed so a V1 signature can never verify as V2 (no V1 device exists). Rules:

- A route that takes a token (`end-interaction` now; every Batch 4.3 capture route) requires the header, exactly one value of the token format (43 base64url characters); the server verifies the signature over its digest and hands the handler **that** verified value, never a re-read.
- Every other route refuses the header, signed or not.
- There is one representation only: a repeated or malformed header, or a body on `end-interaction`, is refused. Body schemas are strict, so no route accepts a token field.
- **Every body byte is signed** (closeout review M1): a body is accepted only as JSON whose raw bytes the kiosk parser captured and hashed; a body of any other content type, or any body (any length or transfer coding) on a route that takes none (`GET /kiosk/nonce`, `POST /kiosk/end-interaction`), is refused with `400` before the database, so no nonce is consumed.
- Refusals happen before the nonce is consumed (the nonce is consumed only after the signature verifies), so a tampered copy of a captured request cannot burn its nonce.
- The token is never logged (request logging records no headers; `x-kiosk-interaction` is also on the redaction list) and is stored only as a hash.

The server rebuilds the text from its **own route constant** and the **raw body bytes** captured before JSON parsing; any query string is refused (`400`), so no unsigned parameter reaches a handler. Headers: `x-kiosk-device`, `x-kiosk-credential-version`, `x-kiosk-nonce`, `x-kiosk-signature` (IEEE P1363, base64url), `x-kiosk-interaction`. All authentication failures return `401 DEVICE_NOT_REGISTERED`.

**Rotation proof** (unchanged by V2): `IOK-KIOSK-V1-ROTATE\n{deviceId}\n{newVersion}\n{sha256hex(newSpki)}`, signed by the new key; the request itself is signed by the old key.

## 4. Security parameters (unchanged from the approved design unless noted)

| Item                     | Value                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Enrollment/rotation code | 10 symbols from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (50 bits), SHA-256 with a purpose prefix, single use, 15 min                            |
| Device key               | ECDSA P-256 SPKI (91 bytes, canonical re-encoding checked); unique among live devices                                                      |
| Nonce                    | 32 bytes; stored as SHA-256; 5 min; bound to credential version; consumed by atomic `DELETE … RETURNING` only after the signature verifies |
| PIN                      | 6 digits; trivial patterns refused (all one digit, ascending/descending runs, containing the attendance number)                            |
| PIN hash                 | Argon2id, existing parameters (19 MiB, t = 2), over the ASCII string `pepperHex ‖ personId ‖ pin`; pepper version stored per hash          |
| Attendance number        | 5 digits, leading zeros kept, CSPRNG; HMAC-SHA256 (pepper) in the security log                                                             |
| Device lock              | 5 consecutive failures on one device → that Person on that device, 15 min                                                                  |
| Person-wide lock         | ≥ 10 WRONG_PIN in 24 h (since the last reset) on ≥ 3 devices → every device, 15 min doubling to 4 h                                        |
| Device throttle          | ≥ 20 failures in 10 min → one evaluated attempt per 10 s                                                                                   |
| Organization threshold   | > 100 failures per hour → notice                                                                                                           |
| Interaction token        | 32 bytes, stored hashed, 60 s, 3 actions, bound to device, Person, PIN version and credential version; one per device                      |

**Locked or suspended identities** (approved reconciliation): no real verification, a dummy Argon2 run of the same cost, and the attempt counts toward the device throttle only.

## 5. Design deviations and clarifications (no new policy)

Each is a narrowing or an implementation detail of the approved design; none changes a decision.

1. **Health** lives in `kiosk_device_health` (one row per device), not on `kiosk_devices`, so the throttled last-seen update never contends with lifecycle locks or bumps the device `version`.
2. **Networks** are per WorkLocation only (`kiosk_location_networks`, `inet` column `cidr`); per-device lists were not needed. A `GET` route was added for administration.
3. **No allowlist configured** for a location means no `NETWORK_UNEXPECTED` event (nothing to compare against). P4-R2 (production allowlists) stays a deployment prerequisite.
4. **`POST /kiosk/rotate`** is a new route (4.2-Q1 needs a signed rotation request); `re-enroll` answers `{enrollmentCode, expiresAt, purpose, device}`.
5. **PIN suspension and restoration** routes were added (4.2-Q3), with error code `DEVICE_SUSPENDED` for a suspended device at identify.
6. **One interaction token per device:** a new identification replaces the device's previous token (a kiosk serves one Person at a time).
7. **Lock level** resets on a correct PIN, an issued PIN, or an unlock. The Person-wide base lock is 15 minutes. A Person-wide lock does not reset per-device counts.
8. **"Equal to the attendance number"** is enforced as "contains the attendance number" (stricter).
9. **`person_id` is stored in `kiosk_auth_attempts`** for known numbers (needed to count Person-wide failures); unknown numbers store only the HMAC.
10. **Notices are Person-addressed** (Phase 3.5 model): an account holding the permission without a linked ACTIVE Person cannot receive a notice and is counted as undeliverable in the event details.
11. **Old-pepper hashes are not rehashed** on use; they remain valid while their pepper is configured in `KIOSK_PIN_PREVIOUS_PEPPERS`.
12. **Identity administration locks the Person row** (`FOR UPDATE`), preparing for the 4.3 Person lock (P4-D30).
13. **Timing parity:** every attempt on a known number runs the eligibility queries; an unknown number runs the same queries for the nil Person. A small residual timing difference remains (measured, §8).

## 6. Security events and notices (4.2-Q2)

`kiosk_security_events` is append-only (update and delete refused by triggers). Types: `ENROLLMENT_IP_LIMIT`, `ENROLLMENT_GLOBAL_LIMIT`, `DEVICE_THROTTLED`, `DEVICE_REFUSAL_SPIKE`, `PERSON_DEVICE_LOCKED`, `PERSON_REPEATED_DEVICE_LOCKS`, `PERSON_LOCKED`, `ORGANIZATION_FAILURE_THRESHOLD`, `NETWORK_UNEXPECTED`.

- **Recording** is serialized per (type, subject) by an advisory lock and deduplicated per window.
- **Notices** (`KIOSK_SECURITY_NOTICE`, `KIOSK_PIN_LOCKOUT_NOTICE`) go through the existing notification centre: device, network, enrollment and organization notices to holders of `kiosks.manage` at ORGANIZATION scope; Person lockout notices to holders of `attendance.manage_pins` at ORGANIZATION scope, filtered by `workforce.read_minors` for age-protected Persons. One notice per (event, recipient) (unique index).
- **No secrets:** details hold counts, windows, device names and ids only; never a PIN, code, nonce, key, hash or number.
- **Read-time authorization:** the reader's current authority decides what a notice shows; a reader who lost authority sees a generic notice without the subject.
- Notices are **not** attendance or disciplinary records.
- **No email or SMS** and no new notification platform.

## 7. Retention

- `kiosk_auth_attempts`: append-only; deletion is permitted by the guard only for rows older than 90 days (P4-D24). **No deletion job exists**; one is deferred (no job infrastructure until justified).
- `kiosk_security_events`: append-only, no deletion. **Proposed operational retention: 365 days** (Owner, closeout, OPEN-DECISIONS §0e), subject to final privacy and retention-policy approval before production. A distinct category from raw authentication attempts (90 days).
- **Future cleanup (not built; needs separate authorization):** a scheduled, audited job that deletes events older than the approved period in bounded batches, through a narrowly scoped database function (the append-only trigger would allow deletion only by that function and only past the period). Before it is enabled:
  - **preservation:** events under a security investigation, incident hold or other approved preservation requirement are excluded (a hold register, checked by the function);
  - **notification references:** kiosk notices reference events (`subject_id`); the job must delete or detach the notices of a deleted event in the same transaction, and readers already show a generic notice when the event is gone;
  - **backups:** deleted events persist in backups for the backup retention period; the backup policy (docs/BACKUP-RECOVERY.md) must state that, or restored data must be re-pruned;
  - **auth attempts:** the same job can delete `kiosk_auth_attempts` older than 90 days, which the guard already permits.
- Retention-policy enforcement is a production prerequisite (R-4.2-3).
- Expired nonces are purged per device when a new nonce is issued; tokens are deleted on use, replacement, suspension, revocation and rotation; expired tokens left behind are inert.
- Notices follow the existing notification retention (none automatic).

## 8. Performance (`kiosk-performance.perf-spec.ts`, corrected at the closeout)

Local, PostgreSQL 17 in Docker, synthetic data, existing Argon2id parameters (never weakened). **Closeout corrections** (OPEN-DECISIONS §0e): the sequential and burst workloads are each asserted on their own (p50 ≤ 250 ms, p95 ≤ 600 ms); the burst obtains every nonce and computes every signature first, then releases the ten requests across five kiosks together at one barrier; the Argon2 benchmark hashes and verifies with the same Person id and asserts success (and failure for a wrong PIN and another Person id).

Final verification run (BATCH-4.2-LOCAL-VERIFICATION run 4, stage 17, on the final code):

| Operation                                                   | p50   | p95    | n   |
| ----------------------------------------------------------- | ----- | ------ | --- |
| Argon2id verify, correct PIN (in-process)                   | 8 ms  | 9 ms   | 20  |
| Argon2id verify, wrong PIN (in-process)                     | 7 ms  | 8 ms   | 20  |
| `GET /kiosk/nonce`                                          | 5 ms  | 12 ms  | 30  |
| `POST /kiosk/heartbeat`                                     | 5 ms  | 9 ms   | 30  |
| Token validate + consume (service)                          | 2 ms  | 2 ms   | 10  |
| `POST /kiosk/identify`, sequential                          | 20 ms | 25 ms  | 40  |
| `POST /kiosk/identify`, synchronized burst (10 on 5 kiosks) | 69 ms | 139 ms | 30  |

Both workloads meet the target on their own. The synchronized burst is slower than the earlier, staggered measurement (44 / 61 ms), as expected: ten requests now contend at once. Production hardware and network latency are not represented.

## 9. Integration contract for Batch 4.3 (not implemented)

- **Order inside a capture transaction:** device signature, nonce and signed interaction token (`KioskDeviceAuth.authenticateWithInteraction(req, route, { body: 'json' })`), idempotency replay lookup (on the signed key), then in one transaction: `lockDevice(tx, ctx)` (device `FOR SHARE`), the Person lock (P4-D30), `validateInteraction(tx, ctx, interactionToken)` with the verified token, the capture, `consumeInteractionAction(tx, interaction)`.
- `validateInteraction` re-checks device, credential version, PIN version, suspension and expiry; `consumeInteractionAction` decrements atomically (one winner for the last action).
- `ctx.networkUnexpected` carries the flag-mode result; 4.3 must add the approval-blocking `NETWORK_UNEXPECTED` attendance exception (review F7) — not built here.
- **Signing convention (mandatory, closeout):** every interaction-token-bearing capture route authenticates with `KioskDeviceAuth.authenticateWithInteraction` (signed text V2, line 6) and uses only the token it returns. `authenticate` refuses the header, so a capture route cannot accidentally accept an unsigned token.
- **Idempotency parameters:** the device-scoped `Idempotency-Key` and every other security-relevant capture parameter must be covered by the signature: either inside the signed JSON body, or as a new signed line introduced with a new signature version (never an unsigned header). The idempotency replay lookup must use the signed value. **Resolved in Batch 4.3A (4.3-Q2):** `idempotencyKey` is a UUID inside the signed JSON body; an `Idempotency-Key` header on kiosk routes is refused (BATCH-4.3A-NOTES §3).
- The identify response `state` is always `NONE`/`NONE` until 4.3 provides sessions; the open-session exception ("an open session can always be closed", KIOSK-SECURITY §4.6) belongs to 4.3.

## 10. Requirements recorded for 4.7 (web forwarder)

The kiosk app will call the API through the Next.js forwarder. 4.7 must: forward the `X-Kiosk-*` headers unchanged; forward the **raw** request body byte-for-byte (no re-serialization) so the body hash matches; forward no query string; keep the `/api/v1/kiosk` path identical (it is part of the signed text); not add cookies; keep `Cache-Control: no-store` on responses. Also (closeout): forward `X-Kiosk-Interaction` unchanged as a single header (it is signed on line 6); preserve the trusted-proxy boundary (exactly one hop, `TRUST_PROXY_HOPS=1`, the forwarder setting the client address the API trusts, never passing client-supplied forwarding headers through). Keep `Content-Type: application/json` exactly on bodies (other types, a missing type and `+json` types are refused) and never compress request bodies (the kiosk parser does not inflate; a compressed body is refused). Batch 4.3A adds: the forwarder must not add or forward an `Idempotency-Key` header on kiosk routes (the key is in the signed body; the API refuses the header) and must pass `Idempotency-Replayed` through (BATCH-4.3A-NOTES §10). **The forwarder remains deferred to Batch 4.7; no frontend is authorized.**

## 11. Residuals and production prerequisites

| Id       | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R-4.2-1  | Production pepper (`KIOSK_PIN_PEPPER`, version, previous peppers) must be provisioned as a secret before any PIN is issued; the synthetic test pepper is refused in production                                                                                                                                                                                                                                                                                                       |
| R-4.2-2  | P4-R2: production per-location allowlists must be configured for flag mode to say anything                                                                                                                                                                                                                                                                                                                                                                                           |
| R-4.2-3  | Retention: security events 365 days (proposed, pending final privacy and retention-policy approval); auth attempts 90 days. No deletion job exists for either; enforcement (with holds, notice references and backups, §7) is a production prerequisite                                                                                                                                                                                                                              |
| R-4.2-4  | **Accepted temporarily for private development (Owner, closeout).** Nonce bootstrap is bounded (≤ 10 outstanding per device, signed) but replayable (empty nonce): a captured bootstrap can exhaust the cap for 5 minutes, refresh last-seen and add network flags (review L1; needs TLS-level capture). A holder of a valid key can consume server work up to the global rate limit. Kept: the outstanding-nonce cap, per-device throttling, global limits and expiry. Not resolved |
| R-4.2-5  | Residual identify timing difference for unknown numbers (§8; measured in the timing test). Not resolved; requires a production-security reassessment before production                                                                                                                                                                                                                                                                                                               |
| R-4.2-6  | Bundled dependency residuals from 4.1B remain **open**: Prisma's bundled `effect`, Next.js's bundled `minimatch`. A clean audit does not resolve them.                                                                                                                                                                                                                                                                                                                               |
| R-4.2-7  | F8 and the other Phase 3 production prerequisites are unchanged                                                                                                                                                                                                                                                                                                                                                                                                                      |
| R-4.2-8  | A compromised, unlocked tablet can be used in place until revoked (accepted in P4-D6)                                                                                                                                                                                                                                                                                                                                                                                                |
| R-4.2-9  | The per-IP enrollment limit is per address (an IPv6 client can rotate within its /64); the global limit bounds guessing (review L4). Tracked for production hardening: evaluate IPv6 prefix aggregation (for example /64) before production. Not resolved                                                                                                                                                                                                                            |
| R-4.2-10 | The global enrollment limit can block all enrollments for up to an hour after 30 failures (by design, F14). Operator response: confirm the `ENROLLMENT_GLOBAL_LIMIT` notice, check the source IPs in the security log, wait for the window, then enrol (review I5)                                                                                                                                                                                                                   |
| R-4.2-11 | Refused requests naming a real device are logged at most 10 per device per minute, then summarized by one `DEVICE_REFUSAL_SPIKE` event per window (review M1). A separate event type keeps a flood from masking a genuine PIN-failure `DEVICE_THROTTLED` alert, and a per-device advisory lock makes the cap exact (re-review)                                                                                                                                                       |
