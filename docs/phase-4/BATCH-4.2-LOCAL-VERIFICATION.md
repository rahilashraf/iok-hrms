# Phase 4, Batch 4.2 — Local Verification

**Final executable code verified: `414f136`** (run 4, the full suite, clean tree, after the Owner's closeout corrections, OPEN-DECISIONS §0e). Every later commit is documentation only. Run 3 verified the pre-closeout code `02a43ed` and is kept as history.

**Environment:**

- PostgreSQL 17 (Docker `iok-pg17`) and Node 24, with `CI=1`; dependencies as installed for 4.1B (`pnpm install --frozen-lockfile`; no dependency change in 4.2).
- Synthetic data only, in disposable databases: `iok_hrms_test` (recreated by check 06), `iok_hrms_e2e_test` (recreated by check 12) and per-suite scratch databases.
- No real device, PIN, pepper or secret. The kiosk suites use WebCrypto non-extractable P-256 keys generated per test and a pepper derived from a public label (refused in production).
- The Docker daemon had stopped before the closeout work began; the daemon and `iok-pg17` were restarted before any check ran.
- GitHub Actions were not triggered.

Every failure, interruption, skip and retry is recorded below.

## C. Run 4 (final, full suite) on `414f136` — closeout

**Targeted first** (as required): the corrected kiosk performance spec passed on its own (2/2; identify p50 23 / p95 27 ms sequential, 85 / 158 ms synchronized burst), and the interaction-token suites passed (`kiosk-authentication`, `kiosk-concurrency`, `route-protection`: 64/64; then `kiosk-authentication` 44/44 after the re-review fixes).

| #     | Check                                    | Result                                                                                                                                                      |
| ----- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                   | Pass                                                                                                                                                        |
| 02    | Lint                                     | Pass: 0 errors, 0 warnings                                                                                                                                  |
| 03    | Typecheck                                | Pass                                                                                                                                                        |
| 04    | Unit                                     | Pass: contracts 164, web 137, API 554 (**855/855**)                                                                                                         |
| 05–09 | Prisma, fresh DB, migrate, drift, status | Pass: schema valid; 45 migrations applied to a fresh database; "No difference detected"; up to date                                                         |
| 10    | Integration (fresh database)             | **1,346 passed, 0 failed, 1 skipped** of 1,347 (109 files, 869 s, started 04:14 UTC = 23:14 Toronto). The skip is the time-of-day RM3-C test (below)        |
| 10b   | Performance smoke                        | **14/14** (241 s); thresholds unchanged                                                                                                                     |
| 11    | Build                                    | Pass                                                                                                                                                        |
| 12    | Browser, first pass                      | **159/159** (6.6 min)                                                                                                                                       |
| 12b   | Browser, second pass (same database)     | **159/159** (6.4 min)                                                                                                                                       |
| 13    | Dependency audit, production             | "No known vulnerabilities found"                                                                                                                            |
| 13b   | Dependency audit, full                   | "No known vulnerabilities found"                                                                                                                            |
| 14    | Secret scan (gitleaks)                   | 412 commits scanned, no leaks                                                                                                                               |
| 15    | Backup and restore rehearsal             | Pass (11 checks)                                                                                                                                            |
| S31   | Phase 3 full-volume performance gate     | **10/10** (416 s); thresholds unchanged                                                                                                                     |
| 17    | Kiosk performance (corrected)            | **2/2**: sequential p50 20 / p95 25 ms; synchronized burst p50 69 / p95 139 ms, each asserted on its own; Argon2id verify p50 8 ms (correct, asserted true) |

**The skipped test, verified separately.** "RM3-C: a later JOINT holder duty in a started slot is cancelled only as the organization exception" (`schedules-slot-protection-corrections.int-spec.ts`) deliberately skips when its three-hour slot, started ten minutes ago, would cross local midnight in Toronto, which was the case at 23:14 Toronto. The file was run again on the same code at 05:12 UTC (00:12 Toronto): **9/9 passed, including RM3-C**, with no skip.

**Closeout mutants** (§2): M22–M26, all killed.

## 0. Run 3 (pre-closeout final) on `02a43ed` — history

| #     | Check                                    | Result                                                                                                                                   |
| ----- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | Format                                   | Pass                                                                                                                                     |
| 02    | Lint                                     | Pass: 0 errors, 0 warnings                                                                                                               |
| 03    | Typecheck                                | Pass                                                                                                                                     |
| 04    | Unit                                     | Pass: contracts 164, web 137, API 553 (**854/854**)                                                                                      |
| 05–09 | Prisma, fresh DB, migrate, drift, status | Pass: schema valid; **45 migrations** applied to a fresh database; "No difference detected"; up to date                                  |
| 10    | Integration (fresh database)             | **1,345/1,345 passed, 0 failed, 0 skipped** (109 files, 858 s, started 00:55 UTC). No test skipped, including the time-of-day RM3-C test |
| 10b   | Performance smoke                        | **14/14** (240 s); thresholds unchanged                                                                                                  |
| 11    | Build                                    | Pass                                                                                                                                     |
| 12    | Browser, first pass                      | **159/159** (6.6 min)                                                                                                                    |
| 12b   | Browser, second pass (same database)     | **159/159** (7.1 min)                                                                                                                    |
| 13    | Dependency audit, production             | "No known vulnerabilities found"                                                                                                         |
| 13b   | Dependency audit, full                   | "No known vulnerabilities found"                                                                                                         |
| 14    | Secret scan (gitleaks)                   | 405 commits scanned, no leaks                                                                                                            |
| 15    | Backup and restore rehearsal             | Pass (11 checks, no drift on the restored database)                                                                                      |
| S31   | Phase 3 full-volume performance gate     | **10/10** (460 s); thresholds unchanged                                                                                                  |
| 17    | Kiosk performance (new stage)            | **2/2**: identify p50 22 ms / p95 25 ms sequential; burst p50 32 ms / p95 47 ms; Argon2id verify p50 8 ms                                |

**Migrations:** fresh deployment (checks 06–09), upgrade of a populated Batch 4.1B database with existing rows unchanged and a repeat deploy that is a no-op (`kiosk-migration.int-spec.ts`), and drift ("No difference detected").

**Kiosk suites inside check 10:** `kiosk-authentication.int-spec.ts` 42/42, `kiosk-concurrency.int-spec.ts` 11/11, `kiosk-migration.int-spec.ts` 1/1, plus the updated `route-protection`, `attendance-policies`, `attendance-migration`, `migrations`, `phase2-acceptance`, `auth-login` and `documents-security` suites.

## 1. Earlier full runs (history; not evidence for the final code)

**Run 1 on `fb9e400` — stopped.**

- Check 01 (format) failed: `apps/api/src/app.factory.ts` (unformatted since the raw-body parser change) and four new or updated documents.
- The run was stopped deliberately during check 02, because the re-review had just raised RR-1 and RR-2 (BATCH-4.2-SECURITY-REVIEW §3), which changed code.
- Not counted as evidence.

**Run 2 on `0d93910` — complete, 4 integration failures.**

- Every check passed except 10 (integration): **1,341/1,345 passed, 4 failed, 0 skipped**. The 4 failures were deterministic expected-state checks in earlier suites that Batch 4.2 legitimately changes:
  1. `auth-login.int-spec.ts` (production cookie) and
  2. `documents-security.int-spec.ts` (production storage refusal): production mode refused the published synthetic kiosk pepper that `testConfig` supplies. These tests already replace the synthetic MFA key with a random one; they now also supply a random `KIOSK_PIN_PEPPER` (the production guard is unchanged).
  3. `migrations.int-spec.ts`: the audit table gained `audit_events_actor_device_idx`, and the staged DEVICE check was replaced by `audit_events_actor_device_id_fkey` (now asserted).
  4. `phase2-acceptance.int-spec.ts` (A18): the forbidden-name scan found `attendance_identities` and `attendance_number_reservations`; they were added to the authorized Phase 4 list with a comment, as Batch 4.1 did for the policy tables. No evidence, session, clock or timesheet table exists.
- No assertion was weakened. The four files then passed in isolation (58/58, then 12/12 for the migration file after the second correction).
- Checks 10b (14/14), 12 and 12b (159/159 each), 13, 13b, 14, 15, S31 (10/10) and the kiosk perf stage (2/2) passed in run 2 as well; run 3 repeats all of them on the final code.

**A flaky assertion found during targeted runs (fixed before run 2):** "the lock state survives an application restart" read the latest attempt by timestamp; the restarted app's kiosk does not advance the test clock, so its attempt could share the last wrong attempt's millisecond and the order was undefined. The assertion now counts outcomes exactly (1 `LOCKED_DEVICE`, 5 `WRONG_PIN`), which is stronger. Two consecutive runs of the file then passed (42/42 twice).

## 2. Mutation testing

Each mutant was applied alone, the named specs were run, and the file was restored (`run.py`; the working tree was verified clean afterwards). **Behavioural** = an API or service test failed on the wrong behaviour; **constraint** = a database constraint or trigger refused the state.

| Id   | Mutant                                                                                          | Result                    | Kind                                                                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M01  | Signature check bypassed                                                                        | Killed                    | Behavioural (3 tests)                                                                                                                                                                                                |
| M02  | Nonce not consumed (replay)                                                                     | Killed                    | Behavioural (26 tests)                                                                                                                                                                                               |
| M03  | Revoked status accepted at authentication                                                       | Killed                    | Behavioural                                                                                                                                                                                                          |
| M04  | Stale credential version accepted in the operation transaction                                  | **Survived, then killed** | Survived the first run (no test covered the authenticate → transaction window). New test "a rotation or revocation committed after authentication refuses the operation transaction"; killed on re-run (behavioural) |
| M05  | Stale credential version accepted at authentication                                             | Killed                    | Behavioural                                                                                                                                                                                                          |
| M06  | Enrollment code lookup without the PENDING status filter                                        | Survived                  | **Equivalent mutant**: the code hash is cleared on use, and the `kiosk_devices` state CHECK forbids an enrollment code on a non-PENDING device, so no reachable state differs. See M06b                              |
| M06b | Enrollment code not cleared on use                                                              | Killed                    | **Constraint** (state CHECK refuses ACTIVE with a code; 19 tests)                                                                                                                                                    |
| M07  | PIN verification bypassed                                                                       | Killed                    | Behavioural (integration and concurrency)                                                                                                                                                                            |
| M08  | PIN-manager partial coverage allowed                                                            | Killed                    | Behavioural                                                                                                                                                                                                          |
| M09  | Suspension ignored at identify                                                                  | Killed                    | Behavioural                                                                                                                                                                                                          |
| M09b | Suspension ignored at token validation                                                          | Killed                    | Behavioural                                                                                                                                                                                                          |
| M10  | Person-wide lock without the 3-device rule                                                      | Killed                    | Behavioural                                                                                                                                                                                                          |
| M11  | Eligibility omitted                                                                             | Killed                    | Behavioural                                                                                                                                                                                                          |
| M12  | Token device binding omitted                                                                    | Killed                    | Behavioural                                                                                                                                                                                                          |
| M12b | Token PIN-version binding omitted                                                               | Killed                    | Behavioural                                                                                                                                                                                                          |
| M13  | Token expiry ignored                                                                            | Killed                    | Behavioural                                                                                                                                                                                                          |
| M14  | Age-protected display name widened                                                              | Killed                    | Behavioural                                                                                                                                                                                                          |
| M15  | DEVICE actor id dropped from audit rows                                                         | Killed                    | **Constraint** (`audit_events_actor_check`; 19 tests)                                                                                                                                                                |
| M16  | DEVICE actor foreign key removed from the migration                                             | Killed                    | **Constraint/schema** (migration upgrade test)                                                                                                                                                                       |
| M17  | Minor's name shown in a lockout notice without `read_minors`                                    | Killed                    | Behavioural (review M2 test)                                                                                                                                                                                         |
| M18  | Device name shown to PIN-only readers                                                           | Killed                    | Behavioural (review M2 test)                                                                                                                                                                                         |
| M19  | Notice read-time authorization removed                                                          | Killed                    | Behavioural (review M2 test)                                                                                                                                                                                         |
| M20  | Refused-request logging cap removed                                                             | Killed                    | Behavioural (review M1 test)                                                                                                                                                                                         |
| M21  | Refusal spike reuses `DEVICE_THROTTLED` (alert masking)                                         | Killed                    | Behavioural (re-review RR-2 assertion)                                                                                                                                                                               |
| M22  | Interaction-token digest removed from the verified signed text (closeout)                       | Killed                    | Behavioural (substituted-token cases; 3 tests)                                                                                                                                                                       |
| M23  | Interaction header accepted on token-less routes (closeout)                                     | **Survived, then killed** | Survived the first run (the heartbeat case also signed the token, so the signature check refused it). Strengthened with an unsigned-header case; killed on re-run (behavioural)                                      |
| M24  | Body accepted alongside the token on `end-interaction` (closeout, controller check; superseded) | Killed                    | Behavioural. The check later moved into authentication (M26)                                                                                                                                                         |
| M25  | Unsigned (non-JSON or uncaptured) body accepted (closeout review C-M1)                          | Killed                    | Behavioural (the refused request would have consumed the nonce)                                                                                                                                                      |
| M26  | Body accepted on no-body routes (closeout review C-M1)                                          | Killed                    | Behavioural (2 tests)                                                                                                                                                                                                |

## 3. Concurrency (deterministic barriers)

`kiosk-concurrency.int-spec.ts` (11 tests) uses `pg_stat_activity` lock-wait barriers: revocation versus authentication (both orders), rotation versus an old-key request, PIN reset and suspension versus identification, concurrent wrong PINs (exactly five count), a right PIN queued behind a threshold-triggering wrong PIN, PIN authority revoked during issuance, the last token action (one winner) and two Persons racing for one number. Plus, in the main suite: racing enrollment code and racing nonce.

## 4. Performance

`kiosk-performance.perf-spec.ts`, corrected at the closeout (BATCH-4.2-NOTES §8): final run 4 measured identify p50 20 ms / p95 25 ms sequential and 69 / 139 ms in the synchronized burst, each asserted on its own (target p50 ≤ 250 ms, p95 ≤ 600 ms); Argon2id verify p50 8 ms (correct PIN, asserted true) and 7 ms (wrong PIN). Earlier, uncorrected measurements (staggered burst): 27 / 33 and 44 / 61 ms. Argon2id parameters unchanged. The Phase 3 smoke (10b) and S31 thresholds are unchanged.

## 5. Dependencies

No dependency was added, removed or upgraded. Both audits report "No known vulnerabilities found". This does **not** resolve the bundled residuals carried from 4.1B: Prisma's CLI bundle still embeds `effect` 3.20.0, and Next.js's bundled `minimatch` remains; both stay open (BATCH-4.2-NOTES R-4.2-6).
