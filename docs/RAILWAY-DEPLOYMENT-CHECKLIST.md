# Railway deployment checklist (initial operational deployment)

**Status: PREPARED, NOT EXECUTED.**

- Nothing has been provisioned and nothing is spent.
- Provisioning requires the Owner's explicit Railway expenditure approval.
- [`DEPLOYMENT.md`](DEPLOYMENT.md) remains the runbook (topology, configuration, checks D-1 to D-16). This checklist puts those steps in order for one Railway deployment.

**The deployment is used twice:**

1. **Synthetic-data acceptance** (Dec 29). No real person, email address or PIN.
2. **Production**, after a clean reinitialization (§5), from Dec 30.

There is no separate test environment. The plan is in phase-4/INITIAL-DEPLOYMENT-PLAN.md §10–§11.

**Facts** are from Railway's documentation, retrieved 2026-12-25 (INITIAL-DEPLOYMENT-PLAN.md §10.1, §1.2 and §5 below). Items marked **verify** are not confirmed by the documentation and are checked during provisioning.

Record every step with its date, the operator and the result. Never paste a secret into a ticket, chat, commit or log.

## 0. Before provisioning (all required)

| #   | Item                                                                                                                                                       | Done |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 0.1 | Owner approval of the Railway expenditure: plan, alert, hard-limit option (§1.2)                                                                           |      |
| 0.2 | Release commit on `main` with all four CI checks green; local regression passed twice; Draft PRs for B2, B3 and the B6 tests merged by Owner authorization |      |
| 0.3 | Initial-workforce reference runs (IP-1 to IP-4) passed on the M3 MacBook against the release commit, or the Owner has decided how to proceed               |      |
| 0.4 | Two Owners available with authenticator phones; offline escrow ready for two secrets (sealed envelope or safe), separate from backups                      |      |
| 0.5 | IOK's public egress IP address(es) known (P4-R2), or accepted as pending until the on-site check                                                           |      |
| 0.6 | Both tablets charged, updated, and with screen-lock PINs set                                                                                               |      |

## 1. Proposed configuration (pending approval)

### 1.1 Plan and services

- **Plan:** Hobby. Expected bill about $5–12/month (§1.2).
- **Region:** US East (Virginia). There is no Canada region. Region choice on Hobby: **verify**.

