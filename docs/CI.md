# Continuous integration

The workflow is `.github/workflows/ci.yml`. It runs on every pull request and on pushes to `main`. Since 2026-12-31 the integration and browser suites are sharded (see "Sharded integration and browser suites" below). The four checks reviewers look for keep their names:

1. **Lint, typecheck, test, migrate, build:** an aggregate job. It passes only if both of these passed:
   - **Static checks, unit tests, migrations, build:** the shard-plan check, format check, lint, typecheck, unit tests, Prisma validate, migrations against the guarded test database, drift check, the build, and the blocking production dependency-audit gate (see "Dependency audit gate");
   - **Integration tests (shard 1–4 of 4):** the integration suite, split into four shards, each on its own runner and PostgreSQL service.
2. **Scheduling performance smoke:** the step "Scheduling performance smoke (dedicated stage)" (`pnpm test:perf:smoke`, `PERF_TIMING_MODE=diagnostic`), on its own PostgreSQL service. It was a step of job 1 until 2026-12-10 (see below).
3. **Browser tests (Playwright, real API):** an aggregate job that passes only if **Browser tests (shard 1–2 of 2)** all passed.
4. **Secret scan:** gitleaks over the full history.

All four must pass. A failed, cancelled or skipped shard fails its aggregate. The repository has no branch protection, so no required-check list needs updating; reviewers check that all four named checks passed on the PR head.

## Dependency audit gate

Owner decision D12 (2026-12-31), implemented in Phase 1 batch P1-B3 after SF-1 removed the last high advisory. The step **Dependency audit gate (production, blocking)** in the static job runs `scripts/ci/dependency-audit-gate.mjs`. It first runs a self-test against synthetic fixtures, then gates `pnpm audit --prod --json --audit-level low --registry https://registry.npmjs.org/` (the explicit level and registry override any `.npmrc` setting, so a registry setting cannot redirect the audit). The audit is stopped after 5 minutes.

- **Blocks:** any **high** or **critical** advisory in a production dependency, unless a valid exception in `security/dependency-audit-exceptions.json` covers it.
- **Reports, never discards:** low and moderate advisories are listed in the step log and do not fail the build.
- **Fails closed:**
  - `pnpm audit` cannot run, times out, or exits with an unexpected status (for example, the registry is unreachable);
  - its output is not JSON, is an error object, or is internally inconsistent. For low, moderate, high and critical, the number of advisories listed must equal the registry's metadata count exactly, and the exit status must agree with the list. pnpm's `auditConfig.ignoreGhsas`/`ignoreCves` and its audit level remove advisories from the list without lowering the counts, so a hidden advisory shows up as a mismatch;
  - `auditConfig`, `ignoreGhsas` or `ignoreCves` appears anywhere in `pnpm-workspace.yaml` (comments included, in any letter case; rename such a comment), or `auditConfig` is in `package.json`'s `pnpm` field (these are checked before the audit runs);
  - the registry reports muted advisories;
  - an advisory, or a non-zero metadata count, has an unknown severity;
  - the register is invalid.

  If the registry is down, the job fails; a rerun after recovery is the remedy.

- **Info:** pnpm never lists info-level advisories (they are below every audit level), so the gate reports only the registry's info count. Info never blocks.

- **Development dependencies** are not gated. A full `pnpm audit` is a reviewer's check. The pre-existing low and moderate development-only `minimatch` advisories are tracked in the Owner's security register.

### Exception register

`security/dependency-audit-exceptions.json` is `{"version": 1, "exceptions": [...]}`. Each exception needs every field below. Unknown, missing or repeated fields (a JSON key given twice), placeholders, or an expired entry fail the gate. Text is normalized before the placeholder check (invisible and space characters and surrounding punctuation removed) and must contain a letter, so `N/A`, `TBD!`, `pending`, `…` or a zero-width space are refused.

