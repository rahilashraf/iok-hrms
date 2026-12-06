# Phase 4, Batch 4.6-min A — Local Verification

All runs were local, at $0, against a disposable PostgreSQL 17 container with synthetic data only. No GitHub Actions were triggered manually. The four Phase 4 performance gates **remain open**: nothing here closes or waives them, and no threshold, workload, fixture or measurement was changed.

## 1. Verification run

The full sequence (`install → format → lint → typecheck → unit → migrate validate/deploy/redeploy/drift/status → integration → perf smoke → build → audit → e2e → gitleaks`) was run on the branch.

| Step                              | Result                                                             |
| --------------------------------- | ------------------------------------------------------------------ |
| Install (frozen lockfile)         | Pass. No dependency changes.                                       |
| Format check                      | First run failed on two docs; fixed with prettier, passes.         |
| Lint, typecheck                   | Pass.                                                              |
| Unit                              | contracts 174, web 185, api 628: all pass.                         |
| Migrations                        | validate, deploy, redeploy (no-op), drift (none) and status: pass. |
| Integration (full)                | First run 1601 passed, 2 failed (§2). After the fixes: see §2.     |
| Performance smoke                 | 14/14 pass.                                                        |
| Build                             | Pass.                                                              |
| `pnpm audit`                      | No known vulnerabilities.                                          |
| E2E (Playwright, Chromium)        | 171 passed.                                                        |
| gitleaks (full history, all refs) | 563 commits scanned, no leaks.                                     |
| Mutation testing                  | 22 mutants: 21 killed, 1 equivalent (security review §3).          |

## 2. Failures found and fixed

1. **`attendance-day-read.int-spec.ts`, AT77 parity case.** Signing in the same MFA actor twice inside one 30-second TOTP step is refused (one-time code reuse). The test now advances its manual clock 31 s before each sign-in. Test-only; the product behaviour is correct.
2. **`phase2-acceptance.int-spec.ts`, A18.** The allowlist of attendance-policy tables did not include the new `attendance_correction_requests` table. It was added with a comment. The check itself was not relaxed.

Both specs then passed (40/40). Final full integration run on a freshly created database (`pnpm test:integration`, including the database guard and `prisma migrate deploy`): **124 files, 1603 tests, all passed.** A rerun on the same database without resetting it gave 3 failures in `people*.int-spec.ts`. Those specs, unchanged from `main`, use fixed synthetic work phone numbers, so the second run's Persons match the first run's as duplicates (`409`). They pass on a fresh database; this is a property of the existing specs, not of Batch A.

## 3. Paired performance comparison against `main` (§0n(a))

Derivation performance spec: two AB pairs, then four in ABBA order, alternating main and branch runs on the same machine with nothing else running. Earlier runs disturbed by a concurrent typecheck and lint were discarded.

| Run (order)   | main full / backlog (PD/s) | branch full / backlog (PD/s) | main p95 / branch p95 per Person-day (ms) |
| ------------- | -------------------------- | ---------------------------- | ----------------------------------------- |
| Pair 1        | 47 / 47                    | 39 / 40                      | 24.8 / 30.3                               |
| Pair 2        | 40 / 42                    | 39 / 43                      | 30.6 / 29.3                               |
| Pair 3        | 46 / 47                    | 43 / 44                      | 25.5 / 26.5                               |
| Pair 4        | 38 / 40                    | 39 / 41                      | 31.3 / 31.0                               |
| Pair 5        | 39 / 38                    | 30 / 38                      | 28.8 / 42.0                               |
| Pair 6        | 39 / 40                    | 41 / 41                      | 30.6 / 32.3                               |
| Mean (median) | 41.5 (39.5) / 42.3         | 38.5 (39) / 41.2             | 28.6 / 31.9                               |

- Both `main` and the branch fail the ≥ 50 Person-days/s gates on this machine; this is the known open gate, not a branch effect.
- Backlog throughput is essentially equal. Full-derivation medians are equal (39.5 vs 39); the branch mean is lower mainly because of one outlier run (30), and the spread within each side (38–47) is larger than the difference.
- Per-Person-day p95 is higher on the branch on average (31.9 vs 28.6 ms), again driven by the same outlier run (42.0); without it the sides are within 1 ms.
- Presence performance (two pairs): the branch's first run passed every presence target and `main`'s did not; in the second pair both failed with near-identical numbers.
- The only change on the derivation path is one `IF` in the exception guard trigger that runs only when an exception's status changes to RESOLVED or DISMISSED, which derivation does not do.