| Service                                           | Public                                                                                            | Replicas                                  | Notes                                                                                                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg-acceptance`, replaced by `pg-production` (§5) | No public access and no TCP proxy. Operator access uses `railway connect`, which tunnels over SSH | 1                                         | PostgreSQL **17** image tag (**verify** the exact tag). Daily and weekly backup schedules turned on (off by default on Hobby). No PgBouncer: the job leader needs a session connection. No point-in-time recovery in the synthetic phase            |
| `api`                                             | No public domain                                                                                  | **1** (in-memory rate limits, job leader) | Build, start and health per DEPLOYMENT.md §3. The pre-deploy migration runs as `iok_owner` (`MIGRATION_DATABASE_URL`); the runtime connects as `iok_app` (`DATABASE_URL`), per the role-separation PR. Database host referenced **by service name** |
| `web`                                             | Railway-provided domain with automatic TLS                                                        | 1                                         | Build, start and health per DEPLOYMENT.md §3. Custom domain later (Hobby allows 2)                                                                                                                                                                  |

### 1.2 Spending controls

<!-- spending-controls: begin (kept word-for-word identical in RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2 and INITIAL-DEPLOYMENT-PLAN.md §10.3) -->

**NOT APPROVED.** The proposed $15 email alert and $40 hard limit, and every option below, need the Owner's explicit expenditure authorization before anything is provisioned.

**Verified facts** (Railway pricing and cost-control documentation, retrieved 2026-12-25):

- **Plans:**
  - Hobby: $5/month, including $5 of usage. The bill is the larger of $5 and usage.
  - Pro: $20/month, including $20 of usage.
  - Free: apps sleep when idle. That is unsuitable for kiosks and the attendance jobs.
- **Resource prices:** RAM $10 per GB-month; CPU $20 per vCPU-month; volume storage $0.15 per GB-month; egress $0.05 per GB.
- **What is not charged, or charged incrementally:** builds are free. Backups are billed like volumes, on their incremental size only.
- **Usage limits.** An email alert and a hard limit are set separately.
  - The hard limit is optional; when set, its minimum is $10.
  - Railway emails at 75%, 90% and 100% of the hard limit.
- **Reaching the hard limit.**
  - **All workloads are taken offline, including the database. Production attendance stops:** the kiosks cannot record, and administrators cannot sign in.
  - Raising or removing the limit redeploys the services automatically. If that fails, they are redeployed manually.
  - Railway itself calls setting a hard limit "a possibly destructive action".
- **Replica limits.** These cap the CPU and memory of each service. A service that needs more than its cap crashes and restarts. The other services keep running.

**Expected bill:** about $5–12/month on Hobby. This is an estimate from unit prices and assumed usage, not a quote.

| Option                                                                                                                                      | Cost ceiling                                                                                                                                                                       | Effect on attendance                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A.** $15 email alert, no hard limit, replica limits on each service (proposed: 1 vCPU and 1 GB each, adjusted from synthetic-phase usage) | Bounded by the replica limits: at most about 3 × ($20 + $10) = **$90/month** if all three services ran at their caps all month, plus a few dollars for storage, backups and egress | No spending shutdown. Only a service that exceeds its own cap restarts                                                                                   |
| **B.** $15 email alert, replica limits as in A, and a **$100 hard limit** as a backstop                                                     | **$100/month**                                                                                                                                                                     | Shutdown only after the 75% ($75) and 90% ($90) emails, at about 8–20 times the expected bill                                                            |
| **C.** As first proposed: $15 email alert and a $40 hard limit                                                                              | **$40/month**                                                                                                                                                                      | Shutdown at about 3–8 times the expected bill. An anomaly such as a runaway job or an egress spike can take attendance offline until the limit is raised |

**Recommendation (proposal):** **B**.

- It keeps a firm ceiling.
- A shutdown needs an anomaly of about ten times the expected usage, and comes after two warnings.

**Under every option:**

- The alerts go to an email address an Owner reads daily.
- The paper attendance procedure covers any outage. Records are entered later through audited manual entry.

<!-- spending-controls: end -->

## 2. Provisioning (after 0.1–0.4)

1. **Project.** Create the project and its single environment. Set the approved spending controls (§1.2) first.
2. **Database.**
   - Create the `pg-acceptance` service on the PostgreSQL 17 tag.
   - Turn on the daily and weekly backup schedules.
   - Do not enable point-in-time recovery, public access or a TCP proxy.
   - Recommended: `ALTER DATABASE … SET jit = off` (DEPLOYMENT.md §2).
3. **Roles (TF3/B13-5).**
   - Open an operator SQL session as the administrator with `railway connect pg-acceptance`. It tunnels over SSH when the database has no public TCP proxy, so no proxy is enabled.
   - Apply `apps/api/prisma/roles/database-roles.sql` from the role-separation PR.
   - Set the `iok_owner` and `iok_app` passwords interactively, never on a command line.
4. **Secrets.** Generate `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER` (`openssl rand -base64 32` each) on an Owner's machine.
   - Store them only in **sealed** Railway variables and in the offline escrow, labelled "SYNTHETIC".
   - These are **synthetic-phase** secrets. They are replaced in §5, together with the role passwords.
5. **`api` service.**
   - Variables from `deploy/api.production.env.example`.
   - `NODE_ENV=production`.
   - `DATABASE_URL` (`iok_app`) and `MIGRATION_DATABASE_URL` (`iok_owner`) over private networking, with the host referenced by the service name `pg-acceptance`. Both are sealed.
   - Pre-deploy and start commands as in DEPLOYMENT.md §3–§4 (role-separation PR).
   - `TRUST_PROXY_HOPS=1`.
   - Job settings at their defaults.
   - No public domain. Health check `/api/v1/health/ready`.
6. **Deploy `api`.** Confirm the pre-deploy migration ran and the health check passes.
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

1. **First run** (DEPLOYMENT.md §7) with two **synthetic** Owner accounts and MFA.
2. **Functional walkthrough (G10)** of every initial-scope capability:
   - accounts and profiles: create, view, edit, archive and reactivate;
   - linking, using the existing functionality;
   - assignments and schedules (publish);
   - kiosk registration and configuration;
   - PIN issue and reset;
   - clock in and out on a tablet;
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

**Method: complete replacement of the synthetic PostgreSQL service and its volume.** This is preferred over dropping and recreating the database inside the same service, because that would leave behind:

- the old volume's backups;
- the cluster-wide roles;
- any restored copies.

Clearing tables is not possible either: the audit and append-only tables refuse deletion by design.

**Railway behaviour this relies on** (Railway documentation, retrieved 2026-12-25):

| Behaviour                                                                                                                                                         | Status                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A deleted volume is queued and permanently deleted within 48 hours. Until then it can be restored from a link Railway sends by email                              | Documented                                                                                                                                                                                          |
| Wiping a volume deletes all its backups                                                                                                                           | Documented                                                                                                                                                                                          |
| Deleting a standalone database service also deletes its volume and that volume's backups                                                                          | **Not documented.** Railway documents that deleting high-availability cluster services keeps their volumes. Handled by deleting the backups (R4) and the volume (R5) explicitly, then checking (R6) |
| **Restore into new service** creates a separate service and volume, with the original's variables and credentials. Deleting the copy does not affect the original | Documented                                                                                                                                                                                          |
| An in-place restore keeps the previous volume, unmounted, together with backups newer than the restore point                                                      | Documented. In-place restore is therefore not used in the synthetic phase                                                                                                                           |
| Point-in-time recovery archives to a separate bucket that remains until it is deleted. Its window starts only when it is enabled                                  | Documented. Point-in-time recovery is therefore not enabled in the synthetic phase                                                                                                                  |
| `railway connect` opens `psql` through an SSH tunnel when the database has no public TCP proxy                                                                    | Documented                                                                                                                                                                                          |
| Sealed variables are write-only: not shown in the dashboard, API or CLI                                                                                           | Documented                                                                                                                                                                                          |
| Exact PostgreSQL 17 image tag; region choice on Hobby                                                                                                             | Verify at provisioning                                                                                                                                                                              |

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
   - Record the **names** of the `api` and `web` variables, and mark each one that references `pg-acceptance`.
3. **R3 Restored copies and archives.**
   - Delete every `pg-acceptance-restored-*` service together with its volume.
   - Delete any point-in-time-recovery bucket.
   - Expected: none, under the conditions above.
4. **R4 Synthetic backups.**
   - In `pg-acceptance` → **Backups**, turn off every schedule, then delete every listed backup, manual and scheduled.
   - The list must end empty.
5. **R5 Service and volume.**
   - Delete `pg-acceptance` and confirm that the staged deletion lists both the service and its volume.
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
   - The new service has its own administrator credentials.
8. **R8 Roles and migration credentials.**
   - Through `railway connect pg-production`, as the administrator, apply `apps/api/prisma/roles/database-roles.sql`.
   - Set **new** passwords for `iok_owner` (migrations) and `iok_app` (runtime), entered interactively.
   - Never reuse a synthetic-phase password.
9. **R9 Application secrets and environment references.** On `api`:
   - `DATABASE_URL` (`iok_app`) and `MIGRATION_DATABASE_URL` (`iok_owner`) point at `pg-production` with the new passwords;
   - new `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER`;
   - `MFA_ENCRYPTION_PREVIOUS_KEYS` and `KIOSK_PIN_PREVIOUS_PEPPERS` stay **empty**, so no synthetic key survives as a "previous" key;
   - every secret variable is sealed.

   Then check again every variable name recorded in R2: none references `pg-acceptance`.

10. **R10 Escrow.** Destroy the SYNTHETIC escrow copies, and escrow the new keys.
11. **R11 Redeploy.**
    - Redeploy `api`: its pre-deploy command migrates the empty database as `iok_owner`. Then redeploy `web`.
    - Re-run D-9, D-14, D-15 and D-16. All must pass.
12. **R12 Empty check.** With count queries through `railway connect`, confirm that no user, person, kiosk device, PIN or attendance event exists before the bootstrap.
13. **R13 People and devices.**
    - Delete the synthetic Owners' authenticator entries, and destroy the synthetic recovery codes and test-PIN notes.
    - On each tablet, choose "Set up with a new code", then "Remove and set up again". This removes the synthetic device key; the tablets are enrolled again during the bootstrap.
    - Synthetic-phase browser sessions cannot be used: their database is gone.
14. **R14 Record.** Record R1–R13 with the time and the operator for each step.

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

1. Bootstrap the first real Owner (DEPLOYMENT.md §7) with `railway ssh` on `api`, enroll MFA, and store the recovery codes offline. Invite the second Owner.
2. IOK staff enter employees, accounts and assignments, using the existing linking.
3. Publish schedules. Issue PINs privately.
4. Save the organization policy and binding today, effective Dec 31 (P4-D34).
5. Register both kiosks; enroll and pin the tablets. Repeat T1, T6 and T12. Configure the IOK networks (P4-R2).
6. Take the first manual backup of `pg-production` and confirm it is listed.
7. **Go/no-go for Dec 31:** the go-live gate items (INITIAL-DEPLOYMENT-PLAN.md §7.1) are recorded as passed or decided by the Owner.

## 7. Rollback

- **Code:** redeploy the previous Railway deployment. Migrations are forward-only (DEPLOYMENT.md §9).
- **Data:** restore from a backup into a new service, then point `api` at it after the D-15/D-16 checks. Re-apply the role script to the restored copy and check D-14. Delete the old service only after the Owner accepts the restored copy.
- **Attendance continuity:** if the deployment is unavailable, record on paper (the parallel record continues anyway) and enter the records later with audited manual entry.
