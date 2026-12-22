# Zero-cost testing and verification policy

**Status:** permanent project constraint, set by the Owner on 2026-12-22 (DECISIONS.md, "Project-wide: $0 testing and verification"). It applies to every remaining phase (Phase 4 onwards) and to every PR, batch, gate and acceptance run. Only an explicit, recorded Owner exception can change it.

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
  - no scheduled (cron) workflows and no matrix fan-out;
  - no artifact uploads;
  - every job has a `timeout-minutes`;
  - `cancel-in-progress` concurrency.
- **Rules for workflow changes:**
  - no larger runners;
  - no paid marketplace actions or services.
  - Any schedule or artifact upload needs Owner review.
- **If Actions is unavailable or would stop being free** (for example, the repository were made private, or GitHub changes its terms):
  - do not buy minutes;
  - run the equivalent checks locally: format, lint, typecheck, unit, contracts, migrations and drift, integration, the build, the performance smoke, the browser suite and gitleaks;
  - report them as local verification.
  - A merge that the procedure gates on CI then needs Owner direction.
- **Account settings.** The GitHub account's spending limit or budget is an Owner setting. It is not changed by development work.

## 4. Verification activities and their $0 route

| Activity                                                                                                             | Possible cost                                                 | $0 route                                                                                                                                                                                          | Status                                                                                       |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| PR and post-merge CI (4 jobs)                                                                                        | Minutes, if private or on larger runners                      | Public repository, standard runners (§3); local equivalent if unavailable                                                                                                                         | $0                                                                                           |
| Unit, contract, integration, regression, browser and accessibility tests                                             | None                                                          | Local Docker PostgreSQL, Vitest, Playwright and axe-core                                                                                                                                          | $0                                                                                           |
| Scheduling performance smoke                                                                                         | None                                                          | CI in diagnostic mode; local runs in enforce mode                                                                                                                                                 | $0                                                                                           |
| Four attendance performance gates and the S31-scale run (P4-R4)                                                      | A dedicated reference host; the R2 plan estimated about $5–15 | An **Owner-controlled machine** that meets PERF-TIMING-POLICY §4: dedicated CPU and storage, documented hardware and versions, no competing load. For example, an idle IOK desktop running Docker | **Blocked until such a machine is identified** (§5 L1). R2 spend needs an explicit exception |
| Concurrency, load and database-integrity tests                                                                       | Paid load services                                            | The existing local perf and concurrency specs; optional k6 open-source locally                                                                                                                    | $0                                                                                           |
| Backup rehearsal (PR-2), B13-5 role rehearsal (PR-4), migration rehearsal on synthetic S31-scale data (TF6, E8 form) | None                                                          | Local disposable containers                                                                                                                                                                       | $0                                                                                           |
| TF6 on a restored real backup (later migrations)                                                                     | A cloud restore target                                        | Restore into a local disposable container on an IOK-controlled machine                                                                                                                            | $0, but it handles real data (§5 L3)                                                         |
| Deployment checks D-1 to D-16 (for example, D-4 client address through Railway's edge)                               | A Railway environment                                         | A local reverse-proxy simulation as a diagnostic only. The authoritative checks run on the Owner-authorized deployment. No separate paid test environment                                         | Limitation (§5 L2)                                                                           |
| Railway backup or PITR restore drill                                                                                 | Hosting (E10)                                                 | On the authorized deployment only; local `pg_dump`/`pg_restore` drills meanwhile                                                                                                                  | Limitation (§5 L2)                                                                           |
| Samsung tablet, kiosk mode, IOK network                                                                              | Device farms or MDM licences                                  | IOK's existing tablets and network. Android's built-in app pinning if no MDM licence exists. No device-farm services                                                                              | $0 with existing hardware                                                                    |
| Dependency and secret scanning                                                                                       | Paid scanners                                                 | `pnpm audit`, gitleaks; optional OSV-Scanner or Semgrep open-source CLI                                                                                                                           | $0                                                                                           |
| Google Drive document storage                                                                                        | A Google Cloud billing account                                | The mocked Drive API (default). Optional live tests on a synthetic test Shared Drive, in a project with **no billing account attached**                                                           | $0                                                                                           |
| Malware scanning (P30, future)                                                                                       | Commercial scanning APIs                                      | ClamAV in a local container for tests                                                                                                                                                             | Future, $0                                                                                   |
| Email notifications (future)                                                                                         | Paid email APIs                                               | A local SMTP catcher (for example, Mailpit) in Docker                                                                                                                                             | Future, $0                                                                                   |
| QuickBooks (Phase 7)                                                                                                 | —                                                             | The Intuit developer sandbox is believed to be free. **Unverified assumption:** confirm before Phase 7. The manual export fallback needs no service                                               | Future                                                                                       |

Hosting for a deployment authorized by the Owner is an operating cost, not a testing cost. It needs its own Owner decision (MVP plan §9 E4). It is never provisioned as a test environment under this policy.

## 5. Genuine limitations (Owner decisions)

- **L1. Performance reference host.**
  - P4-R4 and PERF-TIMING-POLICY §4 need a dedicated, documented, otherwise idle machine. The development container and shared CI runners do not qualify; this is the policy's existing rule, not a new one.
  - The $0 route is an Owner-controlled machine.
  - If none exists, P4-R4 stays open. Stages that need it cannot start without an explicit exception, such as the R2 plan. The thresholds and the policy are not relaxed.
- **L2. Platform-specific deployment checks.**
  - Railway edge behaviour (D-4), Railway roles and backups, and PITR restores can only be observed on a real Railway deployment.
  - Local simulation is diagnostic only. The authoritative checks happen on the Owner-authorized deployment, with synthetic data, before any real data.
  - No separate paid staging environment is created.
- **L3. Real-data rehearsals.**
  - A restored production backup can be rehearsed locally at $0. It still places real employee data on a machine, so the Owner must approve which machine and the data-handling rules.
  - The first deployment uses the synthetic E8 form instead.

## 6. Exceptions

Only the Owner can grant an exception. Each one is recorded in DECISIONS.md and states:

- the activity;
- the maximum spend;
- the duration;
- why no free alternative works.

A cap does not authorize automatic billing beyond it.
