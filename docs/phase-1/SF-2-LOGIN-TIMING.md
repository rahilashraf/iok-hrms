# P1-B2 / SF-2 — login timing-equalisation test: investigation and disposition

- **Authorized:** 2027-01-01, Owner "Phase 1 — Finalized completion plan and development authorization" (P1-B2): keep the bounds and intent, distinguish environmental variance from an application regression, repeatable evidence, no weakening, retries or skips, document the disposition.
- **Baseline:** `main` `80106918fbbebabb15ae6872e217730c5f3879fc`. Branch `feature/p1b2-sf2-login-timing`.
- **Change:** `apps/api/test/auth-login.int-spec.ts` only.
  - The timing test is made statistically robust, with the **same 0.33–3 bounds**.
  - A new deterministic test checks that every failure path runs exactly one Argon2 verification.
  - There is no application code change.

## 1. The failure

`auth-login.int-spec.ts`, "takes comparable time for unknown accounts and wrong passwords": the median of 5 unknown-account logins divided by the median of 5 wrong-password logins must lie strictly between 0.33 and 3. It failed once on GitHub Actions (PR #95, run 52891456448, attempt 1) with a ratio of **0.224**. The single authorized rerun passed with nothing changed, and earlier and later runs on the same authentication code passed.

## 2. What the two paths do (`auth.service.ts`, `login`)

| Step                             | Unknown account                                                    | Wrong password                                                                           |
| -------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Rate limits, user lookup         | yes                                                                | yes                                                                                      |
| Lockout claim (`UPDATE users …`) | no                                                                 | yes, one statement                                                                       |
| Argon2 verification              | `verifyDummy`: a dummy hash made with the same `ARGON2_PARAMETERS` | `verify` against the stored hash                                                         |
| Audit `auth.login.failed`        | yes                                                                | yes                                                                                      |
| Audit `auth.login.locked`        | no                                                                 | on each allowed attempt at or above the threshold; in this test, the 5th of each account |

The dummy hash is created lazily, so the **first** unknown-account sign-in per application instance also pays for one hash (about 38 ms measured). This makes that one request slower, never faster. The test runs after other unknown-account requests in the same file, so it always measures the warm path.

## 3. Measurements (local, synthetic accounts, Docker PostgreSQL 17, 4 CPUs)

The measurements used a scratch harness that drives the real application. It was not committed, so these numbers are local evidence and cannot be rerun from the repository. The reproducible evidence is in §5: the changed tests and the mutation check. Medians are in milliseconds.

| Condition                                | Argon2 real / dummy | Lockout claim | Unknown login | Wrong-password login | Ratio, 5-sample test (p10–max, 20–40 runs) | Ratio, 15-sample variant (p10–max) |
| ---------------------------------------- | ------------------- | ------------- | ------------- | -------------------- | ------------------------------------------ | ---------------------------------- |
| Idle                                     | 14.6 / 15.1         | 2.5           | 23.2          | 29.0                 | 0.63–0.99, 0 failures                      | not measured                       |
| Database write load (pgbench, 8 clients) | 15.5 / 15.5         | 3.5           | 25.5          | 30.8                 | 0.68–1.40, 0 failures                      | not measured                       |
| CPU contention (4 busy processes)        | 11.8 / 11.7         | —             | 26.4          | 31.3                 | 0.67–1.38, 0 failures                      | 0.78–1.07, 0 failures              |

Findings:

1. **Argon2 equalisation holds.** The dummy and real verifications cost the same under every condition.
2. **A small structural difference exists.** The wrong-password path is about 5–6 ms slower, because of the lockout claim and its commit. The ratio therefore sits around 0.8, not 1. This is existing design, not a regression. It is recorded as a residual in §6.
3. **0.224 was not reproduced** in more than 100 local ratio evaluations (80 with the 5-sample test, 40 with the 15-sample variant, plus 20 runs of the changed test) under idle, database-load and CPU-load conditions. Extra database work on the wrong-password path cannot by itself push the ratio much below about 0.5. This is reasoning, not a measurement: if each statement-and-commit costs c and Argon2 costs A, the ratio is roughly (A + c) / (A + 2c), which tends to 0.5 as c grows. A value of 0.224 needs a transient stall (runner CPU steal, I/O or garbage collection) during at least 3 of the 5 wrong-password samples. With only 5 samples per path, one stall spanning 3 samples can decide a median. **Disposition: environmental variance, amplified by the small sample, not an application regression.**
4. The test did not check response status. A sample answered by something other than the ordinary refusal (for example a 429 from a rate limiter) takes 1–5 ms and would skew the ratio without being noticed. The scratch harness hit exactly this when it exceeded the global limit. It cannot happen in the real test. This file raises the login-specific limits (1,000 per account and 10,000 per IP), so only the global limit of 300 a minute per application applies. The file sends about 58 requests to its application, 32 of them from the changed timing test. The test should still prove that every sample was an ordinary refusal.

## 4. Change

The test keeps its intent and its bounds (`> 0.33` and `< 3`). It now:

- runs one untimed warm-up of each path;
- takes **15 interleaved samples per path** instead of 5. Three accounts take 5 wrong passwords each, so no account passes the lockout threshold and every sample is the real wrong-password path, including the attempt that locks an account, exactly as before;
- alternates which path is measured first in each pair;
- asserts that **every** sample is `401 INVALID_CREDENTIALS`, so a different response can never be counted as a timing sample;
- pins `LOGIN_LOCKOUT_THRESHOLD` at its default of 5 for this file, and checks after sampling that each account has exactly 5 failures and is locked. This proves that every wrong-password sample took the claimed path; a blocked attempt also returns `401`, so the status check alone could not.

A new test, **"runs exactly one Argon2 verification on every failure path"**, covers six cases: unknown account, wrong password, invited account, password reset required, no credential, and locked account. In each case it spies on `PasswordHasher.verify` (through which `verifyDummy` also verifies) and asserts exactly one call that returns `false`. Unlike the timing test, it is deterministic: it does not depend on hardware speed, so it catches a lost equalisation on any runner.

There are no retries, no skip, and no change to the bounds or the timeout. Measured with the new sampling, the ratio spread under CPU contention narrows from 0.67–1.38 to 0.78–1.07, moving the distribution away from both bounds.

## 5. Verification

| Check                                                                                                           | Result                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-login.int-spec.ts`, first head (timing change only), 10 runs idle and 10 under CPU contention             | 20/20 pass (18/18 each)                                                                                                                                                                                                      |
| Same, final head (with the review changes and the deterministic test), 10 runs idle and 10 under CPU contention | 20/20 pass (19/19 each)                                                                                                                                                                                                      |
| **Mutation:** `verifyDummy` made to skip Argon2 (local, reverted)                                               | First head: the timing test fails 3/3 (ratio 0.28 / 0.31 / 0.28). Final head: the timing test fails (0.27), and the deterministic test fails with "unknown account: expected `verify` to be called 1 times, but got 0 times" |
| Typecheck, lint, format                                                                                         | Pass                                                                                                                                                                                                                         |
| Full CI                                                                                                         | Recorded in the PR for the final head                                                                                                                                                                                        |

## 6. Residuals and decisions for the Owner

- **R1 — detection margin (decision).** The mutation check fails only narrowly (about 0.3 against 0.33), because on fast hardware the database work is a large share of the request. Tightening the lower bound, for example to 0.5, would catch a lost equalisation reliably: the 10th percentile of normal runs measured here was 0.63–0.78, although the minimum was not recorded, so a bound should be set from a larger sample. The bounds were kept as instructed; tightening them is an Owner decision. The new deterministic test (§4) now guards equalisation independently of hardware speed, so R1 affects only the timing test's own sensitivity. **Owner decision (2027-01-01):** keep the 0.33–3 bounds and the deterministic verification test.
- **R2 — about 5 ms structural difference (decision).** The wrong-password path is consistently slower by one database write. An attacker would need many samples per email address to see it (roughly 100 at 10 ms of noise). The per-account limit (10 per 15 minutes) and per-IP limit (50 per 15 minutes) make that slow, but network jitter alone does not make it impossible: averaging removes jitter. **Owner decision (2027-01-01):** record this residual (risk Low, not zero) without assuming jitter prevents exploitation; follow-up work (start-up dummy hash and a minimum failed sign-in response time, SF-2 option A) is on a separate branch and is not part of this change.
- **R3 — cold dummy hash (optional).** The first unknown-account sign-in after the API starts is about 38 ms slower. Precomputing the dummy hash at start-up would remove this. The change is small but touches authentication code, so it has not been made without approval.

## 7. Independent review (2027-01-01)

A read-only review of the first head (`5900d7d`) found no Blocker. It confirmed that every sample runs the same code path as before, that the median is correct for 15 samples, and that no rate limit can trigger. Its findings and their dispositions:

| Finding                                                                                                | Disposition                                                                                |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| High (pre-existing): the timing test only narrowly detects a lost equalisation                         | Added the deterministic one-Argon2-verification test (§4); R1 remains an Owner decision    |
| Medium: the test silently assumes a lockout threshold of at least 5, which the environment could lower | Threshold pinned for this file; per-account failure count and lock asserted after sampling |
| Medium: the doc said the test sends about 20 requests                                                  | Corrected (§3, finding 4)                                                                  |
| Medium: the harness evidence cannot be rerun from the repository                                       | Stated plainly (§3); the reproducible evidence is the tests and the mutation check (§5)    |
| Low: the lock-audit wording, the "one stall" wording, the unsupported 0.5 claim, "per process"         | Corrected (§2, §3)                                                                         |
| Info: the unknown-account sample always ran first in each pair                                         | Order now alternates                                                                       |
| Info: the CI row was a placeholder                                                                     | CI is recorded in the PR for the final head                                                |