**Verdict: inconclusive.** No regression is demonstrated, but local noise is too large to prove its absence at the required confidence. This is reported, not waived; §0n(a) stays to be confirmed by the Owner.

## 4. Not done

- No CI reruns or manual workflow runs; CI runs automatically on the Draft PR only.
- No deployment, no production or pilot data, no paid resources.

## 5. Re-verification after the Owner review changes (OPEN-DECISIONS §0p), head `b977d98`

Full sequence on freshly created databases, all passing: format, lint, typecheck; unit (contracts 174, web 185, api 637); migrations validate, deploy, redeploy (no-op), drift (none), status; **integration 124 files, 1615 tests**; performance smoke 14/14; build; `pnpm audit` (no known vulnerabilities); E2E 171 passed; gitleaks over the full history (567 commits, no leaks). Automatic CI on `b977d98`: all three checks passed.

**Paired performance comparison (§0p item 5).** The §0p changes touch one function that also runs on measured paths: `redactFreeText` (audit details) now returns early for a value that is exactly a UUID. So the derivation and presence specs were compared again against `main` `8b9c4a5`, in ABBA order, quietly (the machine was slower than in §3; compare within this section only).

| Metric                                      | `main`                 | branch                 |
| ------------------------------------------- | ---------------------- | ---------------------- |
| Derivation full / backlog (PD/s), 2 pairs   | 36 / 37, 32 / 26       | 32 / 34, 37 / 34       |
| Derivation per-Person-day p95 (ms)          | 35.3, 40.3             | 41.8, 33.0             |
| Presence Person-lock hold p95 (ms), 4 pairs | 20.3, 19.1, 21.9, 24.8 | 22.3, 21.4, 18.2, 18.0 |
| PRESENCE_CONFIRM capture p95 (ms)           | 44.3, 42.8, 37.9, 42.6 | 59.9, 45.7, 41.2, 59.5 |
| Presence consumer throughput (/s)           | 39, 38, 45, 37         | 40, 38, 41, 41         |

- Both sides fail the same gate assertions on this machine (presence lock hold ≤ 15 ms, presence consumer throughput, derivation ≥ 50 PD/s): the known open gates.
- Derivation and lock-hold figures overlap fully. Capture p95 is higher on the branch in two of four runs (59.9, 59.5) while the other two match `main`; a p95 of 200 samples is sensitive to single pauses, and the only branch change on that path is one regular-expression test per audit string.

**Verdict: inconclusive, as before.** No consistent regression is shown, and equivalence is not claimed. The four gates and P4-R4 remain open; this is not performance acceptance (§0p item 5).

## 6. Final Owner security decisions (OPEN-DECISIONS §0q)

### 6.1 Paired performance comparison against `main` `8b9c4a5`

The §0q changes touch two measured paths:

- **Exception id generation** (`randomUUID()` instead of `uuid7(now)`), on capture, detection, presence and derivation;
- **Manual-entry authorization** (two history queries under the shared lock), on `POST /attendance/events`.

The capture, jobs, presence and derivation performance specs were therefore run against `main` in ABBA order (main, branch, branch, main), quietly, on the same machine. No threshold, workload, fixture or measurement was changed. Compare within this section only.

| Metric                                                           | `main` (run 1, run 2)                                 | branch (run 1, run 2)    |
| ---------------------------------------------------------------- | ----------------------------------------------------- | ------------------------ |
| Capture Person-lock hold p95 (ms; gate ≤ 15)                     | 23.1, 25.8                                            | 20.1, 15.4               |
| Capture CLOCK_IN p50 / p95 (ms; gate ≤ 150 / ≤ 400)              | 22.0 / 27.0, 34.8 / 47.1                              | 22.8 / 32.6, 24.8 / 34.2 |
| Manual entry `POST /attendance/events` p50 / p95 (ms; not gated) | 19.9 / 28.6, 20.7 / 28.4                              | 22.2 / 33.5, 21.6 / 36.4 |
| Physical recompute (Person-days/s; gate ≥ 50)                    | 50 (49.7), 42                                         | 44, 50                   |
| Missing clock-out detection, 400 sessions (ms; gate ≤ 5,000)     | not reached (the spec stops at the recompute failure) | not reached, 2,790       |
| Presence Person-lock hold p95 (ms; gate ≤ 15)                    | 20.3, 20.7                                            | 19.0, 16.8               |
| PRESENCE_CONFIRM capture p95 (ms)                                | 40.5, 42.4                                            | 38.3, 39.1               |
| Presence consumer (Person-days/s; gate ≥ 50)                     | 43, 42                                                | 44, 43                   |
| Derivation full / backlog (Person-days/s; gate ≥ 50)             | 37 / 39, 36 / 37                                      | 36 / 36, 34 / 33         |
| Derivation per-Person-day p95 (ms)                               | 33.3, 37.1                                            | 37.2, 40.5               |

