# P1-B2 / SF-2 — login timing-equalisation test: investigation and disposition

- **Authorized:** 2027-01-01, Owner "Phase 1 — Finalized completion plan and development authorization" (P1-B2): keep the bounds and intent, distinguish environmental variance from an application regression, repeatable evidence, no weakening, retries or skips, document the disposition.
- **Baseline:** `main` `80106918fbbebabb15ae6872e217730c5f3879fc`. Branch `feature/p1b2-sf2-login-timing`.
- **Change:** `apps/api/test/auth-login.int-spec.ts`, one test, made statistically robust with the **same 0.33–3 bounds**. No application code change.

## 1. The failure

`auth-login.int-spec.ts`, "takes comparable time for unknown accounts and wrong passwords": the median of 5 unknown-account logins divided by the median of 5 wrong-password logins must lie strictly between 0.33 and 3. It failed once on GitHub Actions (PR #95, run 52891456448, attempt 1) with a ratio of **0.224**. The single authorized rerun passed with nothing changed, and earlier and later runs on the same authentication code passed.

## 2. What the two paths do (`auth.service.ts`, `login`)

| Step                             | Unknown account                                                    | Wrong password                                       |
| -------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| Rate limits, user lookup         | yes                                                                | yes                                                  |
| Lockout claim (`UPDATE users …`) | no                                                                 | yes, one statement                                   |
| Argon2 verification              | `verifyDummy`: a dummy hash made with the same `ARGON2_PARAMETERS` | `verify` against the stored hash                     |
| Audit `auth.login.failed`        | yes                                                                | yes                                                  |
| Audit `auth.login.locked`        | no                                                                 | only on the attempt that reaches the threshold (5th) |

The dummy hash is created lazily, so the **first** unknown-account sign-in in a process also pays for one hash (about 38 ms measured). This makes that one request slower, never faster. The test runs after other unknown-account requests in the same file, so it always measures the warm path.

## 3. Measurements (local, synthetic accounts, Docker PostgreSQL 17, 4 CPUs)

The measurements used a scratch harness, not committed, that drives the real application. Medians are in milliseconds.

| Condition                                | Argon2 real / dummy | Lockout claim | Unknown login | Wrong-password login | Ratio, 5-sample test (p10–max, 20–40 runs) | Ratio, 15-sample variant (p10–max) |
| ---------------------------------------- | ------------------- | ------------- | ------------- | -------------------- | ------------------------------------------ | ---------------------------------- |
| Idle                                     | 14.6 / 15.1         | 2.5           | 23.2          | 29.0                 | 0.63–0.99, 0 failures                      | not measured                       |
| Database write load (pgbench, 8 clients) | 15.5 / 15.5         | 3.5           | 25.5          | 30.8                 | 0.68–1.40, 0 failures                      | not measured                       |
| CPU contention (4 busy processes)        | 11.8 / 11.7         | —             | 26.4          | 31.3                 | 0.67–1.38, 0 failures                      | 0.78–1.07, 0 failures              |

Findings:

1. **Argon2 equalisation holds.** The dummy and real verifications cost the same under every condition.
2. **A small structural difference exists.** The wrong-password path is about 5–6 ms slower, because of the lockout claim and its commit. The ratio therefore sits around 0.8, not 1. This is existing design, not a regression. It is recorded as a residual in §6.
3. **0.224 was not reproduced** in more than 100 local ratio evaluations (80 with the 5-sample test, 40 with the 15-sample variant, plus 20 runs of the changed test) under idle, database-load and CPU-load conditions. Extra commits on the wrong-password path cannot by themselves push the ratio much below about 0.5. A value of 0.224 needs a transient stall (runner CPU steal, I/O or garbage collection) during at least 3 of the 5 wrong-password samples. With only 5 samples per path, one such stall can decide a median. **Disposition: environmental variance, amplified by the small sample, not an application regression.**
4. The test did not check response status. A sample answered by something other than the ordinary refusal (for example a 429 from a rate limiter) takes 1–5 ms and would skew the ratio without being noticed. The scratch harness hit exactly this when it exceeded the global limit. It cannot happen in the real test, which sends about 20 requests, well below the limit of 300 a minute, but the test should prove it.

## 4. Change

The test keeps its intent and its bounds (`> 0.33` and `< 3`). It now:

- runs one untimed warm-up of each path;
- takes **15 interleaved samples per path** instead of 5. Three accounts take 5 wrong passwords each, so no account passes the lockout threshold and every sample is the real wrong-password path, including the attempt that locks an account, exactly as before;
- asserts that **every** sample is `401 INVALID_CREDENTIALS`, so a different response can never be counted as a timing sample.

There are no retries, no skip, and no change to the bounds or the timeout. Measured with the new sampling, the ratio spread under CPU contention narrows from 0.67–1.38 to 0.78–1.07, moving the distribution away from both bounds.

## 5. Verification

| Check                                                             | Result                                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `auth-login.int-spec.ts`, 10 runs, idle                           | 10/10 pass (18/18 each)                                                                   |
| `auth-login.int-spec.ts`, 10 runs, CPU contention                 | 10/10 pass (18/18 each)                                                                   |
| **Mutation:** `verifyDummy` made to skip Argon2 (local, reverted) | The test **fails** 3/3, ratio 0.28 / 0.31 / 0.28, so it still detects a lost equalisation |
| Typecheck, lint, format                                           | Pass                                                                                      |
| Full CI                                                           | On the Draft PR head                                                                      |

## 6. Residuals and decisions for the Owner

- **R1 — detection margin (decision).** The mutation check fails only narrowly (about 0.3 against 0.33), because on fast hardware the database work is a large share of the request. Tightening the lower bound, for example to 0.5, would catch a lost equalisation reliably: the 10th percentile of normal runs measured here was 0.63–0.78, although the minimum was not recorded, so a bound should be set from a larger sample. The bounds were kept as instructed; tightening them is an Owner decision.
- **R2 — about 5 ms structural difference (decision).** The wrong-password path is consistently slower by one database write. An attacker would need many samples per email address to see it. The per-account limit (10 per 15 minutes) and per-IP limit (50 per 15 minutes) make that slow, and network jitter is larger than 5 ms. Removing it would need a matching write on the unknown-account path, which is a design change that needs approval. **Recommendation:** accept and record it.
- **R3 — cold dummy hash (optional).** The first unknown-account sign-in after the API starts is about 38 ms slower. Precomputing the dummy hash at start-up would remove this. The change is small but touches authentication code, so it has not been made without approval.
