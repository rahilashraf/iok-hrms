# Railway deployment checklist (initial operational deployment)

**Status: PREPARED, NOT EXECUTED.**

- Nothing has been provisioned and nothing is spent.
- Provisioning requires the Owner's explicit Railway expenditure approval.
- [`DEPLOYMENT.md`](DEPLOYMENT.md) remains the runbook (topology, configuration, checks D-1 to D-16). This checklist puts those steps in order for one Railway deployment.

**The deployment is used twice:**

1. **Synthetic-data acceptance** (Dec 29). No real person, email address or PIN.
2. **Production**, after a clean reinitialization (§5), from Dec 30.

There is no separate test environment. The plan is in phase-4/INITIAL-DEPLOYMENT-PLAN.md §10–§11.

**Facts** are from Railway's documentation, retrieved 2026-12-25 (INITIAL-DEPLOYMENT-PLAN.md §10.1). Items marked **verify** are not confirmed by the documentation and are checked during provisioning.

Record every step with its date, the operator and the result. Never paste a secret into a ticket, chat, commit or log.

## 0. Before provisioning (all required)

| #   | Item                                                                                                                                                       | Done |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 0.1 | Owner approval of the Railway expenditure: plan, alert and hard limit (§1)                                                                                 |      |
| 0.2 | Release commit on `main` with all four CI checks green; local regression passed twice; Draft PRs for B2, B3 and the B6 tests merged by Owner authorization |      |
| 0.3 | Initial-workforce reference runs (IP-1 to IP-4) passed on the M3 MacBook against the release commit, or the Owner has decided how to proceed               |      |
| 0.4 | Two Owners available with authenticator phones; offline escrow ready for two secrets (sealed envelope or safe), separate from backups                      |      |
| 0.5 | IOK's public egress IP address(es) known (P4-R2), or accepted as pending until the on-site check                                                           |      |
| 0.6 | Both tablets charged, updated, and with screen-lock PINs set                                                                                               |      |

## 1. Proposed configuration (pending approval)

**Plan and spending**

- **Plan:** Hobby. The bill is the larger of $5 and usage; the estimate is about $5–12/month.
- **Spending alert:** $15.
- **Hard limit:** $40. Reaching it takes **every** service offline, so it is set well above the expected bill.
- **Region:** US East (Virginia). There is no Canada region. Region choice on Hobby: **verify**.

**Services**

| Service    | Public                                                        | Replicas                                  | Notes                                                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres` | No (no TCP proxy, except the temporary operator window in §2) | 1                                         | PostgreSQL **17** image tag (**verify** the exact tag). Backups: turn on daily and weekly schedules (on Hobby they are off by default). Do **not** add PgBouncer: the job leader needs a session connection. |
| `api`      | No public domain                                              | **1** (in-memory rate limits, job leader) | Build/start/health per DEPLOYMENT.md §3. Pre-deploy migration as the **owner** role; runtime as the **runtime** role (role-separation PR).                                                                   |
| `web`      | Railway-provided domain with automatic TLS                    | 1                                         | Build/start/health per DEPLOYMENT.md §3. Custom domain later (Hobby allows 2).                                                                                                                               |

## 2. Provisioning (after 0.1–0.4)

1. **Project.** Create the project and its single environment. Set the spending alert and the hard limit first.
2. **Database.**
   - Create the `postgres` service on the PostgreSQL 17 tag.
   - Turn on the daily and weekly backup schedules.
   - Recommended: `ALTER DATABASE … SET jit = off` (DEPLOYMENT.md §2).
3. **Roles (TF3/B13-5).**
   - Open an operator SQL session as the administrator, using the method chosen at provisioning. Railway's CLI `railway connect` needs a temporary public TCP proxy on `postgres`. Remove the proxy immediately after the session (**verify** the CLI behaviour).
   - Apply the role script from the role-separation PR.
   - Set both role passwords interactively, never on a command line.
4. **Secrets.** Generate `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER` (`openssl rand -base64 32` each) on an Owner's machine.
   - Store them only in Railway variables and in the offline escrow.
   - These are **synthetic-phase** secrets. They are replaced in §5.
5. **`api` service.**
   - Variables from `deploy/api.production.env.example`.
   - `NODE_ENV=production`.
   - `DATABASE_URL` uses the runtime role over private networking.
   - The pre-deploy migration uses the owner role's URL.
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
   - Take a manual backup and restore it **into a new service**.
   - Run the fingerprint and D-15/D-16 checks against the restored copy. Record the elapsed time against the proposed RTO.
   - Delete the restored service.
5. **Security headers and cookies:** D-2, D-3 and D-7 on the live domain.
6. **Go or no-go for reinitialization:** every item passed or has a recorded Owner decision.

## 4. Never on this deployment

- Real employee data before §5 is complete and §6 has passed.
- `prisma migrate dev`, `db push`, or any manual DDL as the runtime role.
- More than one `api` replica, or PgBouncer in transaction mode.
- Leaving the database TCP proxy enabled.

## 5. Reinitialization before real onboarding (Dec 30 morning)

**Goal:** no synthetic row, account, device, credential or backup remains, and production starts from an empty, freshly migrated database.

1. Record the result of T4 (tablets).
2. **Replace the database service.**
   - Delete the synthetic `postgres` service **and its volume**. Wiping a volume deletes its backups, which removes the synthetic backups.
   - Create a new PostgreSQL 17 service and turn on its backup schedules.
   - This is preferred over dropping tables: the database protections forbid deleting audit and append-only rows by design.
3. **Roles.** Re-apply the role script to the new database (§2 step 3), with **new** role passwords.
4. **Secrets.** Generate **new** `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER`.
   - Replace the Railway variables.
   - Destroy the synthetic-phase escrow copies and escrow the new ones.
5. **Redeploy.** Redeploy `api` with the new `DATABASE_URL` and migration URL, which runs the migrations on the empty database. Then redeploy `web`.
6. **Re-run D-9, D-14, D-15 and D-16** on the new database; all must pass.
7. **Confirm it is empty:** the users and persons tables contain no rows before the bootstrap.
8. **Tablets.** On each tablet, choose "Set up with a new code", then "Remove and set up again" (the old device no longer exists). Enroll later in §6.

## 6. Production bootstrap and onboarding (Dec 30)

1. Bootstrap the first real Owner (DEPLOYMENT.md §7), enroll MFA, and store the recovery codes offline. Invite the second Owner.
2. IOK staff enter employees, accounts and assignments, using the existing linking.
3. Publish schedules. Issue PINs privately.
4. Save the organization policy and binding today, effective Dec 31 (P4-D34).
5. Register both kiosks; enroll and pin the tablets. Repeat T1, T6 and T12. Configure the IOK networks (P4-R2).
6. Take a manual backup and confirm it is listed.
7. **Go/no-go for Dec 31:** the go-live gate items (INITIAL-DEPLOYMENT-PLAN.md §7.1) are recorded as passed or decided by the Owner.

## 7. Rollback

- **Code:** redeploy the previous Railway deployment. Migrations are forward-only (DEPLOYMENT.md §9).
- **Data:** restore from a backup into a new service, then point `api` at it after the D-15/D-16 checks.
- **Attendance continuity:** if the deployment is unavailable, record on paper (the parallel record continues anyway) and enter the records later with audited manual entry.