**Gates:**

- Both sides fail the same gate assertions on this machine: lock hold ≤ 15 ms, throughput ≥ 50. These are the known open gates.
- One branch jobs run passed every jobs assertion, including recompute at 50/s and detection in 2.8 s, which `main` did not reach in these runs. This is noise, not an improvement.

**Exception ids:**

- Capture, presence and lock-hold figures overlap.
- Derivation is 1–4 Person-days/s lower on the branch, inside the spread seen in §3 and §5 (33–47).
- No consistent regression is shown.

**Manual entry:**

- **This is the one consistent difference:** about +1.5 ms at p50 and +5–8 ms at p95 on the branch, in both runs.
- It is consistent with the two added history queries (the account's link audit rows and the Person's unattributable records).
- The metric has no threshold and stays far inside every capture-style limit. It is reported, not waived.
- If it matters, the link-history table design (PR56-LINK-HISTORY-DESIGN.md) replaces the audit scan with an index lookup.

**Verdict:** inconclusive for the gates, as before. There is a small, likely real latency cost on manual entry, which no gate covers. The four gates and P4-R4 remain open; this is not performance acceptance (§0p item 5 deferral unchanged).

### 6.2 Full verification on the final code commit `fee195d`

Freshly created databases, synthetic data only, $0. Every step passed:

- format, lint, typecheck;
- unit tests: contracts 174, web 185, api 637;
- migrations: validate, deploy, redeploy (no-op), drift (none), status;
- **integration: 124 files, 1627 tests**;
- performance smoke: 14/14;
- build;
- `pnpm audit`: no known vulnerabilities;
- E2E (Playwright, Chromium): 171 passed;
- gitleaks over the full history: 571 commits, no leaks.

No migration was added in §0q. Automatic CI on `fee195d`: see the PR.

**A failure found and fixed on the way.** The first push of the review fixes (`f51e9aa`) failed CI lint on an unsafe `any` spread in the relink race test (`@typescript-eslint/no-unsafe-*`). The assertion was rewritten, not suppressed. `fee195d` passes lint locally and in the steps above.

## 7. Final security closure (OPEN-DECISIONS §0r)

### 7.1 Full verification on the final code commit `56cbcbc`

Fresh databases, synthetic data, local PostgreSQL 17, $0. Every step passed.

| Step                                                      | Result                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| Install (frozen lockfile), format, lint, typecheck, build | Pass                                                                  |
| Unit tests                                                | contracts 174, web 185, api 637                                       |
| Migrations: validate, deploy, redeploy, drift, status     | Pass                                                                  |
| Integration (fresh DB)                                    | 124 files, **1639 tests**, all pass (1627 at `fee195d`; +8 F2, +4 F5) |
| Perf smoke                                                | 14/14                                                                 |
| E2E (Playwright, real API)                                | 171 passed                                                            |
| `pnpm audit --prod --audit-level high`                    | No known vulnerabilities                                              |
| gitleaks (full history)                                   | 574 commits, no leaks                                                 |

The earlier run on `8369721` passed the same steps up to the audit (integration 1638). Its E2E step was stopped by a local time limit, not by a failure. GitHub CI (automatic only) passed all three jobs on `8369721` and `56cbcbc`.

### 7.2 Mutation checks

| Mutation                                               | Result                                                               |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| PIN administration history reduced to the current link | 5 of the original 7 F2 tests fail                                    |
| Shared access lock skipped                             | The lock test fails                                                  |
| Protected rejection audit skipped                      | 3 of 4 F5 tests fail (the revocation test still passes, as expected) |
| Audit failure swallowed                                | The rollback test fails                                              |

### 7.3 Performance

F2 and F5 change only the identity administration and reject routes, which no gate measures. Kiosk identify, capture, presence, jobs and derivation are unchanged, so no new paired run was made. The manual-entry overhead of the §0q history check stays as measured in §6.1: about +1.5 ms at p50 and +5–8 ms at p95 in development, not gated. The four gates and P4-R4 remain open under the development-only deferral. No threshold was changed, and no reference-hardware acceptance is claimed.