| Field              | Meaning                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `advisory`         | The GHSA id                                                                                     |
| `package`          | The npm package name (lowercase, scoped allowed), exactly as the audit reports it               |
| `versions`         | Every **installed** affected version it covers, as exact versions (no ranges, no duplicates)    |
| `severity`         | The advisory's severity; it must match exactly, so a re-rated advisory needs a new approval     |
| `exposure`         | The production exposure assessment: how, and whether, the vulnerable code is reachable          |
| `mitigation`       | What limits the risk until it is fixed                                                          |
| `remediationPlan`  | How and when it will be fixed (for example the upgrade that removes it)                         |
| `accountableOwner` | The named person accountable for the remediation (a bare role such as `Owner` is refused)       |
| `ownerApproval`    | `approvedBy`, `date` (YYYY-MM-DD, not in the future) and `reference` (where the Owner approved) |
| `reviewDate`       | When to review it, between the approval and the expiry; afterwards the gate warns               |
| `expires`          | The last day it applies (inclusive, UTC); valid for **at most 30 calendar days** from approval  |

**Rules:**

- **Matching is exact.** An exception covers an advisory only if the GHSA id, package and severity all match and every installed affected version is listed. A mismatched exception does not bypass; the gate reports the reason.
- **Expired means failed.** From the day after `expires`, the gate fails until the entry is removed or re-approved, even if the advisory has gone.
- **No automatic renewal.** An exception is valid for at most 30 calendar days counting the approval date and the expiry date (approved 2027-01-01, it expires on 2027-01-30 at the latest). An extension therefore needs a new Owner approval, with a new date and reference, in a reviewed pull request.
- **Quality is reviewed, not counted.** The gate checks that each text field is present and is not a placeholder. Whether the exposure assessment, mitigation and plan are adequate is decided by the Owner's approval and the pull-request review, not by a character count.
- **Owner approval is a process control.** The gate checks that `ownerApproval` is complete; it cannot prove that the Owner gave it. The `reference` must point to where the Owner approved (for example, the Owner's comment on the pull request that adds the exception), and the pull-request review must check it. A technical control (CODEOWNERS with required review) is a repository-settings decision for the Owner.
- An exception that matches no current advisory produces a warning so that it can be removed.
- The register is empty at introduction. The `pnpm-workspace.yaml` overrides (for example SF-1) are remediations, not exceptions: they remove the vulnerable version instead of accepting it.

## Cost ($0 policy)

CI runs at $0 because the repository is public and every job uses a standard GitHub-hosted runner (`ubuntu-24.04`); see `docs/TESTING-COST-POLICY.md` §3.

**Do not add, without Owner review:**

- larger runners;
- paid services or marketplace actions;
- scheduled runs;
- artifact uploads;
- more shards or other matrix jobs than the Owner-authorized integration (4) and browser (2) shards.

**Keep** `timeout-minutes` on every job.

**If Actions is unavailable, do not buy minutes.** Run the same checks locally and report them as local verification.

## Lint heap limit (CI maintenance, 2026-12-01)

**Symptom.** On the first CI run in weeks (security PR #51, 2026-12-01), the lint step failed with `FATAL ERROR: Ineffective mark-compacts near heap limit … JavaScript heap out of memory` (exit 134). Every later step in that job was skipped.

**Inherited, not caused by that PR:**

- From 2026-11-08 onwards, CI did not run any checks on `main`:
  - the 2026-11-08 run on `main` was not started, because of an account billing or spending-limit notice;
  - later commits carried `[skip ci]`.
- The last executed run on `main` was 2026-11-04, and it passed.
- The lint workload grew in the commits CI never saw.
- Approved `main` (`2d23134`) reproduces the out-of-memory error locally under the same roughly 2 GB heap.

**Cause:**

- Type-aware ESLint (`typescript-eslint`) over the whole workspace needs about 2.2 GB of heap.
- Node's default heap limit does not grow with machine memory beyond about 2 GB:
  - Node 24.22.1 defaults to 2,240 MB on a 16 GB machine;
  - the runner failed at about 2,030 MB.
- The runner's actual memory was not measured and is not part of this fix.
- Local lint passed only because the development container sets `NODE_OPTIONS=--max-old-space-size=8192` in its environment, not because of a larger default.

**Measurements** (approved `main`, `eslint . --max-warnings=0`):

| `--max-old-space-size` | Result        | Peak heap |
| ---------------------- | ------------- | --------- |
| 2048                   | Out of memory | —         |
| 2560                   | Pass          | 2,208 MB  |
| 3072                   | Pass          | 2,365 MB  |
| 4096                   | Pass          | 2,741 MB  |

Peak heap rises with the limit because garbage collection runs less often under a larger cap. The need is about 2.2 GB.

**Fix.** `NODE_OPTIONS: --max-old-space-size=4096` on the lint step only.

- **Unchanged:** the ESLint configuration and rules, the files linted, `--max-warnings=0`, and every other step.
- **Why 4096:**
  - 2560 passes with only about 20% headroom, and the codebase is still growing;
  - 4096 gives comfortable headroom over the roughly 2.2 GB need;
  - the measured peak was about 3.1 GB of resident memory.
  - The limit is a ceiling, not a reservation, and it does not change lint rules or results.

**Watch for:** lint memory grows with the codebase. If lint approaches the new limit, investigate the ESLint configuration (for example, the type-aware project setup) instead of raising the limit again without review.

## Verify job timeout (CI maintenance, 2026-12-01)

**Symptom.** After the lint heap fix, the first full run of the verify job ("Lint, typecheck, test, migrate, build") on PR #52 (`9c717e2`) reached the integration tests and was cancelled at its 20-minute `timeout-minutes`. The performance smoke, build and audit steps did not run. The browser and secret-scan jobs passed.

**Two CI runs on PR #52** (UTC):

| Step                               | Run 1, `9c717e2` (20-min limit) | Run 2, `57e5927` (45-min limit) |
| ---------------------------------- | ------------------------------- | ------------------------------- |
| Set up, Postgres service, checkout | about 19 s                      | 20 s                            |
| pnpm, Node, install                | about 25 s                      | 21 s                            |
| Format check                       | 28 s                            | 20 s                            |
| Lint                               | 1 min 23 s                      | 55 s                            |
| Typecheck                          | 41 s                            | 26 s                            |
| Unit tests                         | 42 s                            | 27 s                            |
| Prisma validate, migrations, drift | 8 s                             | 5 s                             |
| Integration tests                  | 16 min 7 s, **cancelled**       | 20 min 1 s, 1,526 / 1,526 pass  |
| Scheduling performance smoke       | not run                         | 4 min 29 s (see below)          |
| Build, audit                       | not run                         | not run (skipped after smoke)   |
| **Job**                            | **20 min 23 s**                 | **27 min 33 s**                 |

**Cause:**

- The integration suite runs its 122 files one at a time against one shared database (`fileParallelism: false`).
- It takes about 17.5–19.5 minutes locally (1,033–1,187 s wall time across runs) and 20 minutes or more on the runner.
- CI last ran the full job on `main` on 2026-11-04 (see the lint section). The suite has grown since, in commits CI never ran.
- The 20-minute limit was set when the suite was much smaller. Integration alone now fills it.

**Sizing.**

- **Run 1 was slower than run 2.** Runner speed varies: run 1's 59 completed files took 855 s, against 575 s locally, about 1.49 times slower. Run 2 matched local times more closely; its integration took 1,188 s against 1,062 s locally.
- **Worst case from run 1.** Apply run 1's factor:
  - **On file time:** integration is about 23.5 minutes and the job about 36–37 minutes.
  - **On wall time:** integration is 26–29 minutes and the job 38–41 minutes.
- **Measured.** Run 2's job, with build and audit, would be about 28 minutes. Build takes about 20 s locally.

**Fix.** The verify job's `timeout-minutes` goes from 20 to 45.

- **Unchanged:** every command, test, assertion, threshold, lint rule, security check and failure behaviour; the browser job (25 min) and the secret-scan job (10 min).
- **Why 45:**
  - It is about 17 minutes over the measured run.
  - It is 4–9 minutes (10–20%) over the slow-runner projection, so it is adequate, not generous.
  - It still stops a hung job well before GitHub's 6-hour default.
  - The integration config fails a stuck test or hook within 15 s or 30 s.
  - The perf config allows 30 minutes per test, so for a hung perf smoke this job limit is the backstop.

**Watch for:**

- If the verify job regularly runs past about 40 minutes, do not just raise the limit again.
- Instead, look at the integration suite's run time, for example by sharding it across jobs or giving the slowest files their own databases. That needs its own review.

**Known test-fixture defect, exposed but not caused by this change.** Run 2 failed in the scheduling performance smoke:

- **What failed:** "serves coverage at S31 volumes" got `409 WARNINGS_UNACKNOWLEDGED` (`POSITION_DIFFERENT`), and the dependent self-service test then failed with "no covered holder".
- **Cause:** a documented test-fixture defect, not a timing or threshold failure. The fixture's random program choice makes every substitute's position differ in about 1 run in 20. See `docs/phase-3/BATCH-3.5-NOTES.md` §10.2.
- **Product behaviour:** as approved.
- **Why CI shows it now:** CI had not reached that step before this change.
- **Fix:** a test-only fixture correction, outside this CI change; it needs its own authorization.

## Verify job timeout, second occurrence (CI maintenance, 2026-12-10)

**Symptom.** The automatic post-merge run on `main` after PR #58 (run 48605938791, `16e500e`) cancelled the verify job at its 45-minute limit, 39 s into the build step. Every step before it passed, including integration and the performance smoke. The browser and secret-scan jobs passed. The same tree (`c1bfad6`, identical file tree) had passed the whole job in 33.1 minutes in the PR run a few hours earlier.

**Measurements** (verify job, 12 runs from 2026-12-06 to 2026-12-10, minutes):

| Step group                                   | Range         | Notes                                                  |
| -------------------------------------------- | ------------- | ------------------------------------------------------ |
| Job setup, checkout, pnpm, Node (with cache) | 0.6–0.9       |                                                        |
| Install (frozen lockfile, cached store)      | 0.1           |                                                        |
| Format, lint, typecheck                      | 1.8–2.8       |                                                        |
| Unit tests                                   | 0.5–0.8       |                                                        |
| Prisma validate, migrate, drift              | 0.1           |                                                        |
| Integration tests                            | 20.0–32.4     | serial (`fileParallelism: false`, one shared database) |
| Scheduling performance smoke                 | 4.3–7.7       |                                                        |
| Build                                        | 0.5–0.9       |                                                        |
| Dependency audit                             | < 0.1         |                                                        |
| **Job total**                                | **28.2–45.2** |                                                        |

**Cause.** Two effects together; there is no redundant or failing work.

- **Runner variability:** the same tree took 33.1 and 45.2 minutes, a 37% spread. Slow runners stretch the integration suite and the smoke together.
- **Workload growth:** on comparable runners the integration suite grew about 20% between Batch 4.6-min A and B (fast: 20.0 → 24.4 min; slow: 27.8 → 32.4 min) as tests were added.
- The 2026-12-01 section warned that past about 40 minutes the limit should not simply be raised again. Slow runs had been at 39.6–44.6 minutes since 2026-12-08.

**Options considered:**

- **Raise the limit only:** adds no runner minutes, but contradicts the 2026-12-01 guidance and leaves both stages sharing one budget that keeps shrinking. Not chosen.
- **Shard the integration suite** across jobs or databases: the long-term fix, but it changes test isolation and needs its own review. Not in this change.
- **Remove duplicate work:** the duplicates are small and protect coverage. The build step (about 0.7 min) also builds `contracts`, which the browser job does not build the same way, and the integration script's extra `tsc` and `migrate deploy` take seconds. Not changed.
- **Move the performance smoke into its own job (chosen):** the smallest change that takes the second-largest stage off the verify job's budget. It also follows D-6 (Batch 3.8C), which already made the smoke a separate stage.

**Fix.**

- The performance smoke moves, unchanged, into a new job, "Scheduling performance smoke". It keeps:
  - the same step name, command and `PERF_TIMING_MODE=diagnostic`;
  - the same thresholds and failure behaviour;
  - its own PostgreSQL 17 service with the same throwaway CI credentials. Its script runs the database guard and `prisma migrate deploy` itself.
- The new job runs in parallel with the verify job, with no `needs`, so a slow verify job does not delay the smoke, and the smoke no longer counts against the verify job's 45 minutes.
- The new job's limit is 20 minutes: the smoke took at most 7.7 minutes, plus about 1–2 minutes of setup. Because the perf config allows 30 minutes per test, this job limit is the backstop for a hung smoke, as the verify job's limit was before.
- The verify job keeps every other step and its 45-minute limit.
- **Unchanged:** every command, test, assertion and threshold; the browser job (25 min) and the secret-scan job (10 min); the triggers; the workflow-level `concurrency` group with `cancel-in-progress`, which now also covers the new job.

**Expected effect:**

- **Verify job:** observed totals less the smoke, about 23.5–37.5 minutes, so the worst observed run keeps 7.5 minutes (17%) of headroom.
- **Wall-clock time per run:** about 4–8 minutes shorter, because the smoke runs alongside the integration suite.
- **Billed runner minutes:** about 1–2 more per run (about 2–4%). This is the new job's setup and service start-up, plus GitHub's per-job rounding up to a whole minute. The smoke itself is not repeated.

**Billing.** The repository is private, so Actions minutes come out of the account's plan allowance. Measured from this repository's run history alone:

- about 1,728 billed (rounded) minutes from 2026-12-01 to 2026-12-10;
- 381 minutes in November.

A full run (verify, smoke, browser and secret scan) costs about 45–65 minutes. Plan, allowance, other repositories' usage and the spending limit are not visible to repository-scoped tools. Check them in the account's billing settings before running CI.

**Local verification ($0, synthetic data).** The new job's command was run exactly as the job runs it: from a fresh checkout with only `pnpm install`, nothing built or generated, an empty database, `NODE_ENV=test` and `PERF_TIMING_MODE=diagnostic`. The script's guard, codegen and migrations worked without the verify job's earlier steps.

| Run  | Database                                                         | Tests    | Thresholds missed                      | Publication preview p95 (limit 2,500 ms; backstop 7,500 ms) |
| ---- | ---------------------------------------------------------------- | -------- | -------------------------------------- | ----------------------------------------------------------- |
| 1    | existing container, Docker daemon just restarted (cold host)     | 13 of 14 | 1, a gross miss, so the run **failed** | 7,929 ms                                                    |
| 2, 3 | same container, warm                                             | 14 of 14 | 0 of 34                                | 1,130 and 1,188 ms                                          |
| 4, 5 | new `postgres:17-alpine` container, used immediately after start | 14 of 14 | 0 of 34                                | 1,111 and 1,162 ms                                          |

A fresh database container does not reproduce the miss; a cold host did, once. On `main` the smoke ran after the integration suite on an already-warm runner. In its own job it runs about two minutes after the runner starts, so a cold-start timing outlier is a residual risk. It is not hidden: a miss beyond the backstop fails the job, as it always did, and thresholds are unchanged.

**Watch for:**

- If the new job fails a timing backstop on the first measurement while the same tree passes elsewhere, record it as a cold-start effect for Owner review. Do not change a threshold, sample count or warm-up to make it pass (PERF-TIMING-POLICY; OPEN-DECISIONS §0n condition (c)).
- If the verify job again regularly passes about 40 minutes, the next step is to shard the integration suite (needs its own review), not to raise the limit.
- If the smoke job approaches 20 minutes, investigate the smoke before raising its limit.

## Sharded integration and browser suites (CI optimization, 2026-12-31)

**Authorization.** The Owner authorized four parallel integration shards and an investigation of a two-way browser split (Phase 1–4 closure, Workstream A, 2026-12-31). The work had to keep every test, security check, migration check and acceptance gate, and it could not add paid infrastructure or billing.

**Before** (runs 52902382164 on `main` and 52891456448, `ubuntu-24.04`):

- **Verify job:** 26.8–30.6 min. The serial integration suite took 26.5 min of that (141 files; per-file times summed to 21.6–24.4 min). Every other step took under 1.1 min.
- **Browser job:** 12.7–15.3 min, of which 13.5 min was the suite (25 files, 266 tests).
- **Smoke job:** 4.5–7.3 min. **Gitleaks:** about 0.1 min.
- **Wall-clock time per run:** set by the verify job, about 27–31 min.

**Design:**

- **Shard plan:** `scripts/ci/test-shards.mjs`, which uses Node built-ins only.
  - The file list always comes from the file system: every `apps/api/test/**/*.int-spec.ts` and every `apps/web/e2e/**/*.e2e.ts`.
  - The measured per-file durations in `scripts/ci/test-shard-timings.json` only balance the shards. The assignment is deterministic longest-processing-time first.
  - A file with no measurement gets the median estimate. A measurement for a deleted file is ignored. `check` reports both; neither can drop or duplicate a file.
- **Configuration:** the shard counts (integration 4, browser 2) live in the same JSON file. `check-workflow` fails if the workflow's matrices do not list exactly shards 1..N.
- **Selection:** each shard job writes its list to a file and sets `IOK_TEST_SHARD_LIST`.
  - `vitest.integration.config.ts` then includes exactly those files.
  - `playwright.config.ts` matches exactly those absolute paths in the `e2e` project.
  - An empty or malformed list is an error, never "run nothing".
  - Without the variable, local runs are unchanged: every file runs.
- **Three layers of checks that no file is omitted or duplicated:**
  1. **Before any test runs:** the static job runs `check integration`, `check e2e`, `check-workflow` and the tool's self-test. Every file must be in exactly one shard, and no shard may be empty.
  2. **After each shard:** the shard writes a JSON report (`IOK_TEST_REPORT_JSON`, kept on the runner; no artifact upload). `verify` fails unless the shard ran exactly its assigned files, none twice, and every one passed or was skipped by the test itself.
  3. **Aggregate:** the aggregate jobs require every shard to succeed. A matrix with `fail-fast: false` lets every shard finish, so one failure does not hide another.
- **Isolation and concurrency semantics are unchanged:**
  - Each shard is a separate runner with its own `postgres:17-alpine` service, the same throwaway credentials, the database guard and `prisma migrate deploy`.
  - Within a shard, files still run one at a time (`fileParallelism: false`; Playwright `workers: 1`).
  - Concurrency specs still run their own parallel requests against one database.
  - Shards share no database, so no test sees another shard's data.
- **Commands are unchanged:** `pnpm test:integration` (guard, migrations, API build, Vitest) and `pnpm test:e2e`, with the same timeouts, thresholds and assertions. The steps of the old verify job other than integration run in the same order in the static job.

**Cost.**

- **Billing:** none. The repository is public and every job uses `ubuntu-24.04`, so the extra jobs are free (TESTING-COST-POLICY §3). No artifacts are uploaded.
- **Runner minutes:** each shard repeats checkout, install and service start-up, about 1.5–2.5 min. This adds runner minutes, not billing.
- **Concurrency:** a run now uses at most 9 jobs at once (static, 4 integration shards, smoke, 2 browser shards, gitleaks), plus 2 short aggregate jobs.

**Watch for:**

- **Rebalancing:** if a shard regularly runs well above the others, refresh `test-shard-timings.json` from a recent run's per-file times. New files are balanced by the median estimate until measured.
- **Shard count:** changing it needs the JSON and the workflow matrix to change together (`check-workflow` enforces this), plus Owner review.
