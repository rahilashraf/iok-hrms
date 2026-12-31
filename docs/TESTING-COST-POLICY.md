# Zero-cost testing and verification policy

**Status:** permanent project constraint, set by the Owner on 2026-12-22 and clarified the same day (DECISIONS.md, "Project-wide: $0 testing and verification"). It applies to every remaining phase (Phase 4 onwards) and to every PR, batch, gate and acceptance run. Only an explicit, recorded Owner exception can change it.

## 1. The rule

The testing and development-verification budget is **$0**. Paid testing infrastructure is never a prerequisite for continuing development.

**Never, without an explicit Owner exception:**

- buy GitHub Actions minutes, larger runners, extra compute, storage or other CI resources;
- subscribe to paid testing platforms, cloud test services, device farms, security scanners, or performance or load services;
- provision Railway services, databases or Redis instances for testing;
- use paid APIs or external services in automated tests;
- enable automatic billing, paid overages or extra usage allowances;
- make any financial commitment on the Owner's behalf;
- change repository visibility, billing settings, production infrastructure or deployment configuration.

**The $0 budget never lowers the standard.** None of the following is allowed:

- skipping mandatory tests;
- weakening acceptance criteria or performance thresholds;
- reducing security, authorization or isolation coverage;
- disabling tests to get a pass;
- bypassing merge gates;
- using production data or databases for destructive testing.

**Local is not CI.** Local verification is always reported as local, with the commands and the environment. It is never presented as a GitHub Actions result.

**If a mandatory verification cannot be done for free:**

1. Name the exact blocker and explain why it exists.
2. Propose a free alternative.
3. If no compliant alternative exists, stop and ask for Owner approval. The requirement is never lowered in the meantime.

## 2. Free tools and infrastructure

- **Local Docker containers:** PostgreSQL 17, and Redis or other dependencies if they are ever justified. Disposable databases only, never the shared test databases.
- **Test suites:** local unit, contract, integration, regression and browser tests (Vitest, Playwright with axe-core). Concurrency, database-integrity and performance specs run locally.
- **Free, open-source security tools:** `pnpm audit`, gitleaks, and optionally OSV-Scanner or Semgrep's open-source CLI, run locally with no cloud account.
- **Operations drills:** local migration, backup, restore and disaster-recovery drills, with `pg_dump` and `pg_restore` against disposable containers.
- **GitHub Actions:** only where execution is confirmed free (§3).
- **Existing equipment:** development machines and hardware IOK already owns.

## 3. GitHub Actions cost basis

- **Free here.** The repository is **public**, and every job uses `ubuntu-24.04`, a standard GitHub-hosted runner. GitHub's billing documentation, checked 2026-12-22, says standard hosted runners in public repositories are free and do not draw on the included usage. Larger runners are billed even for public repositories.
- **Current safeguards:**
  - standard runners only;
  - no scheduled (cron) workflows;
  - no matrix fan-out beyond the Owner-authorized integration (4) and browser (2) shards (2026-12-31; `docs/CI.md`);
  - no artifact uploads;
  - every job has a `timeout-minutes`;
  - `cancel-in-progress` concurrency.
- **Rules for workflow changes:**
  - no larger runners;
  - no paid marketplace actions or services.
  - No change to repository visibility, billing settings, runner types or spending limits (Owner, 2026-12-22).
  - The existing CI coverage and the post-merge verification procedure are retained.
  - Any schedule or artifact upload needs Owner review.
- **If Actions is unavailable or would stop being free** (for example, the repository were made private, or GitHub changes its terms):
  - do not buy minutes;
  - run the equivalent checks locally: format, lint, typecheck, unit, contracts, migrations and drift, integration, the build, the performance smoke, the browser suite and gitleaks;
  - report them as local verification.
  - A merge that the procedure gates on CI then needs Owner direction.
- **Account settings.** The GitHub account's spending limit or budget is an Owner setting. It is not changed by development work.

## 4. Verification activities and their $0 route

