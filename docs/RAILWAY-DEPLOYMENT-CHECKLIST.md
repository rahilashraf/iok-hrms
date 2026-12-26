# Railway deployment checklist (initial operational deployment)

**Status: PREPARED, NOT EXECUTED.**

- Nothing has been provisioned and nothing is spent.
- The spending controls are decided: approved 2026-12-25 (item 14: US$15 alert, US$25 hard limit, no plan upgrade) and **amended 2026-12-26: no hard spending limit**, because Railway's hard limit covers the whole workspace including the separate SIS project. The existing workspace usage alerts, per-service replica limits and regular usage monitoring are retained; the residual financial risk is recorded in §1.2. Provisioning and deployment still require the Owner's separate explicit authorization (item 16, open).
- [`DEPLOYMENT.md`](DEPLOYMENT.md) remains the runbook (topology, configuration, checks D-1 to D-16). This checklist puts those steps in order for one Railway deployment.

**The deployment is used twice:**

1. **Synthetic-data acceptance** (Dec 29). No real person, email address or PIN.
2. **Production**, after a clean reinitialization (§5), from Dec 30.

There is no separate test environment. The plan is in phase-4/INITIAL-DEPLOYMENT-PLAN.md §10–§11.

**Facts** are from Railway's documentation, retrieved 2026-12-25 (INITIAL-DEPLOYMENT-PLAN.md §10.1, §1.2 and §5 below). Items marked **verify** are not confirmed by the documentation and are checked during provisioning.

Record every step with its date, the operator and the result. Never paste a secret into a ticket, chat, commit or log.

## 0. Before provisioning (all required)

**Owner decisions recorded 2026-12-25** (OWNER-DECISION-PACKAGE.md; DECISIONS.md "Owner decision package approvals"). A recorded decision is a prerequisite met; it is **not** a completed technical verification and does **not** pass any gate.

