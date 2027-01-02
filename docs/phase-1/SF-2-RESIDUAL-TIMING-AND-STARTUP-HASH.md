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

## 4. Mitigation options (Owner decision 2027-01-01: A approved and implemented, see §7; D deferred, see §8)

| Option                                                                                                                          | Effect on the 5 ms                                                                               | Cost and risk                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Failure-response floor:** every failed sign-in responds no earlier than a fixed time after it started (for example 250 ms) | Removes it in all but tail cases (a failure slower than the floor still leaks, as it does today) | Small, migration-free change in one place. Failed sign-ins become slower, which also slows guessing. The floor must sit above the slowest normal failure path and be monitored. |
| B. Equalise the database work: an equivalent write on the unknown and non-active paths                                          | Removes the structural part; variation between different writes remains                          | An extra database write on every unknown attempt, so an attacker can create write load. Needs careful design; possibly touches the schema.                                      |
| C. Random added delay                                                                                                           | Does not remove it; only multiplies the samples needed                                           | Trivial, but weaker than A for the same latency cost.                                                                                                                           |
| D. Detection: alert on many `unknown_account` failures, or on lockouts across several accounts from one source                  | None; shortens the attacker's window                                                             | Needs someone watching, or a notification. The audit data already exists.                                                                                                       |
| E. Accept and record                                                                                                            | None                                                                                             | Keeps today's risk (Low).                                                                                                                                                       |

**Recommendation (as made):** A, with the floor set from measured production failure latency, plus D when notifications are available. **Owner decision 2027-01-01:** implement A with a configurable 300 ms default, subject to focused security review (§7); defer D until after the urgent Imam attendance and January export work, as a tracked security follow-up (§8).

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

## 7. Option A: failed sign-in response floor (implemented in this branch)

### 7.1 Design

- `AuthService.login` takes a monotonic start mark (`performance.now()`, not the wall clock or the injectable `Clock`) before the rate-limit check.
- `LoginProtection.enforceRateLimits` runs first and is unchanged. A `429 RATE_LIMITED` is thrown before the mark is used and is **not held**.
- Once the limiter has admitted the attempt, **every outcome other than a session (200) or an MFA challenge (202)** goes through `LoginFailureFloor.hold(start)` before the error propagates. That covers the four refusal paths, the concurrent-change refusal, and any unexpected error on the same code path, so a future refusal added there is held by construction.
- `hold` is a timer wait (`timers/promises` `setTimeout`), no CPU or database work. It re-checks the monotonic clock after waking, because timers have millisecond resolution; a response is never sent before the floor.
- When a refusal already took longer than the floor it is not held further. The overrun is counted and logged at `warn` (context `LoginFailureFloor`), **aggregated to at most one line per minute** with the count since the last report and the slowest duration. The line has no email, password, account ID or address, so a flood of slow attempts cannot become a log flood.
- Files: `apps/api/src/auth/login-failure-floor.ts` (new), `auth.service.ts`, `auth.module.ts`, `config/env.schema.ts`, `config/app-config.ts`.
- No migration, no new dependency, no worker, no Redis.

### 7.2 Configuration