| Activity                                                                                                              | Possible cost                                                          | $0 route                                                                                                                                                  | Status                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| PR and post-merge CI (4 jobs)                                                                                         | Minutes, if private or on larger runners                               | Public repository, standard runners (§3); local equivalent if unavailable                                                                                 | $0                                                                                 |
| Unit, contract, integration, regression, browser and accessibility tests                                              | None                                                                   | Local Docker PostgreSQL, Vitest, Playwright and axe-core                                                                                                  | $0                                                                                 |
| Scheduling performance smoke                                                                                          | None                                                                   | CI in diagnostic mode; local runs in enforce mode                                                                                                         | $0                                                                                 |
| Initial-release performance acceptance (P4-R4 initial-release part; DECISIONS.md, 2026-12-25)                         | None                                                                   | The Owner's MacBook, machine conditions recorded; realistic workloads (15 employees, 3 kiosks); 3 consecutive passing runs; one 30-minute sustained run   | **Outstanding**; no IP-1 to IP-4 run recorded yet                                  |
| Full-scale benchmark qualification: four attendance gates, S31-scale run, 120-minute sessions (P4-R4 full-scale part) | A paid reference host. The R2 plan (about $5–15) is **not authorized** | The Owner's development computer, or an existing IOK computer, temporarily dedicated and qualified as in `docs/perf/REFERENCE-MACHINE.md`                 | **Deferred, non-blocking** (§5 L1). Open: the MacBook did not qualify (2026-12-25) |
| Concurrency, load and database-integrity tests                                                                        | Paid load services                                                     | The existing local perf and concurrency specs; optional k6 open-source locally                                                                            | $0                                                                                 |
| Backup rehearsal (PR-2), B13-5 role rehearsal (PR-4), migration rehearsal on synthetic S31-scale data (TF6, E8 form)  | None                                                                   | Local disposable containers                                                                                                                               | $0                                                                                 |
| TF6 on a restored real backup (later migrations)                                                                      | A cloud restore target                                                 | Synthetic data by default. Real data is never downloaded, transferred or restored to a local machine without explicit Owner approval                      | Synthetic only, until approved (§5 L3)                                             |
| Deployment checks D-1 to D-16 (for example, D-4 client address through Railway's edge)                                | A Railway environment                                                  | A local reverse-proxy simulation as a diagnostic only. The authoritative checks run on the Owner-authorized deployment. No separate paid test environment | Limitation (§5 L2)                                                                 |
| Railway backup or PITR restore drill                                                                                  | Hosting (E10)                                                          | On the authorized deployment only; local `pg_dump`/`pg_restore` drills meanwhile                                                                          | Limitation (§5 L2)                                                                 |
| Samsung tablet, kiosk mode, IOK network                                                                               | Device farms or MDM licences                                           | IOK's existing tablets and network. Android's built-in app pinning if no MDM licence exists. No device-farm services                                      | $0 with existing hardware                                                          |
| Dependency and secret scanning                                                                                        | Paid scanners                                                          | `pnpm audit`, gitleaks; optional OSV-Scanner or Semgrep open-source CLI                                                                                   | $0                                                                                 |
| Google Drive document storage                                                                                         | A Google Cloud billing account                                         | The mocked Drive API (default). Optional live tests on a synthetic test Shared Drive, in a project with **no billing account attached**                   | $0                                                                                 |
| Malware scanning (P30, future)                                                                                        | Commercial scanning APIs                                               | ClamAV in a local container for tests                                                                                                                     | Future, $0                                                                         |
| Email notifications (future)                                                                                          | Paid email APIs                                                        | A local SMTP catcher (for example, Mailpit) in Docker                                                                                                     | Future, $0                                                                         |
| QuickBooks (Phase 7)                                                                                                  | —                                                                      | The Intuit developer sandbox is believed to be free. **Unverified assumption:** confirm before Phase 7. The manual export fallback needs no service       | Future                                                                             |

Hosting for a deployment authorized by the Owner is an operating cost, not a testing cost. It needs its own Owner decision (MVP plan §9 E4). It is never provisioned as a test environment under this policy.

## 5. Genuine limitations and Owner rulings (2026-12-22)

- **L1. Performance reference machine (P4-R4).**
  - **Rulings:** the testing budget stays $0, and the R2 paid-host plan is not authorized.
  - **Two levels (Owner, 2026-12-25; DECISIONS.md "Proportionate, risk-based acceptance").** This is an Owner decision on the acceptance method for an organization of IOK's size, not a reduction made to fit the $0 budget:
    - **Initial-release acceptance (blocking):**
      - realistic workloads (15 employees, 3 kiosks) at the existing thresholds;
      - enforce mode; three consecutive passing runs per spec; one 30-minute sustained run;
      - machine conditions recorded and meaningful anomalies investigated (`docs/perf/REFERENCE-MACHINE.md` §0). CPU calibration is recorded, not a gate.
    - **Full-scale benchmark qualification (deferred, non-blocking):** the four gates at their existing workloads, 10 of 10 on a qualified machine, the S31-scale run and the 120-minute sessions.
  - **$0 route for both:** the Owner's development computer or an existing IOK computer, temporarily dedicated for the session.
    - Initial release: the Owner's MacBook, with its conditions recorded (REFERENCE-MACHINE §0).
    - Full scale: qualified as in `docs/perf/REFERENCE-MACHINE.md` §1–§3. That document separates necessary requirements from unnecessary infrastructure assumptions.
  - **MacBook session, 2026-12-25:** formal qualification under the original policy **failed** (`cpuOutsideFivePercent`; 10 of 10 smoke runs passed). It is kept as preliminary evidence and not repeated (DECISIONS.md; detailed record in the MacBook runbook, PR #80).
  - **Until its runs are recorded and pass,** each level is an **outstanding verification requirement**, not a passed or waived gate.
  - **Unchanged:** thresholds, workloads of the existing specs, and the measurement method. No result is claimed without a recorded run.
- **L2. Railway-specific checks.**
  - **Ruling:** approved in principle.
    1. Complete all possible verification locally.
    2. Perform Railway-specific checks (D-4 client address through the edge, database roles, backups, PITR restore) on the existing or eventually authorized deployment, as appropriate.
  - **Conditions:** synthetic data; safe, isolated procedures; no additional paid test infrastructure; no interference with production operations or employee data.
  - **Not authorized by this ruling:** deploying, or modifying production.
- **L3. Real-data rehearsals.**
  - Synthetic data is used for development and migration rehearsals wherever possible.
  - Real employee data is never downloaded, transferred or restored onto a local machine without the Owner's explicit approval.
  - The first deployment uses the synthetic E8 form (MVP plan §9).

## 5a. Effect on the roadmap

**Can proceed now**, each still needing its own authorization:

- PR-2: backup rehearsal;
- PR-3: pilot and kiosk runbook;
- PR-4: the B13-5 local rehearsal;
- PR-6 and PR-7: lock-hold and derivation remediation, with paired local comparisons as diagnostics;
- implementing the S31-scale attendance run spec (Phase 4.9 work);
- the TF4 and TF5 dispositions;
- other Phase 4 integration work under the §0n development-only deferral.

**Blocked until the initial-release performance acceptance (§5 L1) is recorded and accepted by the Owner:**

- the initial operational release, at up to 15 employees and 3 kiosks;
- MVP stage 4 (use with real employees or on real premises).

The other initial-release gates (security, privacy, accuracy, integrity, backup and recovery) block it too (MVP-ACCEPTANCE-AND-GATE-PLAN §5.6).

**Blocked until the full-scale benchmark qualification is accepted** (ROADMAP P4-R4, P4-D26, OPEN-DECISIONS §0n, PERF-TIMING-POLICY §4.1):

- the full-scale part of Phase 4.9 acceptance and AT68 (the S31-scale run);
- operation beyond the initial limits, as reconsidered by the Owner on actual growth.

**Phase 5.** It starts only after Phase 4 approval (CLAUDE.md phase gates). Whether Phase 4 can be approved for development with P4-R4 still outstanding, as §0n did for merging, is an Owner decision. It is not assumed here.

## 6. Exceptions

Only the Owner can grant an exception. Each one is recorded in DECISIONS.md and states:

- the activity;
- the maximum spend;
- the duration;
- why no free alternative works.

A cap does not authorize automatic billing beyond it.