| Decided prerequisite (approved 2026-12-25)                                                                               | What still has to happen                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 1. TF1/TF2 closed by Owner decision (PR #74)                                                                             | Nothing for TF1/TF2; P4-R5 also needs TF3 complete                                                      |
| 2. TF3/B13-5: three residuals accepted                                                                                   | PR #83 merged (`f1b3754`); D-14 verified on the deployment still required                               |
| 3. TF4 deferred; API enforcement retained; residual risk recorded                                                        | None before launch                                                                                      |
| 4. TF5/E11 remediation procedure approved; not applicable to the fresh production database                               | None before launch                                                                                      |
| 5. TF6/E8 option A for the initial deployment                                                                            | Production migration verification and the recovery drill (§2, §3) are still required                    |
| 6. P4-R1 interim retention statement (interim, not permanent)                                                            | Formal records policy later                                                                             |
| 7. P4-R3/F3 (4) privacy sign-off for adults, TIMED only, no minors or volunteers in attendance; IDs grant no eligibility | Re-review before any scope expansion                                                                    |
| 9. Kiosk runbook approved (KIOSK-SECURITY, KIOSK-TABLET-VERIFICATION)                                                    | Aligned by PR #90 (merged 2026-12-25); physical tablet checks T1–T12 still mandatory (§3, §6)           |
| 11. IP-4 drift rule option A (1.2 ×, 7.5-minute windows), fixed before the release run                                   | The release-commit runs (0.3)                                                                           |
| 14. Option D spending controls (amended 2026-12-26: no hard limit)                                                       | Replica limits at provisioning; usage monitoring (0.1, §1.2)                                            |
| 15. RPO 24 h, RTO 4 h, paper in parallel                                                                                 | Verified by the recovery drill; reassessed before paper stops                                           |
| 20. Phases 1 and 2 formally accepted                                                                                     | Employee ID still mandatory before deployment (0.7); untested functionality is not classified as passed |
| 21. Go-live gates G1–G10, criteria O1–O7 and accuracy requirements approved as criteria                                  | Each gate still needs its evidence or an authorized disposition                                         |

**Still open (not decided):** item 8 (IOK egress IPs, 0.5), item 10 (MacBook release runs, 0.3), item 13 (remaining merges: the docs PRs #80, #78 and #79, 0.2; item 12, PR #89, is merged, as are #83, #85 and #90 employee ID), item 16 (provisioning and deployment authorization), item 22 (physical tablet verification, §3 and §6).

**O-SA1 and O-SA2 (decided 2026-12-25; DECISIONS.md):** O-SA1, a documented and **rehearsed** minimum viable break-glass database recovery procedure (BACKUP-RECOVERY §6a (d)) is required before go-live (row 0.4); scripting and automation are deferred to January 15, 2027. O-SA2, resolved: the Owner does not clock in or out, and the administrative account gets no workforce profile, attendance enrollment, kiosk PIN, schedule or timesheet-approval arrangement (§6).

**Decided later on 2026-12-25 (single-administrator operating model; DECISIONS.md):** item 17, Rahil Ashraf is the release administrator and the migration-window administrator (the Railway `postgres` superuser); item 18, Rahil Ashraf is the sole HRMS Owner, a second Owner and a second schedule publisher are optional and deferred; item 19, Program record names "IOK Foundation" and "IOK Islamic School". Every technical control is retained: role separation, restricted runtime permissions, temporary owner-login windows with a new password each time, migration credential isolation and rotation, the post-release check that migration access is disabled (§6a and D-14).

| #   | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Done |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 0.1 | Owner approval of the Railway expenditure: plan, alert, hard-limit option (§1.2). **Decided 2026-12-25 (item 14): Option D approved as targets.** Superseded 2026-12-26: setting the US$15 alert and US$25 hard limit and confirming whether the limit counts gross usage. **Amended 2026-12-26 (item 14): no hard spending limit**; the existing workspace usage alerts (already configured by the Owner) are retained. Still to do: replica limits set on each HRMS service when it is provisioned, and usage monitoring daily for the first two weeks of production operation, then weekly (§1.2)                    |      |
| 0.2 | Release commit on `main` with all four CI checks green; local regression passed twice; Draft PRs for B2, B3 and the B6 tests merged by Owner authorization (merged: #82, #83, #84, #85, #86, #89)                                                                                                                                                                                                                                                                                                                                                                                                                       |      |
| 0.3 | Initial-release performance runs passed on the Owner's MacBook against the release commit, with machine conditions recorded: three consecutive passing runs per IP-1 to IP-3 spec and one 30-minute IP-4 run (Owner decision 2026-12-25), or the Owner has decided how to proceed. Full-scale benchmark qualification is deferred and not required here                                                                                                                                                                                                                                                                 |      |
| 0.4 | **Single-Owner recovery prevention done (BACKUP-RECOVERY §6a (a)):** Owner password in a password manager; MFA enrolled with the same authenticator secret also on a secured backup device; the 10 recovery codes printed and stored in two separate secure places, one sealed with an IOK officer (no system access); MFA key and kiosk pepper escrowed offline, separate from backups. A second Owner is optional and deferred. **Break-glass database recovery procedure (BACKUP-RECOVERY §6a (d)) documented and rehearsed successfully on a synthetic local database, rehearsal recorded (O-SA1; blocks go-live)** |      |
| 0.5 | IOK's public egress IP address(es) known (P4-R2), or accepted as pending until the on-site check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |      |
| 0.6 | Both tablets charged, updated, and with screen-lock PINs set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |      |
| 0.7 | Employee ID PR (`feat/employee-id`) merged by Owner authorization, so the release commit requires the manually entered employee ID at profile creation (§6). **Merged 2026-12-25** (PR #90, main `c4f4cc7`)                                                                                                                                                                                                                                                                                                                                                                                                             |      |

## 1. Configuration (spending controls approved 2026-12-25, amended 2026-12-26; provisioning not authorized)

### 1.1 Plan and services

- **Plan:** Hobby. Expected bill about $5–12/month (§1.2).
- **Region:** US East (Virginia). There is no Canada region. Region choice is available on Hobby (documented).

| Service                                           | Public                                                                                            | Replicas                                  | Notes                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pg-acceptance`, replaced by `pg-production` (§5) | No public access and no TCP proxy. Operator access uses `railway connect`, which tunnels over SSH | 1                                         | PostgreSQL **17** image tag (**verify** the exact tag). Daily and weekly backup schedules turned on (off by default on Hobby). No PgBouncer: the job leader needs a session connection. No point-in-time recovery in the synthetic phase                                                                                             |
| `api`                                             | No public domain                                                                                  | **1** (in-memory rate limits, job leader) | Build, start and health per DEPLOYMENT.md §3. **No pre-deploy command**; its start command refuses to run if `MIGRATION_DATABASE_URL` is set. Runtime connects as `iok_app` (`DATABASE_URL`). Automatic deploys disabled. Database host referenced **by service name**                                                               |
| `migrate` (release job)                           | No public domain                                                                                  | Runs only during a release, then exits    | Run-to-completion job (DEPLOYMENT.md §4, R-TF3-3): same repository and branch, build `pnpm install --frozen-lockfile`, restart policy **Never**, no cron, no health check, automatic deploys disabled. Migrates as `iok_owner` through `MIGRATION_DATABASE_URL`, which exists only during a release window. Never has `DATABASE_URL` |
| `web`                                             | Railway-provided domain with automatic TLS                                                        | 1                                         | Build, start and health per DEPLOYMENT.md §3. Custom domain later (Hobby allows 2)                                                                                                                                                                                                                                                   |

### 1.2 Spending controls

<!-- spending-controls: begin (kept word-for-word identical in RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2 and INITIAL-DEPLOYMENT-PLAN.md §10.3) -->

**AMENDED (Owner, 2026-12-26, decision package item 14): Option D without a hard spending limit.** On the existing Hobby plan, with **no plan upgrade**, HRMS runs **without a Railway hard spending limit**. Reason: Railway's hard limit applies to the Owner's entire workspace, including the separate existing SIS project, and the Owner does not want either application automatically interrupted because of combined resource usage. This supersedes the US$25 hard-limit requirement approved on 2026-12-25 (kept below for the record). Retained:

- the existing workspace usage alerts, already configured by the Owner;
- replica limits on each HRMS service (proposed: `api`, `web` and PostgreSQL each 1 vCPU and 1 GB, adjusted from synthetic-phase usage);
- minimal infrastructure: three services, one environment;
- the existing Hobby subscription, with no plan upgrade;
- regular usage monitoring (amended operating conditions below).

This amendment is **not** an authorization to provision, deploy, run paid testing, upgrade the subscription, change Railway settings or modify SIS: provisioning and deployment (item 16) remain open. Development and testing stay at $0. All other mandatory release and acceptance gates are unchanged. The residual financial risk of having no automatic spending cutoff is recorded below.

**Superseded 2026-12-26 (original approval, kept for the record): APPROVED as spending-control targets (Owner, 2026-12-25, decision package item 14).** Option D: on the existing Hobby plan, a **US$15 email alert** and a **US$25 hard limit** on Compute Usage; **no plan upgrade**. The Owner configures the billing controls personally. This approval is **not** an authorization to provision, deploy, run paid testing or add infrastructure: provisioning and deployment (item 16) remain open. Development and testing stay at $0. Any alert or hard limit above Option D, and any later raise of the limit, needs the Owner's explicit approval. Options A, B and C are not approved.

**Verified facts** (Railway pricing and cost-control documentation, retrieved 2026-12-25):

- **Plans:**
  - Hobby: $5/month, including $5 of usage. The bill is the larger of $5 and usage.
  - Pro: $20/month, including $20 of usage.
  - Free: apps sleep when idle. That is unsuitable for kiosks and the attendance jobs.
- **Resource prices:** RAM $10 per GB-month; CPU $20 per vCPU-month; volume storage $0.15 per GB-month; egress $0.05 per GB.
- **What is not charged, or charged incrementally:** builds are free. Backups are billed like volumes, on their incremental size only.
- **Usage limits** (re-read 2026-12-25 for decision item 14: <https://docs.railway.com/pricing/cost-control>, <https://docs.railway.com/pricing/plans>).
  - Set on the Workspace Usage page ("Set Usage Limits"), by a workspace admin, or with `railway usage limit set`. An email alert ("soft limit") and a hard limit are set separately.
  - Limits apply per billing cycle and are tracked **separately for Compute Usage and Agent Usage**. Compute Usage covers CPU, memory, storage and network egress of the services: the original (2026-12-25) Option D figures applied to Compute Usage. Agent Usage (Railway's built-in LLM agent) has its own hard limit, by default $5 on Hobby; reaching it disables only the agent, never the services. IOK does not use the agent.
  - The email alert only notifies: "Your resources will remain unaffected."
  - The hard limit is optional; when set, its minimum is $10. Railway emails at 75%, 90% and 100% of the hard limit.
  - **Subscription versus usage.** The Hobby subscription is $5 a month and "goes towards your usage-costs": the bill is $5 when usage is $5 or less, otherwise $5 plus the usage above $5 (Railway's example: $7 of usage is a $7 bill). The documentation describes the limits as limits on resource usage, not on the invoice. **Not stated:** whether the hard limit is compared with gross usage or with usage after the $5 included amount. **Safe assumption until checked on the usage page:** the worst-case invoice is $25 if the limit counts gross usage, and at most $30 ($5 subscription plus $25) if it counts usage after the included amount; plan for $30 before tax and card fees. Taxes and card fees are not part of either.
- **Reaching the hard limit.**
  - **All workloads are taken offline** ("we will shut down your workloads"). Inferred from that: the database stops too, and so does production attendance. The kiosks cannot record, and administrators cannot sign in.
  - Raising or removing the limit redeploys the services automatically. If that fails, they are redeployed manually from the deployment's menu. Otherwise Railway "will try to automatically restart" them at the next billing cycle.
  - Railway itself calls setting a hard limit "a possibly destructive action".
  - **Not stated:** whether volumes (the PostgreSQL data) and backups are kept while workloads are offline. The documentation speaks only of shutting down workloads, not of deleting data. **Safe assumption:** treat a hard-limit shutdown as an outage, not as data loss, but verify on the deployment that the database comes back with its data after any such event (row counts and the latest attendance record), and use the restore procedure if it does not.

**Superseded 2026-12-26 (no hard limit is set; kept for the record): operational consequences of reaching the US$25 hard limit, and what to do:**

1. The 75% ($18.75) and 90% ($22.50) emails come first: the Owner checks the usage page the same day and looks for the cause (a stuck process, memory growth, an egress spike).
2. If the limit is reached, production attendance is offline: kiosks and the web app stop. Staff use the **paper attendance procedure**; records are entered later through audited manual entry.
3. The limit is raised (or the anomaly removed and the limit kept) **only with the Owner's explicit approval**, and the Owner changes it personally. Services then redeploy automatically; verify that the API, web and database are up and that the latest attendance record is present, then resume kiosk use.
4. The event, its cause and the new limit are recorded in the operations log.

**Residual financial risk of having no hard limit (recorded 2026-12-26):**

- There is **no automatic spending cutoff**. An anomaly is stopped only by a person, the Owner, acting on an alert or a usage check.
- Compute is bounded only by the per-service replica limits: at most about 3 × ($20 + $10) = **US$90 a month** if all three services ran at their caps for a whole billing cycle. Storage and backups add a few dollars.
- **Network egress is not capped** ($0.05 per GB; for example, 1 TB is about US$50).
- Expected usage stays about US$6–12 a month. Taxes and card fees are extra.

**What to do on an alert or unexpected usage:**

1. The Owner checks the HRMS project's usage page the same day and looks for the cause (a stuck process, memory growth, an egress spike). The alerts are workspace-wide and include SIS, so an alert may be caused by SIS usage.
2. Stopping or scaling down an HRMS service is the Owner's manual decision. While a service is down, staff use the **paper attendance procedure**; records are entered later through audited manual entry.
3. SIS is never modified.

- **Replica limits.** These cap the CPU and memory of each service. Railway documents that limits set too low "will cause your service to crash". Expected, but not documented: the service restarts and the other services keep running.

**Owner preference (2026-12-25):** Hobby in US East, subject to the deployment authorization (item 16, open). The Owner already has an active Hobby subscription: no plan is purchased or upgraded. Option D was approved as the spending-control target on 2026-12-25 (item 14) and amended on 2026-12-26 to run without a hard limit (above). Nothing is provisioned.

**Estimated monthly usage** (US dollars; three services, no extras). Railway bills measured usage, not the limits. These are estimates, not a quote.

The memory figures come from local measurement: during the local browser regression, the production builds used about 0.37 GB for the API and about 0.29 GB for the web server. Production load for 15 people is lighter.

| Item            | Assumption                                                                                                                     | Estimate              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| Memory          | `api` 0.25–0.4 GB, `web` 0.2–0.3 GB, PostgreSQL 0.1–0.3 GB: 0.55–1.0 GB in total, at $10 per GB-month                          | $5.50–10.00           |
| CPU             | 0.03–0.08 vCPU average in total (idle most of the time; short bursts at shift changes and nightly jobs), at $20 per vCPU-month | $0.60–1.60            |
| Volume storage  | 0.3–0.7 GB used, including filesystem overhead, at $0.15 per GB-month                                                          | $0.05–0.11            |
| Backups         | Daily (kept 6 days) and weekly (kept 27 days), billed on incremental size: under 1 GB                                          | $0.02–0.15            |
| Network egress  | 1–5 GB a month of pages and API responses to browsers and kiosks; database traffic stays private and unbilled                  | $0.05–0.25            |
| **Usage total** |                                                                                                                                | **about $6.20–12.10** |
| **Hobby bill**  | The larger of $5 and usage                                                                                                     | **about $6–12/month** |

**One-time events in the first billing cycle** (each priced at the rates above):

| Event                                                                | Cost                |
| -------------------------------------------------------------------- | ------------------- |
| Builds and provisioning                                              | Free                |
| Synthetic acceptance                                                 | Normal running cost |
| Restore drill: a restored PostgreSQL copy for about 2–4 hours        | Under $0.05         |
| Reinitialization: old and new database overlapping for about an hour | Under $0.05         |
| **Total**                                                            | **Under $0.50**     |

**Canadian customer: currency and tax** (assumptions; confirm with IOK's accountant):

- **Currency.** Railway prices and charges in US dollars. A Canadian card converts at the issuer's rate, and most add a foreign-transaction fee of about 2.5%.
  - At an assumed USD/CAD of 1.35–1.45 (check on the day), $6–12 is about **CAD 8.30–17.80** before tax.
- **Sales tax.** Railway "may collect applicable sales tax and VAT … based on your billing location", shown on the invoice.
  - In Ontario, HST is 13%. Whether Railway charges it, or IOK self-assesses it, depends on IOK Foundation's GST/HST registration and how the service is used.
  - A registered charity may be able to claim public-service-body rebates.
  - The billing address and any tax ID must be entered correctly in Railway's billing settings.
- **Expected total.** About **CAD 9.50–20.20 per month**, including 13% HST and a 2.5% card fee if both apply.

**Historical option comparison (2026-12-25).** Applies now: **Option D as amended 2026-12-26**, with no hard limit. Its cost bound is the one described for Option A below (replica limits, egress not capped), with the alert amounts the Owner has already configured on the workspace. Options A, B and C were not approved.

| Option                                                                                                                                                                                                    | Cost ceiling                                                                                                                                                                                                                         | Effect on attendance                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A.** $15 email alert, no hard limit, replica limits on each service (proposed: 1 vCPU and 1 GB each, adjusted from synthetic-phase usage)                                                               | Compute bounded by the replica limits: at most about 3 × ($20 + $10) = **$90/month** if all three services ran at their caps all month. Storage and backups add a few dollars. **Egress is not capped**, so there is no hard ceiling | No spending shutdown. Only a service that exceeds its own cap restarts                                                                                                                                           |
| **B.** $15 email alert, replica limits as in A, and a **$100 hard limit** as a backstop (compute is already capped near $90, so the limit mainly catches an egress anomaly)                               | **$100/month**                                                                                                                                                                                                                       | Shutdown only after the 75% ($75) and 90% ($90) emails, at about 8–20 times the expected bill                                                                                                                    |
| **D.** (as approved 2026-12-25; hard limit removed 2026-12-26) Hobby, US East; $15 email alert; **$25 hard limit**; replica limits as in A; daily and weekly backups; one deployment; three services only | **$25/month** in usage. With the 13% HST and a 2.5% card fee, about **CAD 39–42** at USD/CAD 1.35–1.45                                                                                                                               | Warning emails at $15 (alert), $18.75 (75%) and $22.50 (90%). Shutdown at about 2–4 times the expected usage: an anomaly of about $13–19 a month above normal takes attendance offline until the limit is raised |
| **C.** As first proposed: $15 email alert and a $40 hard limit                                                                                                                                            | **$40/month**                                                                                                                                                                                                                        | Shutdown at about 3–8 times the expected bill. An anomaly such as a runaway job or an egress spike can take attendance offline until the limit is raised                                                         |

**Option D: headroom assessment** (written for the 2026-12-25 US$25 hard limit. Since the 2026-12-26 amendment, the points about reaching the limit and about billing timing are historical; the replica-limit points still apply).

- **Sufficient for normal use, with headroom of about 2–4 times:**
  - initial provisioning (builds are free);
  - synthetic acceptance;
  - the restore drill;
  - reinitialization (together under $0.50);
  - production at the expected $6–12.
- **Not sufficient for anomalies.** Each of these would reach $25 within the month:
  - a stuck process holding one vCPU, about $20/month ($0.67 a day);
  - memory growing to the replica caps, up to $10/month per service;
  - an egress flood of about 300 GB, $15.

  The three warning emails come first; a runaway vCPU from the start of the cycle reaches $25 in about 2–3 weeks.

- **Replica limits do not reduce the normal bill.** They only cap anomalies.
  - Proposed caps: `api` 1 vCPU and 1 GB, `web` 1 vCPU and 1 GB, PostgreSQL 1 vCPU and 1 GB.
  - That is about 2.5–4 times the measured memory. Node runs one main thread, so 1 vCPU matches how the API uses CPU.
  - **Before go-live:** record the peak memory during the local IP-2 recalculation runs, and the Railway metrics during synthetic acceptance. Raise any cap that is under 2 times the observed peak.
  - The performance gates themselves run on the Owner's MacBook (conditions recorded) and are not changed.
- **Billing timing.**
  - The limit applies per billing cycle, which starts when the plan is subscribed. Railway restarts workloads at the next cycle.
  - Whether the hard limit is compared with gross usage or with usage after the $5 included amount is **not stated** (see "Subscription versus usage" above); the Owner checks it on the usage page when setting the limits.

**Amended operating conditions (Owner, 2026-12-26):**

1. the existing workspace usage alerts stay configured and go to an inbox the Owner reads daily;
2. replica limits are set on each HRMS service (`api`, `web`, PostgreSQL) as proposed above;
3. HRMS resource usage is checked on the HRMS project's own usage page **daily during the first two weeks of actual production operation, then weekly**. The alerts are workspace-wide and include SIS, so they cannot isolate HRMS and may fire because of SIS usage;
4. the paper procedure, in parallel for at least the first two weeks, covers any outage.

**Superseded 2026-12-26 (kept for the record): Approved (Owner, 2026-12-25): Option D**, operated on these conditions:

1. the alerts go to an inbox an Owner reads daily;
2. an Owner can raise the limit the same day; services then redeploy automatically;
3. usage is reviewed on Railway's usage page daily in the first week. Then the limit is set to at least 2.5 times the observed monthly run-rate if that exceeds $25;
4. the paper procedure, in parallel for at least the first two weeks, covers any outage.

If any condition cannot be met, the Owner decides whether to change the limit; Option B ($100) was the lower-outage-risk alternative and is not approved.

**Under every option:**

- The alerts go to an email address an Owner reads daily.
- The paper attendance procedure covers any outage. Records are entered later through audited manual entry.

<!-- spending-controls: end -->

## 2. Provisioning (after 0.1–0.4)

1. **Project.** Create the project and its single environment. Confirm the approved spending controls (§1.2, as amended 2026-12-26: the existing workspace usage alerts in place, no hard limit) first, and set the replica limit of each service as it is created.
2. **Database.**
   - Create the `pg-acceptance` service on the PostgreSQL 17 tag.
   - Turn on the daily and weekly backup schedules.
   - Do not enable point-in-time recovery, public access or a TCP proxy.
   - Recommended: `ALTER DATABASE … SET jit = off` (DEPLOYMENT.md §2).
3. **Roles (TF3/B13-5).**
   - Open an operator SQL session as the administrator with `railway connect pg-acceptance`. It tunnels over SSH when the database has no public TCP proxy, so no proxy is enabled.
   - Apply `apps/api/prisma/roles/database-roles.sql` (PR #83). It creates `iok_owner` `NOLOGIN` with no password.
   - Set the `iok_app` password interactively with `\password iok_app`, never on a command line. `iok_owner` gets a new password only when a release window is opened (step 6), and loses it when the window closes.
4. **Secrets.** Generate `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER` (`openssl rand -base64 32` each) on an Owner's machine.
   - Store them only in **sealed** Railway variables and in the offline escrow, labelled "SYNTHETIC".
   - These are **synthetic-phase** secrets. They are replaced in §5, together with the role passwords.
5. **`api` service.**
   - Variables from `deploy/api.production.env.example`.
   - `NODE_ENV=production`.
   - `DATABASE_URL` (`iok_app`) over private networking, with the host referenced by the service name `pg-acceptance`, sealed. **Never** `MIGRATION_DATABASE_URL` or the `postgres` URL on `api`.
   - Start command as in DEPLOYMENT.md §3; **no pre-deploy command**; automatic deploys disabled.
   - `TRUST_PROXY_HOPS=1`.
   - Job settings at their defaults.
   - No public domain. Health check `/api/v1/health/ready`.
   - **`migrate` service (5a)** as in DEPLOYMENT.md §4: start command from there, restart policy Never, automatic deploys disabled, no `DATABASE_URL`, and no `MIGRATION_DATABASE_URL` outside a release window.
6. **First release (empty database).** The release steps of DEPLOYMENT.md §4, with the role script and D-14 **before** the new `api` is deployed (rule below):
   1. administrator: `\password iok_owner`, then `owner-login.sql` with `window=open`;
   2. set `migrate`'s sealed `MIGRATION_DATABASE_URL` to the owner URL;
   3. pre-release backup (on an empty database this records the starting point);
   4. deploy `migrate`; wait for **Completed**. Any other end: stop, close the window, investigate;
   5. administrator: `owner-login.sql` with `window=close`; remove the `migrate` deployment and delete its `MIGRATION_DATABASE_URL`;
   6. administrator: re-apply `database-roles.sql` and run **D-14**, which must pass. If either fails, do not deploy `api`: investigate (the previous `api`, if any, keeps running on the old grants);
   7. deploy `api` (same commit), wait for its health check, then `web`. Fill in the release record (§6a).

   **Rule for every release (part of D-14):** after any migration, the role script is re-applied and D-14 passes, verifying the restricted runtime permissions, **before** the new `api` deployment is started. During steps 4–6 of a later release the previous `api` deployment keeps serving; the only grants a migration can widen meanwhile are the runtime role's default privileges on objects that migration created (`_prisma_migrations` and `audit_events` are narrowed by the job itself), and the previous build does not use new objects.

7. **`web` service.**
   - Variables from `deploy/web.production.env.example`.
   - `API_INTERNAL_URL=http://<api>.railway.internal:<port>`.
   - `WEB_TRUSTED_PROXY_HOPS=0` until D-4 passes.
   - Generate the Railway domain; set `ALLOWED_ORIGINS` and `APP_PUBLIC_URL` on `api` to that https origin.
8. **Checks.** Run D-1 to D-16 (DEPLOYMENT.md §8) and record the results. D-14 is the role check, D-15 the exception-identifier check, D-16 the function pins.
   - **D-4 passed:** set `WEB_TRUSTED_PROXY_HOPS=1`.
   - **D-4 failed:** keep it at 0 and report.

## 3. Synthetic-data acceptance (Dec 29)

Use synthetic names and test email addresses only (for example `owner1@example.test`).

1. **First run** (DEPLOYMENT.md §7) with two **synthetic** Owner accounts and MFA (exercises the Owner-controls-Owner path; production has one Owner).
2. **Functional walkthrough (G10)** of every initial-scope capability:
   - accounts and profiles: create, view, edit, archive and reactivate;
   - linking, using the existing functionality;
   - assignments and schedules (publish);
   - kiosk registration and configuration;
   - profile creation with a manually entered synthetic employee ID (5–10 digits, for example `0004217`); a duplicate ID and an ID differing only in leading zeros (`4217` against `04217`) are refused; directory search by the ID;
   - Owner-only employee ID correction with a reason; the old ID is refused for any other profile afterwards;
   - PIN issue and reset; the employee ID is unchanged afterwards;
   - clock in and out on a tablet with the synthetic employee ID and PIN;
   - view and correct attendance;
   - timesheets.
3. **Tablets.** T1–T11 on both tablets (phase-4/KIOSK-TABLET-VERIFICATION.md). Start T4 (overnight sleep).
4. **Restore drill (G7).**
   - Take a manual backup and use **Restore into new service** only. Never restore in place during the synthetic phase.
   - Run the fingerprint and D-15/D-16 checks against the restored copy. Record the elapsed time against the proposed RTO.
   - Delete the restored service **and its volume** the same day.
5. **Security headers and cookies:** D-2, D-3 and D-7 on the live domain.
6. **Go or no-go for reinitialization:** every item passed or has a recorded Owner decision. Record the evidence outside Railway (§5, R1).

## 4. Never on this deployment

- Real employee data before §5 is complete and §6 has passed.
- `prisma migrate dev`, `db push`, or any manual DDL as the runtime role.
- More than one `api` replica, or PgBouncer in transaction mode.
- A database TCP proxy or public access.
- An in-place restore, or point-in-time recovery, during the synthetic phase.

## 5. Reinitialization before real onboarding (Dec 30 morning)

<!-- reinit-procedure: begin (kept word-for-word identical in RAILWAY-DEPLOYMENT-CHECKLIST.md §5 and INITIAL-DEPLOYMENT-PLAN.md §11.1) -->

**Status:** documentation only. Nothing here has been carried out. Every deletion below is performed only on the day, with the Owner's explicit go at that moment.

**Goal:** no synthetic row, account, device key, credential, backup, restored copy or archive remains, and production starts from an empty, freshly migrated database.

**Accepted residue**, synthetic only:

- Railway service logs, kept up to 7 days on Hobby;
- the deleted volume, restorable for 48 hours. Its expiry time is recorded in R14.

**Method: complete replacement of the synthetic PostgreSQL service and its volume.** This is preferred over dropping and recreating the database inside the same service, because that would leave behind:

- the old volume's backups;
- the cluster-wide roles;
- any restored copies.

Clearing tables is not possible either: the audit and append-only tables refuse deletion by design.

**Railway behaviour this relies on** (Railway documentation, retrieved 2026-12-25):

| Behaviour                                                                                                                                                                                                   | Status                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A deleted volume is queued and permanently deleted within 48 hours. Until then it can be restored from a link Railway sends by email                                                                        | Documented                                                                                                                                                                                                          |
| Wiping a volume deletes all its backups                                                                                                                                                                     | Documented                                                                                                                                                                                                          |
| Deleting a standalone database service also deletes its volume and that volume's backups                                                                                                                    | **Not documented.** Railway documents only that reverting a high-availability cluster to standalone keeps the node volumes. Handled by deleting the backups (R4) and the volume (R5) explicitly, then checking (R6) |
| **Restore into new service** creates a separate service and volume, with the original's variables and credentials. Deleting the copy does not affect the original                                           | Documented                                                                                                                                                                                                          |
| An in-place restore keeps the previous volume, unmounted, together with backups newer than the restore point                                                                                                | Documented. In-place restore is therefore not used in the synthetic phase                                                                                                                                           |
| Point-in-time recovery archives to a separate bucket. Turning it off on a standalone database stages the bucket's deletion; a high-availability cluster keeps it. The window starts only when it is enabled | Documented. Point-in-time recovery is therefore not enabled in the synthetic phase                                                                                                                                  |
| `railway connect` opens `psql` through an SSH tunnel when the database has no public TCP proxy                                                                                                              | Documented                                                                                                                                                                                                          |
| Sealed variables are write-only: not shown in the dashboard, API or CLI                                                                                                                                     | Documented                                                                                                                                                                                                          |
| Exact PostgreSQL 17 image tag                                                                                                                                                                               | Verify at provisioning                                                                                                                                                                                              |
| Region choice is available on Hobby                                                                                                                                                                         | Documented                                                                                                                                                                                                          |

**Synthetic-phase conditions that keep the replacement clean** (set at provisioning):

- **Service names.** The synthetic database service is named `pg-acceptance` and the production one `pg-production`.
  - The `api` variables reference the database **by service name**.
  - After the replacement, any reference left to `pg-acceptance` therefore fails visibly instead of reaching synthetic data.
- **No PITR, TCP proxy or in-place restore** in the synthetic phase.
- **The restore drill** uses **Restore into new service** only. The restored copy and its volume are deleted the same day.
- **Escrow.** Synthetic-phase secrets are labelled "SYNTHETIC" in the escrow.

**Steps** (Dec 30 morning, with an Owner present):

1. **R1 Evidence first.**
   - Record the synthetic acceptance results outside Railway: check outputs, screenshots, T1–T11 and T4, and the restore-drill timings.
   - After R5 they cannot be regenerated.
   - No real data exists yet, so nothing needs a backup.
2. **R2 Inventory.**
   - Record every service, volume, bucket and backup, both manual and scheduled.
   - Record the **names** of the `api` and `web` variables and of the environment's shared variables, and mark each one that references `pg-acceptance`.
3. **R3 Restored copies and archives.**
   - Delete every `pg-acceptance-restored-*` service together with its volume.
   - Delete any point-in-time-recovery bucket.
   - Confirm that `DOCUMENT_STORAGE` was unset or `none` during the synthetic phase, so no document files exist outside the database.
   - Expected: none, under the conditions above.
4. **R4 Synthetic backups.**
   - In `pg-acceptance` → **Backups**, turn off every schedule. Unlock any locked backup, then delete every listed backup, manual and scheduled.
   - The list must end empty.
5. **R5 Service and volume.**
   - Delete `pg-acceptance`. Before deploying the staged change, confirm that it lists **only** `pg-acceptance` and its volume: no `api`, no `web`, no other volume.
   - If the volume remains in the project unattached, delete it too.
   - Never use the 48-hour restoration link from Railway's email.
6. **R6 Check.**
   - The project shows no `pg-acceptance` service, no unattached volume, no bucket and no restored copy.
   - Record this.
7. **R7 New database.**
   - Create `pg-production` on PostgreSQL 17:
     - private, with no public access;
     - daily and weekly backup schedules on;
     - monthly backups and point-in-time recovery only as the Owner approves.
   - Set `jit = off` (DEPLOYMENT.md §2).
   - The new service has its own administrator credentials (**verify**: not stated in the documentation).
8. **R8 Roles and migration credentials.**
   - Through `railway connect pg-production`, as the administrator, apply `apps/api/prisma/roles/database-roles.sql`.
   - Set a **new** `iok_app` password interactively. `iok_owner` stays `NOLOGIN` without a password until R11 opens a window with a new password.
   - Never reuse a synthetic-phase password.
9. **R9 Application secrets and environment references.** On `api`:
   - `DATABASE_URL` (`iok_app`) points at `pg-production` with the new password; `api` has no `MIGRATION_DATABASE_URL`, and `migrate`'s is set only in the R11 window;
   - new `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER`;
   - `MFA_ENCRYPTION_PREVIOUS_KEYS` and `KIOSK_PIN_PREVIOUS_PEPPERS` stay **empty**, so no synthetic key survives as a "previous" key;
   - every secret variable is sealed.

   Then check again every variable name recorded in R2, shared variables included: none references `pg-acceptance`.

10. **R10 Escrow.** Destroy the SYNTHETIC escrow copies, and escrow the new keys.
    - The role passwords are not escrowed: sealed variables cannot be read back. In a recovery they are reset with `\password` as the administrator, and the sealed variables are updated to match.
11. **R11 Redeploy.**
    - Run the release as in RAILWAY-DEPLOYMENT-CHECKLIST.md §2 step 6, against `pg-production`: open the owner window with a new password, set `migrate`'s `MIGRATION_DATABASE_URL`, deploy `migrate` and wait for **Completed**; close the window and remove `migrate`'s variable; re-apply the role script and pass D-14; only then deploy `api`, then `web`.
    - The role-script re-run (DEPLOYMENT.md, "After every migration") is required in particular because the employee ID migration recreates the `attendance_invariant_violations` view as the owner role, which leaves the runtime role with default write grants on it until the script converges them (harmless, the view is not updatable; EMPLOYEE-ID.md §9). If the role script's closing checks ran without its convergence step, they would report `role separation check failed (nothing applied): attendance_invariant_violations: has INSERT; … UPDATE; … DELETE`.
    - Run D-9, D-14, D-15 and D-16 before deploying `api`. All must pass.
    - Complete the release record (RAILWAY-DEPLOYMENT-CHECKLIST.md §6a), including the owner-login closure check.
12. **R12 Empty check.** With count queries through `railway connect`, confirm that no user, person, kiosk device, PIN or attendance event exists before the bootstrap.
13. **R13 People and devices.**
    - Delete the synthetic Owners' authenticator entries, and destroy the synthetic recovery codes and test-PIN notes.
    - On each tablet, choose "Set up with a new code", then "Remove and set up again". This removes the synthetic device key; the tablets are enrolled again during the bootstrap.
    - Synthetic-phase browser sessions cannot be used: their database is gone.
14. **R14 Record.** Record R1–R13 with the time and the operator for each step, and the deleted volume's 48-hour expiry time.

**Recovery implications:**

- **Synthetic data.** After R5 it is unrecoverable by design, apart from Railway's 48-hour volume restoration, which is not used. What remains is the R1 evidence.
- **Production recovery** starts with `pg-production`.
  - Its first manual backup is taken after the Dec 30 data entry, and the daily schedule follows.
  - Until then, the paper records and the data-entry sources are the recovery path.
  - Point-in-time recovery, if approved, covers only the time after it is enabled.
- **Restore mechanism.** The Dec 29 drill proves it in the same project. A drill on real data in the first week remains proposed.
- **If R7–R12 fail,** nothing real is lost: repeat them on a fresh `pg-production`. If they cannot pass by Dec 30 midday, the go/no-go is the Owner's decision.

**Fallback** (only if the replacement cannot be done as documented, and only by the Owner's decision):

- Drop and recreate the application database and the `iok_owner` and `iok_app` roles inside the same service, then delete every backup of that volume.
- The volume's history remains, so this is recorded as an exception.

<!-- reinit-procedure: end -->

## 6. Production bootstrap and onboarding (Dec 30)

1. Bootstrap the first real Owner, Rahil Ashraf (DEPLOYMENT.md §7), with `railway ssh` on `api`. Enroll MFA **with the same secret on the backup device**, and store the recovery codes as in 0.4. A second Owner is optional and deferred (item 18).
   - Create the two Program records with exactly these names: **"IOK Foundation"** and **"IOK Islamic School"** (item 19).
   - **The Owner does not take part in attendance (O-SA2, resolved).** Create no workforce profile, employee ID, kiosk PIN, schedule or timesheet-approval arrangement for the Owner's administrative account. The Owner never creates a Person for themselves, and never approves, enters or corrects any record of their own.
2. **Employees and employee IDs.** IOK staff authorized to create workforce profiles create each employee with the **employee ID entered manually** (5–10 digits, kept exactly as entered, leading zeros included). The same ID is the kiosk ID: there is no separate attendance number to issue. Then enter accounts and assignments, using the existing linking.
   - Check each ID against IOK's own record before saving. A wrong ID can be corrected **only by an Owner, with a recorded reason**; the old ID is retired permanently and never reused.
   - **Remediation check:** after data entry, confirm that no workforce profile is left without an employee ID (the remediation query and procedure are in `docs/phase-4/EMPLOYEE-ID.md` §5). Any profile found is fixed by an authorized administrator entering the correct ID; nothing is generated automatically.
3. Publish schedules. **Issue PINs privately**, separately from the employee ID. Issuing, resetting or revoking a PIN never changes the employee ID.
4. **Attendance policy deadline: save the organization policy and binding by Dec 30**, effective Dec 31. A new policy or binding takes effect the next day at the earliest in the organization time zone (P4-D34); one saved on Dec 31 applies from Jan 1 only, so Dec 31 would not be covered by it. Confirm the saved effective date reads Dec 31 before the end of Dec 30.
5. Register both kiosks; enroll and pin the tablets. Repeat T1, T6 and T12. Configure the IOK networks (P4-R2). On **each** tablet, one employee signs in with their **employee ID and private PIN** and the record appears on that person's attendance; the PIN is never shown or written down.
6. Take the first manual backup of `pg-production` and confirm it is listed.
7. **Go/no-go for Dec 31:** the go-live gate items (INITIAL-DEPLOYMENT-PLAN.md §7.1) are recorded as passed or decided by the Owner.

## 6a. Release record and owner-login closure (every release; single administrator)

The administrator and the release operator are the same person (item 17), so every release leaves a written record that the monthly audit review and the IOK officer's quarterly attestation can check (DECISIONS.md, controls C-SA1 to C-SA4).

| Field                                                                                          | Value |
| ---------------------------------------------------------------------------------------------- | ----- |
| Date and time (organization time zone)                                                         |       |
| Release commit (full SHA) and its CI result                                                    |       |
| Migrations applied (names)                                                                     |       |
| Owner-login window opened at / closed at                                                       |       |
| New window password set (yes; never reused)                                                    |       |
| D-14 result (role check)                                                                       |       |
| Owner login closed: `SELECT rolcanlogin FROM pg_roles WHERE rolname = 'iok_owner'` returns `f` |       |
| Role script re-applied and D-14 passed before the `api` deploy (time)                          |       |
| Anything unusual (break-glass, exceptional employee-ID correction, failed step)                |       |

- The closure query is run **after** the window is closed, as the administrator, and its output is copied into the record. A release is not finished until it shows `f`.
- The record is kept with the deployment documents. It contains no passwords or secrets.

## 7. Rollback

- **Code:** redeploy the previous Railway deployment. Migrations are forward-only (DEPLOYMENT.md §9).
- **Data:** restore from a backup into a new service; re-apply the role script to the restored copy and pass D-14, D-15 and D-16; only then point `api` at it. Delete the old service only after the Owner accepts the restored copy.
- **Attendance continuity:** if the deployment is unavailable, record on paper (the parallel record continues anyway) and enter the records later with audited manual entry.