| Variable               | Default | Bounds         | Notes                                                                                                                                                            |
| ---------------------- | ------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOGIN_FAILURE_MIN_MS` | `300`   | integer 0–2000 | 0 disables the floor. **0 is refused in production** (the same rule as `RATE_LIMIT_ENABLED=false`). Invalid values fail start-up, and the value is never echoed. |

Documented in `apps/api/.env.example` and `docs/LOCAL-SETUP.md`. Tests use a low floor: `test/helpers.ts` sets 20 ms for every integration suite, and the dedicated suite below also tests 300 ms. The `auth-login.int-spec.ts` suite sets 0 so that its existing timing-ratio test keeps measuring the underlying per-path work; a floor would otherwise mostly hide a regression of the Argon2 equalisation from that test.

### 7.3 Refusal paths: covered and excluded

| Path                                                                                       | Decision                   | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Password sign-in: unknown email                                                            | **Held**                   | Core of SF-2                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Password sign-in: INVITED / DEACTIVATED / RESET_REQUIRED / no credential                   | **Held**                   | Same response as unknown                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Password sign-in: locked (right or wrong password)                                         | **Held**                   | Extra `claimAttempt` UPDATE                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Password sign-in: wrong password, including the attempt that sets the lock                 | **Held**                   | Extra UPDATE, plus the lock audit at the threshold                                                                                                                                                                                                                                                                                                                                                                                                    |
| Password sign-in: account changed between verification and session issue                   | **Held**                   | Same 401 as every other failure                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Password sign-in: `429 RATE_LIMITED`                                                       | Not held                   | Decided before any account lookup, keyed on IP and normalised email; identical for every email                                                                                                                                                                                                                                                                                                                                                        |
| Password sign-in: 400 validation and 403 Origin/CSRF refusals                              | Not held                   | Rejected before the service from the request shape only; independent of any account                                                                                                                                                                                                                                                                                                                                                                   |
| Password sign-in: success (200) and MFA challenge (202)                                    | Not held                   | Owner design. These outcomes already differ from a refusal by status and body, by design                                                                                                                                                                                                                                                                                                                                                              |
| MFA challenge verification (`/auth/mfa/challenge/*`)                                       | Excluded                   | Needs a 256-bit challenge token that only a correct password yields. A random token gets the same `MFA_CHALLENGE_INVALID` after one indexed lookup of its hash, whatever the account. Its refusals (wrong code with remaining attempts, invalid challenge) are already distinct by design for the legitimate user, and reveal nothing that the token holder does not already know. No email is input.                                                 |
| Activation and password-reset token verify/complete (`/activation/*`, `/password-reset/*`) | Excluded                   | Input is a random one-time token, looked up by its hash. Unknown, used, expired and revoked tokens, and tokens of unusable accounts, all return the same invalid-link problem. There is no email-keyed path to enumerate. The endpoints have their own per-IP limit (`ACCOUNT_TOKEN_RATE_LIMIT_PER_IP`). A valid token already names its account by design: the masked email is shown.                                                                |
| Authenticated password change (current password wrong)                                     | Excluded                   | Needs a valid session for that account; reveals nothing about other accounts                                                                                                                                                                                                                                                                                                                                                                          |
| Kiosk PIN identification                                                                   | Excluded (flag for review) | Needs a signed request from an enrolled kiosk device, and has its own device throttle, one attempt per 10 s after 20 failures. It already does equal work for unknown numbers (eligibility and state reads, dummy Argon2). **Not measured in this change**: whether its residual database difference (wrong-PIN lock writes) is material is left to the focused security review. It is outside the approved design, which covers `AuthService.login`. |

### 7.4 Tests (local)

- **Unit**, `src/auth/login-failure-floor.spec.ts` (fake monotonic timer):
  - waits the remainder measured from the start;
  - never responds early when a timer fires early;
  - counts concurrent holds;
  - no wait past the floor; overruns are counted and logged once per interval, with a count, and the log call carries only the message;
  - 0 disables;
  - the real timer holds at least the floor.
- **Unit**, `src/config/app-config.spec.ts`: default 300 (development and production); bounds 0 and 2000 accepted; −1, 2001, 12.5 and `abc` rejected without echoing the value; 0 refused in production.
- **Integration**, `test/auth-login-floor.int-spec.ts` (PostgreSQL 17):
  - with a 100 ms floor, each of the 8 refusal cases (unknown; wrong password; wrong password that sets the lock; locked with the right password; invited; deactivated; reset required; no credential) is held exactly once and responds after at least 100 ms. Status, body (without the correlation ID) and headers (without date, correlation ID, ETag and the global per-IP limiter counters) are identical across all 8;
  - the concurrent-change refusal is held;
  - success and MFA challenge are not held;
  - 20 concurrent mixed refusals are each held at least the floor, with no hold left pending afterwards;
  - with a 300 ms floor and a per-email limit of 3, existing and unknown emails both give `401, 401, 401, 429, 429`. The 401s are at least 300 ms; the 429s are under 150 ms, not held, with `Retry-After: 900` and identical bodies. Exactly 6 holds happen for 10 requests;
  - 10 concurrent attempts against a per-email limit of 3 give exactly three 401s, each held, and seven 429s, so the limiter counts before any hold;
  - with `LOGIN_FAILURE_MIN_MS` unset, the default is 300 and all 8 refusal cases take at least 300 ms;
  - with a 1 ms floor and `LOG_LEVEL=debug`, overruns are logged at `warn`. The log contains none of the attempted emails or passwords, and none of the account IDs.
- **Negative controls** (temporary code mutations, reverted):
  - removing the `hold` call makes 7 of the 8 floor tests fail; only "success not held" still passes;
  - moving the limiter inside the held block, so that 429 is held, makes the 429 test fail;
  - holding successful sign-ins makes the "success and MFA challenge not held" test fail.

- **Results (local, PostgreSQL 17 container):**
  - all API unit tests: 69 files, 725 passed;
  - integration, 17 files, 259 passed: `auth-*` (including the new floor suite, 8 tests), `kiosk-*`, `mfa-*`, `health`, `identity-password-reset`, `identity-invitations`, `client-ip`, `first-run`;
  - typecheck, lint and Prettier pass.

### 7.5 Measurements (local: 4 vCPU sandbox, PostgreSQL 17 container, built API `node dist/main.js`, synthetic accounts, HTTP keep-alive client on the same host)

All times are client-observed, in ms. Measurement settings: lockout threshold 20, so the wrong-password accounts stay on the wrong-password path, with counters reset between phases; global per-IP limiter off; sign-in limits at their maximum. Locked accounts were set `locked_until` a week ahead.

**Steady state, sequential, interleaved with a rotating path order, after warm-up:**

| Path                      | Floor 0: n | p50  | p90  | p99  | max  | Floor 300: n | p50   | p90   | p99   | max   |
| ------------------------- | ---------- | ---- | ---- | ---- | ---- | ------------ | ----- | ----- | ----- | ----- |
| unknown                   | 300        | 23.0 | 31.0 | 43.8 | 51.6 | 150          | 303.9 | 305.3 | 309.3 | 361.0 |
| unavailable (deactivated) | 300        | 24.0 | 32.3 | 46.0 | 66.0 | 150          | 303.8 | 305.4 | 310.7 | 313.8 |
| locked                    | 300        | 25.0 | 34.2 | 43.0 | 51.4 | 150          | 303.8 | 305.1 | 309.9 | 315.7 |
| wrong password            | 300        | 27.0 | 36.2 | 45.1 | 64.1 | 150          | 303.9 | 306.0 | 318.9 | 333.1 |
| success (not held)        | 100        | 39.0 | 53.0 | 61.4 | 66.2 | 50           | 42.4  | 53.3  | 89.6  | 89.6  |

- Without the floor, the p50 gap between unknown and wrong password is 4 ms, as in §2.
- With the floor, the p50s are within 0.1 ms of each other. The floor is about 10 times the slowest normal failure here.
- Every failure in both runs had the same status, body and stable headers: one distinct signature.
- The steady-state floor-300 run logged no overrun: the 361 ms maximum is client-side time, and the server-side refusal stayed under the floor. Overruns were logged for the first request of cold processes and in saturated bursts, aggregated to one line per minute (below).

**Cold start** (a fresh process per round, 20 rounds; the first request's path rotates, 5 rounds per path):

|                                                                                    | Floor 0               | Floor 300             |
| ---------------------------------------------------------------------------------- | --------------------- | --------------------- |
| Start-up (spawn to `/health/live`), p50 / max                                      | 1157 / 1327 ms        | 1229 / 1455 ms        |
| First request in the process, p50 per path: unknown / unavailable / locked / wrong | 247 / 235 / 228 / 245 | 319 / 317 / 326 / 331 |
| Later requests in the same cold process, p50 per path                              | 34 / 38 / 41 / 40     | 306 / 306 / 306 / 306 |

- The first request in a process costs about 200–330 ms whatever the path (connection pool, JIT), so with a 300 ms floor it sometimes overruns.
- That overrun is not path-dependent in these samples (n = 5 per path; too few to exclude a small effect).
- From the second request on, the floor holds: all p50s are 306 ms.

**Concurrent bursts** (all requests sent at once, paths interleaved 1:1:1:1; p50 / p99 per path):

| Concurrency    | Floor          | unknown            | unavailable        | locked             | wrong              | Burst wall time    |
| -------------- | -------------- | ------------------ | ------------------ | ------------------ | ------------------ | ------------------ |
| 10             | 0              | 271 / 275          | 321 / 327          | 185 / 202          | 282 / 290          | 331                |
| 10             | 300            | 326 / 349          | 338 / 359          | 314 / 345          | 317 / 349          | 361                |
| 25             | 0              | 173 / 313          | 262 / 392          | 287 / 372          | 329 / 367          | 393                |
| 25             | 300            | 350 / 363          | 351 / 383          | 350 / 364          | 351 / 365          | 384                |
| 50             | 0              | 461 / 494          | 514 / 583          | 625 / 731          | 672 / 742          | 759                |
| 50             | 300            | 416 / 469          | 504 / 567          | 668 / 714          | 620 / 719          | 733                |
| 100            | 0              | 478 / 873          | 601 / 882          | 741 / 915          | 748 / 927          | 941                |
| 100            | 300            | 674 / 801          | 888 / 957          | 1214 / 1355        | 1228 / 1361        | 1388               |
| 200            | 0              | 918 / 998          | 1278 / 1483        | 1902 / 2344        | 1973 / 2364        | 2422               |
| 200            | 300            | 679 / 842          | 1090 / 1277        | 1592 / 1972        | 1618 / 1996        | 2026               |
| 50 / 100 / 200 | 2000 (maximum) | 2071 / 2068 / 2128 | 2069 / 2068 / 2127 | 2067 / 2069 / 2129 | 2068 / 2070 / 2131 | 2110 / 2528 / 2199 |

Every response in every burst was the identical 401.

**Finding: the floor hides the difference only while the failure completes under the floor.**

- Up to about 25 concurrent refusals on this machine, the 300 ms floor equalises all paths.
- From about 50 concurrent refusals, Argon2 (libuv pool of 4) and the database pool saturate, and refusals take longer than 300 ms. The structural difference then re-appears and is **amplified by queueing**: at 200 concurrent, unknown p50 is 679 ms and wrong password 1618 ms. The paths with one more database round trip before Argon2 join the Argon2 queue later.
- This is not caused by the floor; it is present identically without it. A 2000 ms floor hides it at 200 concurrent, at the cost of 2 s failures.
- To exploit it, an attacker must saturate the API with concurrent admitted attempts. One IP gets 50 admitted attempts per 15 minutes, so this needs many IPs or a very short burst. The saturation itself is conspicuous: slow sign-ins for everyone, overrun log lines, and audit volume.
- This is a residual for the focused security review, not fixed here. Options: B (equal database work on all paths removes the ordering difference); a bound on in-flight sign-ins; or a higher floor.

### 7.6 Resource cost of held refusals (measured; idle timers are not free)

**In-process monitor** (`--import` preload: `process.memoryUsage()`, `getActiveResourcesInfo()`, `monitorEventLoopDelay`, sampled every 25 ms).

Same burst, floor 0 against a floor that actually holds. With a 300 ms floor the 50–200 bursts overran and so held nothing, which is why the 2000 ms runs are shown:

| Burst | Floor | Active `Timeout`s, peak (base ≈ 10) | RSS base → peak (Δ) | Heap peak | Event-loop delay, max | Sockets held open             |
| ----- | ----- | ----------------------------------- | ------------------- | --------- | --------------------- | ----------------------------- |
| 25    | 0     | 10                                  | 257 → 333 (+76) MB  | 91 MB     | 25 ms                 | ≈ burst duration (393 ms)     |
| 25    | 300   | 33 (+23 held)                       | 261 → 337 (+76) MB  | 94 MB     | 40 ms                 | ≈ 384 ms                      |
| 200   | 0     | 10                                  | 278 → 386 (+108) MB | 123 MB    | 138 ms                | ≈ 2.4 s                       |
| 200   | 2000  | 210 (+200 held)                     | 306 → 415 (+109) MB | 123 MB    | 110 ms                | ≈ 2.2 s (each held up to 2 s) |

- The memory and event-loop cost of a burst is dominated by Argon2 (19 MiB per verification) and request handling. It is the same with and without holds.
- Each held refusal adds **one active timer and keeps its socket, request and response objects alive** until the floor, about 300 ms minus the path time at the default.

**Isolated micro-benchmark** (`node --expose-gc`, N pending holds of 300 ms using the same loop):

| N pending holds | Heap per hold | RSS Δ | Scheduling time | All resolved after | Event-loop delay max |
| --------------- | ------------- | ----- | --------------- | ------------------ | -------------------- |
| 1 000           | ≈ 1.7 KB      | 5 MB  | 25 ms           | 326 ms             | 4 ms                 |
| 10 000          | ≈ 1.6 KB      | 32 MB | 96 ms           | 397 ms             | 4 ms                 |
| 50 000          | ≈ 1.5 KB      | 99 MB | 318 ms          | 619 ms             | 37 ms                |

**Conclusion.**

- A hold costs about 1.5–1.7 KB of heap plus the socket and request objects it keeps alive, and it keeps one file descriptor open about 0.3 s longer.
- The rate limiter bounds concurrent holds per source IP to at most 50 per 15 minutes.
- At realistic volumes the floor's cost is negligible next to the Argon2 work each admitted attempt already forces.
- **Cost under attack:** socket and file-descriptor pressure from many IPs, each holding sockets about 0.3 s. It is bounded by the platform's connection limits and by the existing global limit of 300 requests per minute per IP. It is not CPU.

### 7.7 Account-enumeration and log checks

- **Status, body, headers:** identical for all refusal paths in the integration test and in every measured run. The only varying headers are date, correlation ID, ETag and the global per-IP limiter counters, and they vary per request whatever the account.
- **429:** unchanged. It is checked before any lookup, is not held, and is identical for existing and unknown emails.
- **Timing:** equal at steady state and at modest concurrency. Residuals: (i) the first request per process can overrun, apparently path-independently; (ii) saturation (§7.5).
- **Logs:** the only new log line is the aggregated overrun warning, with counts and durations only. The retained server logs of the measurement runs, 2 330 lines (per-round cold-start logs were overwritten), were searched for the synthetic emails, the `sf2a.` prefix and the passwords: none found. The existing request log records method, path, status and duration only.

## 8. Option D (detection and alerting): deferred, tracked follow-up

**Owner decision 2027-01-01:** defer D until after the urgent Imam attendance and January attendance-export delivery, and record it as a tracked security follow-up (register: SF-2, "Option D follow-up").

**Scope, unchanged from the proposal:** Owner-visible in-app alerts and an admin audit filter, built from the existing audit events (`auth.login.failed` with reason `unknown_account`, `auth.login.locked`, `auth.login.blocked`) and from 429 hits. The alerts must themselves be aggregated per window. No new service and no external channel.

**New input from §7:** the aggregated `LoginFailureFloor` overrun warnings are a natural signal for D. A burst of overruns is what the saturation residual in §7.5 would look like.

Nothing of D is implemented in this branch.

## 9. Accepted residual: timing difference under saturation (Owner decision 2027-01-01)

**Decision.**

- Keep the start-up dummy-hash precomputation (§5) and the failed sign-in response floor (§7).
- **Accept** the high-concurrency timing difference (§7.5) as a documented residual risk for now.
- Do **not** add a concurrency limiter or equalised database writes (option B) at this stage.
- Authentication alerting (option D, §8) stays a separate tracked follow-up.

**Review findings recorded with this acceptance:**

- The independent focused security review found no Blocker or High issue.
- Its Medium (M1) is this residual, which existed before this branch.
- Its Lows are recorded here as follow-ups:
  - L1: no test guards against the wait being moved inside a database transaction;
  - L2: two timing assertions may be tight on slow runners;
  - L3: the first request after a process start can exceed the floor;
  - I3: the kiosk PIN path was not assessed in depth.

**9.1 When the difference re-appears**

- When refusals take longer than the floor, because Argon2 (libuv thread pool) and the database pool are saturated by concurrent admitted sign-in attempts.
- Measured on a 4 vCPU sandbox: equalised up to about 25 concurrent refusals; from about 50, the gap returns and queueing widens it (200 concurrent: unknown p50 679 ms, wrong password p50 1618 ms).
- Production has different CPU and pool sizes, so the threshold there is **UNVERIFIED**. It may be lower on a smaller instance.
- Also at the first request after a process start (about 320 ms against the 300 ms floor). No path dependence was seen in the small sample.

**9.2 Account-enumeration exposure**

- What leaks: whether an email belongs to an **existing active account** (unknown or unavailable accounts finish sooner than locked and wrong-password ones). Nothing else leaks: no password, no account detail, no session.
- Status codes, bodies and headers are identical on every refusal path, so timing under saturation is the only signal.
- To use it, an attacker must keep the server saturated while sampling, which needs many source IPs (see §9.3). Each sample is also a failed sign-in against the targeted account.
- While that happens, sign-in slows for everyone, overrun warnings are logged, and the failed sign-ins appear in the audit log.
- Current assessment: **Low** (not zero) for this deployment, with 8 employees and public staff emails. Attackers can often confirm account existence from public information anyway.

**9.3 Existing rate-limiter protections and their limits**

- **Protections:**
  - per IP: 50 admitted sign-in attempts per 15 minutes;
  - per account (email, whether or not it exists): 10 per 15 minutes;
  - global per-IP request limit: 300 per minute;
  - the 429 decision is made before any account lookup, is the same for every email, and is not delayed;
  - lockout after repeated wrong passwords.
- **Limits:**
  - the counters are in memory in one process (they reset on restart and are not shared if the API is ever scaled out);
  - a distributed source (many IPs) multiplies the per-IP budget;
  - the per-account limit caps samples per target email but not the number of target emails;
  - nothing limits the number of sign-ins in progress at once.

**9.4 Mitigation options (not implemented)**

1. A bound on sign-ins in progress: an in-process semaphore taken before any account lookup, sized near the Argon2 thread pool. Queueing then becomes the same on every path.
2. Option B: equal database work on every refusal path (for example, a matching write on the unknown-account path).
3. A higher floor, at the cost of slower refusals for real users (2000 ms hides the 200-concurrent case).
4. Option D: detection and alerting on bursts of refusals and overruns (§8).
5. Pre-warming the database pool at start-up (addresses the first-request overrun only). The API currently connects lazily by design, so this would change that behaviour.

**9.5 Reassessment requirement**

- Reassess this residual **after Imam attendance (Stage 1) and the January attendance exports are operational**, and no later than the Phase 1 closure review. At that point, decide between options 1, 2 and 4 above, or renewed acceptance.
- Reassess immediately if any of the following happens:
  - overrun warnings appear in production logs outside deployments;
  - the API is scaled to more than one instance;
  - sign-in is opened to a larger user population.
