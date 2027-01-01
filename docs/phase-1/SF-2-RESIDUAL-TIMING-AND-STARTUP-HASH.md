# SF-2 follow-up: residual sign-in timing difference and start-up dummy hash

Status: follow-up to SF-2 (`docs/phase-1/SF-2-LOGIN-TIMING.md`). This document carries out two Owner decisions dated 2027-01-01:

- Document the residual timing difference with realistic account-enumeration exposure and mitigation options, without assuming network jitter alone makes exploitation impossible.
- Investigate precomputing the dummy hash at API start-up, and verify start-up reliability, readiness and authentication behaviour.

It supersedes the wording of SF-2 §6 R2 (residual difference) and R3 (cold dummy hash). All measurements are local (sandbox, synthetic accounts, own PostgreSQL 17 container), not production.

## 1. Where the residual comes from

Every sign-in failure runs one Argon2id verification (guarded by the deterministic test added in SF-2) and returns the same `401 INVALID_CREDENTIALS`. The paths still differ in database work (`apps/api/src/auth/auth.service.ts`, `login-protection.ts`):

| Failure path                                     | Database work after the account lookup                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Unknown email                                    | failure audit insert                                                                          |
| Inactive, invited, reset-required or no password | failure audit insert                                                                          |
| Active account, wrong password                   | `claimAttempt` UPDATE (failure counter), failure audit insert (+ lock audit at the threshold) |
| Active account, locked                           | `claimAttempt` UPDATE, blocked-attempt audit (rate-limited)                                   |

So an **active** account costs about one extra database round trip whether it is locked or not. An unknown email and a non-active account cost the same.

## 2. Measured size

Steady state, after warm-up, alternating order, per request (local):

- unknown email ≈ 16–18 ms, wrong password ≈ 19–22 ms: a difference of about **3–5 ms**, consistent with SF-2's "about 5 ms".
- The difference is one small indexed UPDATE. Over a network to a managed database it would be about one round trip, probably similar or larger than locally.

## 3. Realistic exposure

**What an attacker learns:** whether an email address belongs to an **active** account. They learn nothing about the password.

**What limits them:**

- **Per-email limit:** 10 attempts per 15 minutes, keyed on the submitted (normalised) email whether or not an account exists. This is at most about 960 samples per email per day.
- **Per-IP limit:** 50 attempts per 15 minutes. A single IP can test only a few emails per hour.
- **Lockout:** after 5 consecutive failures the account locks. Later attempts still take the slower path, so the lock does not hide the difference, but it is visible: locked accounts, `auth.login.locked` and `auth.login.blocked` audit events, and a flood of `unknown_account` failures.
- **Limit state:** the limiters are in memory and per process. A restart resets them, and more than one API replica would multiply them. Production runs a single replica today.

**How many samples are needed (estimate, not measured over the internet):**

- Detecting a 5 ms mean shift needs roughly n ≈ (2 × z × σ / δ)² samples per email, comparing against a known-unknown control address.
- With internet jitter σ ≈ 10 ms and z ≈ 2.5, n is about 100 samples per email. At the per-email limit that takes about 2.5 hours per targeted address.
- σ ≈ 20 ms needs about 400 samples (about 10 hours). σ ≈ 5 ms needs about 25 (under 1 hour).
- Attackers reduce jitter by sampling from close to the host, using the minimum of several samples, and timing at the TCP level. **Jitter slows this attack; it does not prevent it.**

**Conclusion:**

- **Practical:** confirming a small number of targeted addresses, for example "does this named employee have an active account?", within hours. This generates lockouts and audit noise.
- **Not practical:** enumerating many addresses silently, because of the per-IP and per-email limits. A botnet removes the per-IP limit but not the per-email one.
- **Impact:** for 8 staff whose addresses likely follow a guessable pattern, the information gained is small: that an address is an active HRMS account. It does help target phishing and password-guessing. The risk is Low, not zero.

## 4. Mitigation options (none implemented here; each changes authentication behaviour and needs Owner approval)

| Option                                                                                                                          | Effect on the 5 ms                                                                               | Cost and risk                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Failure-response floor:** every failed sign-in responds no earlier than a fixed time after it started (for example 250 ms) | Removes it in all but tail cases (a failure slower than the floor still leaks, as it does today) | Small, migration-free change in one place. Failed sign-ins become slower, which also slows guessing. The floor must sit above the slowest normal failure path and be monitored. |
| B. Equalise the database work: an equivalent write on the unknown and non-active paths                                          | Removes the structural part; variation between different writes remains                          | An extra database write on every unknown attempt, so an attacker can create write load. Needs careful design; possibly touches the schema.                                      |
| C. Random added delay                                                                                                           | Does not remove it; only multiplies the samples needed                                           | Trivial, but weaker than A for the same latency cost.                                                                                                                           |
| D. Detection: alert on many `unknown_account` failures, or on lockouts across several accounts from one source                  | None; shortens the attacker's window                                                             | Needs someone watching, or a notification. The audit data already exists.                                                                                                       |
| E. Accept and record                                                                                                            | None                                                                                             | Keeps today's risk (Low).                                                                                                                                                       |

**Recommendation:** A, with the floor set from measured production failure latency, plus D when notifications are available. The Owner decides; until then the residual is recorded as accepted at Low risk in the security register.

## 5. Start-up dummy hash (implemented in this branch)

**Before:**

- The dummy hash was created lazily by the first request that needed it.
- That first unknown-account sign-in in each process paid one extra Argon2id hash on top of the verification. Locally the first unknown attempt took about 28–34 ms, against about 16–18 ms for later ones and about 27 ms for a first wrong-password attempt.
- The same was true for the kiosk PIN dummy hash.
- This is a one-time-per-process signal, not a steady one. Restarts reset it.

**Change:**

- `PasswordHasher.onModuleInit()` creates the dummy hash during application initialisation.
- `KioskIdentifyService.onModuleInit()` does the same for `PinHasher.prepare()`.
- Nest runs module initialisation before `app.listen()` (`apps/api/src/main.ts`), so the API accepts no request before both hashes exist.
- A failed creation is not cached: the promise is cleared on rejection, so a later call retries.
- The dummy hash uses the same production Argon2id parameters, and is still created once per process and reused.

**Start-up reliability:**

- **Cost:** about +25 ms per start locally (two hashes), against a start-up of about 40–70 ms here. It is negligible next to container start and migrations.
- **If Argon2 cannot hash at start-up**, initialisation fails and the API does not start. This is fail-closed on purpose: without Argon2 neither password sign-in nor kiosk PINs can work, so a failed start is clearer than a running API that fails every sign-in. On Railway a failed start fails the deploy health check and the previous deployment keeps serving.
- **Readiness** (`/health/ready`) is unchanged: it is served only after initialisation, so by then the hashes exist.

**Authentication behaviour:** unchanged. Every failure path still performs exactly one Argon2 verification; the SF-2 deterministic test and the timing test pass. The only difference is that the first unknown or ineligible attempt no longer also creates a hash.

**Measured locally** (8 to 10 process starts each, same machine, synthetic accounts):

| Measure                                                   | `main`                | This branch                              |
| --------------------------------------------------------- | --------------------- | ---------------------------------------- |
| First unknown sign-in after a warm wrong-password sign-in | 28–29 ms              | 18–23 ms (same as steady state)          |
| First sign-in in the process, unknown vs wrong password   | ≈ 33.5 vs ≈ 27 ms     | ≈ 23.5 vs ≈ 28 ms (no extra for unknown) |
| Steady-state unknown vs wrong password                    | ≈ 16–17 vs ≈ 19–21 ms | unchanged (the residual in §3)           |

## 6. Verification

- **Unit tests:**
  - `password-hasher.spec.ts`: after start-up, the dummy hash is reused and no new hash is created;
  - `password-hasher.startup.spec.ts` (Argon2 `hash` wrapped): start-up creates exactly one hash, and a start-up failure rejects and is not cached;
  - `kiosk-crypto.spec.ts`: `prepare()` is created once with production parameters and reused.
  - Result: 47 passed.
- **Mutation:** turning `onModuleInit` into a no-op makes 3 tests fail.
- **Integration** (local, PostgreSQL 17): `auth-*`, `kiosk-*` and `health` specs — 10 files, 173 tests passed.
- **Other checks:** typecheck, lint and Prettier pass.
