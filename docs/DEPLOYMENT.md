# IOK-HRMS — Deployment Runbook

Status: **prepared for approval; nothing has been deployed.**

- First written in Phase 1, Batch 10, and extended through Phase 4. It covers the code on `main`.
- There is no active deployment. The earlier Railway deployment was removed by the Owner because of recurring costs.
- Production hosting requires separate explicit Owner approval and stays pending until the application is deployment-ready (OPEN-DECISIONS phase-4 §0an; [`phase-4/INITIAL-DEPLOYMENT-PLAN.md`](phase-4/INITIAL-DEPLOYMENT-PLAN.md) §10).
- Nothing in this runbook authorizes provisioning or spend.

This runbook covers the approved topology (decision Q9). Every step marked **[operator]** is
done by an authorized IOK operator after explicit approval. No Railway service, domain, DNS
record or database has been created by the development work.

## 1. Topology

```
Browser ──https──► Railway edge (TLS) ──► web: Next.js (public domain)
                                             │  same-origin /api/v1/* forwarder
                                             ▼  private network only
                                          api: NestJS ──► PostgreSQL (managed, private)
```

- **One public service:** `web`. Browsers only talk to it, and only same-origin `/api/v1/*` for
  data. There is no CORS.
- **One private service:** `api`. It has no public domain, binds to Railway's private network
  (`HOST=::`) and is reached as `http://<api>.railway.internal:<port>`.
- **One PostgreSQL database:** managed, private, with backups enabled
  ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)).
- **Single API instance.** There is no Redis, queue or extra long-running service. Two things depend on this:
  - rate limits are in memory (`apps/api/src/common/security/rate-limit.ts`; see
    [`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md#rate-limiting)), so a second instance would split the buckets;
  - the background attendance jobs elect one leader with a session-level PostgreSQL advisory lock
    (`apps/api/src/attendance-jobs/job-leader.ts`).

  Do not scale `api` horizontally.

- **One run-to-completion release job:** `migrate` (Owner decision R-TF3-3, 2026-12-25). It runs
  only during a release, applies the migrations as the owner role and exits; it is not running
  between releases (§4).

- **Direct, session-mode database connection.** `DATABASE_URL` must point at PostgreSQL itself, or at a session-mode pooler. A transaction-mode pooler (for example PgBouncer in transaction mode) is not supported: the job leader's session advisory lock would be lost or shared between clients.

### Client-IP trust boundary (must be configured exactly)

| Hop            | Who appends to `X-Forwarded-For`                                                                                                           | Setting                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Browser → edge | The browser may send anything; the edge **appends** the peer address (assumption to verify, D-4)                                           | —                                             |
| Edge → web     | The web app trusts **one** hop: it takes the last entry (the edge's), validates it as an IP literal and forwards **only that one address** | `WEB_TRUSTED_PROXY_HOPS=1`                    |
| Web → API      | The API trusts **one** hop: the web forwarder                                                                                              | `TRUST_PROXY_HOPS=1` (enforced in production) |

**The edge behaviour is an assumption until checklist D-4 confirms it.** If the edge does not
append, or the web service can be reached without going through it, set
`WEB_TRUSTED_PROXY_HOPS=0`. Then no client address is forwarded: clients share rate-limit
buckets, but none can choose its own address. Report the discrepancy for a decision.

**Railway finding (2026-12-27, D-4/D-8):** on Railway the last `X-Forwarded-For` entry that
reaches the web app is not the client address. Observed evidence: from one client whose
outbound address was confirmed single and stable, Railway's HTTP log showed one `srcIp`, while
the API recorded three different addresses (none equal to the client's, none private) for that
client's requests. Whom those addresses belong to was not established; what matters is that
per-IP limits, audit and session addresses and the kiosk network check were keyed on them
rather than on the client.
Railway documents `X-Real-IP` as the client's remote address. On Railway set
`WEB_CLIENT_IP_HEADER=x-real-ip` (with `WEB_TRUSTED_PROXY_HOPS=1`): the web app then forwards
only a single valid IPv4/IPv6 address from `X-Real-IP` and ignores `X-Forwarded-For` entirely.
A missing, empty, duplicated, multi-valued or malformed `X-Real-IP` forwards nothing (the API
then sees the web app: one shared bucket, never a caller-chosen address). This trusts the edge
to overwrite a client-supplied `X-Real-IP`; that is **not** proven by Railway's documentation
and must be shown by D-4 with a forged `X-Real-IP` before the setting is relied on. When no
usable `X-Real-IP` arrives, the web app logs a warning with a running count (never the value) at
most once a minute; a steady stream of them means the edge stopped setting the header and all
users share one bucket. Known limitation: per-IP limits key on single IPv6 addresses, so an IPv6
client can rotate within its /64 to escape the per-IP limits (the per-account limit still
applies). Rollback: unset `WEB_CLIENT_IP_HEADER` **and** set `WEB_TRUSTED_PROXY_HOPS=0` (the
documented safe default; unsetting the header alone returns to proxy-keyed addresses), then
redeploy `web`.

## 2. Configuration

Templates with placeholders only:
[`deploy/api.production.env.example`](../deploy/api.production.env.example) and
[`deploy/web.production.env.example`](../deploy/web.production.env.example). Real values live
only in Railway variables (see [`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md#secrets)).

Both services validate their configuration **at startup** and refuse to start on an unsafe
setting. The messages name the variable, never its value.

**API** (`apps/api/src/config/env.schema.ts`). In production:

- `ALLOWED_ORIGINS` and `APP_PUBLIC_URL` must be https;
- `SESSION_COOKIE_SECURE` cannot be false (the cookie is `__Host-iok_session`);
- the `dev-mailbox` delivery is refused;
- `TRUST_PROXY_HOPS` must be exactly `1`;
- `RATE_LIMIT_ENABLED` cannot be false;
- `MFA_ENCRYPTION_KEY` must be 32 random bytes and not a published test key;
- previous MFA keys must not contain the current one;
- session and lockout bounds are checked.

- `NODE_ENV` must be `production`: every guard above depends on it, and it defaults to
  `development` when unset (Batch 2.13 review I4). Check it in the Railway variables before
  every first deployment;
- `DOCUMENT_STORAGE` cannot be `memory` or `local` (P43), and document routes stay `503` until
  an approved provider and an approved malware scanner exist (P28, P30);
- `KIOSK_PIN_PEPPER` (Phase 4, Batch 4.2), when set, must be base64 of 32 random bytes and not
  the published test pepper; `KIOSK_PIN_PEPPER_VERSION` labels it and `KIOSK_PIN_PREVIOUS_PEPPERS`
  (`version:base64,…`) keeps retired peppers for verification only, never reusing the current
  version. Without a pepper, PIN issuance and kiosk identification fail closed (`503`). Generate it
  once (for example `openssl rand -base64 32`), keep it only in Railway variables, and never
  rotate it by replacement: losing it invalidates every PIN (BATCH-4.2-NOTES R-4.2-1);
- `KIOSK_OFFLINE_AFTER_MINUTES` (default 30) sets when a kiosk is shown as stale;
- `PREVIEW_RATE_LIMIT_MAX` (1–1000, default 10), `PREVIEW_RATE_LIMIT_WINDOW_MS` (1000–3600000,
  default 60000) and `PREVIEW_CONCURRENCY_MAX` (1–10, default 1): the per-user, per-route limit of
  the expensive previews (P38C-L2; [`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md#rate-limiting)).
  The defaults were approved by the Owner on 2026-12-25 (they also apply to the schedule
  publication preview); leave them unset unless the Owner sets other values;
- **attendance background jobs** run in the API process by the elected leader (§1). They are:
  - missing clock-out detection;
  - presence not-confirmed detection;
  - the physical-day recompute queue;
  - short-lived data cleanup.

  Settings:
  - `ATTENDANCE_JOBS_ENABLED` is on by default, except under `NODE_ENV=test`. Keep it on in production: with it off, missing clock-outs and unconfirmed presence are not detected, and queued physical-day recomputes do not run.
  - `ATTENDANCE_JOBS_INTERVAL_MS` is between 60000 and 86400000, default 900000 (15 minutes).
  - `ATTENDANCE_JOBS_BATCH_SIZE` is between 1 and 1000, default 100.
  - The defaults suit the initial deployment. Check the job status daily in the first weeks.

**Database settings (recommended, Batch 2.13).** Phase 2's scoped queries have high planner
costs that triggered PostgreSQL JIT compilation (about 0.4 s per query) for queries that run in
about 0.1 s. The expiring report turns JIT off for its own transaction. For this OLTP workload,
setting `jit = off` on the production database (`ALTER DATABASE … SET jit = off`) is
recommended; measure before and after. Do not set `default_transaction_isolation` above READ
COMMITTED for the runtime role or database: attendance writes are refused at any other isolation
level (§4, Batch 4.6-min B). The API pins READ COMMITTED on every connection it opens (startup
option, review S4), so a role or database preset does not reach it; do not put an `options`
parameter in `DATABASE_URL` (refused at startup).

**Database roles (B13-5, TF3; required).** The API's `DATABASE_URL` is the **runtime role**
`iok_app`, which owns nothing. Migrations use the owner role `iok_owner` through
`MIGRATION_DATABASE_URL`, a variable of the `migrate` job only, set only during a release window
(§4). `api` never has it. The administrator URL of the PostgreSQL service (`postgres`) is never
given to `api` or `migrate`. Setup:
[`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md#database-roles-approved-for-production-decision-b13-5-not-yet-applied-operator).

**Web** (`apps/web/src/instrumentation.ts`). In production, `API_INTERNAL_URL` (origin only)
and `WEB_TRUSTED_PROXY_HOPS` (0–5) must be set **explicitly**.

## 3. Build, start and health

| Service | Build                                                                                                  | Start                                                 | Health check                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| api     | `pnpm install --frozen-lockfile && pnpm --filter @iok/contracts build && pnpm --filter @iok/api build` | see below (refuses to start with an owner credential) | `GET /api/v1/health/ready` (DB reachable) on the private network; `/health/live` for liveness |
| web     | `pnpm install --frozen-lockfile && pnpm --filter @iok/contracts build && pnpm --filter @iok/web build` | `pnpm --filter @iok/web exec next start --port $PORT` | `GET /login` returns 200                                                                      |

`api` start command (Railpack runs it in a shell; checked with `dash`):

```sh
[ -z "${MIGRATION_DATABASE_URL+x}" ] || { echo "refusing to start: MIGRATION_DATABASE_URL is set on this service; it belongs only to the migrate job" >&2; exit 78; }; exec pnpm --filter @iok/api start
```

`api` has **no pre-deploy command**. `migrate` (the release job) is in §4.

Node.js 24 LTS (`.nvmrc`), pnpm 10.

## 4. Migrations

- **Production uses `prisma migrate deploy` only:** `pnpm --filter @iok/api db:migrate:deploy`.
  Never `migrate dev` and never `db push` against a shared or production database.
- **Each migration is applied once, in order, inside a transaction.** CI checks that the
  migrations equal the schema (`db:drift`). A fresh database and a restored backup are both
  checked by the rehearsal script.
- **Run migrations as a release step before the new API is deployed, as the owner role, in the
  run-to-completion `migrate` job** (Owner decision R-TF3-3, 2026-12-25). `migrate` is a Railway
  service on the same repository and branch: build command `pnpm install --frozen-lockfile`,
  restart policy **Never**, no cron schedule, no health check, no domain, automatic deploys
  disabled. Its start command:

  ```sh
  sh -c 'set -eu; : "${MIGRATION_DATABASE_URL:?is not set or empty}"; [ -z "${DATABASE_URL+x}" ] || { echo "refusing: DATABASE_URL is set on the migrate service" >&2; exit 78; }; export DATABASE_URL="$MIGRATION_DATABASE_URL"; pnpm --filter @iok/api db:migrate:deploy; exec pnpm --filter @iok/api db:runtime-narrowing'
  ```

  It exits 0 (deployment **Completed**) when every migration and the runtime narrowing succeeded,
  non-zero (**Crashed**, not restarted) otherwise. A missing or empty `MIGRATION_DATABASE_URL`
  stops it before Prisma runs (a nonzero exit: 2 under `sh`/dash, 1 under bash; the message names the variable, never a value); a
  `DATABASE_URL` on `migrate` (for example a reference to the PostgreSQL superuser) stops it too
  (exit 78). Never point `MIGRATION_DATABASE_URL` at the runtime role (the migration fails:
  `permission denied for table _prisma_migrations`) or at `postgres`. The second step
  (`prisma/roles/runtime-narrowing.sql`, as the owner) narrows `_prisma_migrations` and
  `audit_events` before the API is deployed.

- **The owner role can sign in only during a release window.** Outside it `iok_owner` is
  `NOLOGIN` without a password. Release order (who does what: SECURITY-OPERATIONS "Database
  roles", rollout step 4):
  1. administrator: `\password iok_owner` (new random password), then
     `apps/api/prisma/roles/owner-login.sql` with `window=open` (`LOGIN VALID UNTIL` now + 120
     minutes by default);
  2. release operator: `migrate`'s sealed `MIGRATION_DATABASE_URL` set to the new owner URL
     (staged change committed without redeploy: Alt + Deploy);
  3. release operator: pre-release backup as the owner (BACKUP-RECOVERY);
  4. release operator: deploy `migrate` ("Deploy Latest Commit"); wait for **Completed**. Any
     other end: stop here, do not deploy `api`, close the window, investigate;
  5. administrator: `owner-login.sql` with `window=close` (`NOLOGIN`, `PASSWORD NULL`, owner
     sessions ended); release operator: remove the `migrate` deployment and delete its
     `MIGRATION_DATABASE_URL` (Alt + Deploy);
  6. administrator: re-apply the role script (below) and run D-14, which must pass. If either
     fails, do not deploy `api`: the previous `api` deployment, if any, keeps serving on the
     previous grants; investigate;
  7. release operator: deploy `api` (same commit), wait for its health check, then `web`.

  Owner decision 2026-12-25 (part of D-14, not a separate gate): the restricted runtime
  permissions are re-established and verified **before** the new `api` deployment starts. During
  steps 4–6 of a later release the previous `api` keeps serving; the only grants a migration can
  widen meanwhile are the runtime role's default privileges on objects that migration created
  (`_prisma_migrations` and `audit_events` are narrowed by the job itself), which the previous
  build does not use.

  Railway does not order a GitHub-triggered deploy of one service after another (only batch
  deploys follow reference variables), so `api` and `migrate` have automatic deploys disabled
  and the order above is manual. If `api` were deployed before `migrate` completed, the new code
  could meet the old schema (availability; the database guards still hold): redeploy the previous
  `api` deployment, run `migrate`, then deploy `api` again. What this isolates, and what it does
  not: SECURITY-OPERATIONS "Migration credential isolation".

- **After every migration, once `migrate` has completed and the window is closed, and before the
  new `api` is deployed, re-apply the role script** `apps/api/prisma/roles/database-roles.sql` as the administrator and record D-14
  (SECURITY-OPERATIONS "Database roles", steps 5–7). With the default `owner_window=closed` it
  also stops if the owner role can still sign in or has a password. It is idempotent, converges the grants of
  objects the migration created, and stops rather than widen a table it does not list as
  narrowed. If it or D-14 fails, do not deploy the new `api` (the previous deployment keeps
  serving) and investigate.
- **Operator commands that read the migration history** (`prisma migrate status`, D-9, and the
  manual backup) cannot use the runtime role (it cannot read `_prisma_migrations`). Run them as the
  owner inside the release window, or as the administrator.
- **Existing data.** The Phase 1 migrations only create objects. One updates a catalogue row
  (`audit.read` → ACTIVE). None deletes data.
- **Function search_path.** Every `CREATE [OR REPLACE] FUNCTION` in `public` carries
  `SET search_path = pg_catalog, public, pg_temp`; CI's drift check fails on any unpinned
  non-extension function (N7-5, N8-1, D-19).
- **Isolation level.** Attendance writes (events, sessions, breaks, exceptions, correction
  requests) run at READ COMMITTED. The database refuses any other isolation level for them
  (N6-2, N7-4). Do not set `default_transaction_isolation` above READ COMMITTED for the runtime
  role or database.

### Attendance exception identifier guard (`20261207120000_attendance_exception_id_check`)

Owner decision: OPEN-DECISIONS §0s; design `docs/phase-4/PR56-EXCEPTION-ID-GUARD-DESIGN.md`. **No deployment is authorized by that decision.**

This migration refuses any database holding an attendance exception id that is not a random UUIDv4 (earlier builds created time-ordered UUIDv7 ids). It then adds the permanent constraint `attendance_exceptions_id_check`. It never modifies or deletes a record.

**Before deploying (operator):**

1. **Application compatibility.** The build being deployed, and every build that could run against this database afterwards (including a rollback target), must contain PR #56 or later. Check that the build contains this migration directory and that `raiseException` uses `randomUUID()`.
   - Older builds, and branches based on `main` before PR #56 (PR #50 included), generate UUIDv7 exception ids. Against a migrated database, every exception insert fails (`23514`): clients get a generic `500` and attendance capture stops for those requests.
   - **Prisma does not detect this.** An older build's `prisma migrate status` reports "up to date" and its `migrate deploy` reports "No pending migrations" against a migrated database (both observed). Update such branches with PR #56 first.
2. **Database state.** Take the pre-release backup. Then run the read-only check `apps/api/prisma/checks/attendance-exception-id-guard.sql` (for example `psql "$DATABASE_URL" -f …`).
   - Before the migration, `non_v4_rows` must be `0`.
   - If it is not `0`: a **disposable development database** may be recreated. A database with **retained data** must not be migrated. That is an incident: stop and escalate.

**If the migration fails:**

| Failure                                                                          | Meaning                                                                                                                  | Recovery                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `23514` "attendance_exceptions holds N identifier(s) that are not random UUIDv4" | Incompatible ids exist. Nothing was changed. Prisma records the migration as failed, and later deploys stop with `P3009` | **Development database:** drop and recreate it (synthetic data only). **Retained data:** fail closed, keep the API on the previous release, and treat it as an incident. Do not modify, delete or rewrite records. A remedy needs a separate Owner-approved design |
| `55P03` "canceling statement due to lock timeout" (after about 5 s)              | A long transaction held `attendance_exceptions`. Nothing was changed. Prisma records the migration as failed (`P3009`)   | Wait until the blocking transaction ends. Confirm with the check that `constraint_ok` is `false`. Then `pnpm --filter @iok/api exec prisma migrate resolve --rolled-back 20261207120000_attendance_exception_id_check` and deploy again. Prefer a quiet period     |
| Anything else                                                                    | Presumed rolled back; confirm with the check                                                                             | Investigate. Use `--rolled-back` only after the check shows `constraint_ok = false`                                                                                                                                                                                |

**Never** run `prisma migrate resolve --applied` for this migration. It records the migration without running it, and Prisma (`migrate status`, `migrate diff`) then reports everything up to date while the constraint is missing.

**After deploying:** run the check again. Expect `constraint_ok = true` and `non_v4_rows = 0` (checklist D-15). Prisma's migration status alone is not sufficient.

### Function search_path check (`20261208130000_function_search_path_hardening`)

Owner decision: OPEN-DECISIONS §0u (Batch 4.6-min B design D-19). Record: `docs/phase-4/DB-FUNCTION-HARDENING-NOTES.md`. **No deployment is authorized by that decision.**

This migration pins `search_path = pg_catalog, public, pg_temp` on all 116 application functions (the inventory of `main` `9428e70`). It changes only each function's configuration: no body, signature, owner, privilege, trigger, constraint, index or data changes. It then refuses to finish if any non-extension function outside the system schemas is still unpinned.

**Before deploying (operator):**

1. **Application compatibility.** No application code changes. Every build, older ones included, runs against a migrated database (the application never relies on the caller's search_path inside a function).
2. **Database state.** Take the pre-release backup. Run the read-only check `apps/api/prisma/checks/function-search-path.sql`. Before the migration, expect `unpinned_count` = `application_functions` = 116, `security_definer_count` = 0, `other_application_objects` empty and `extension_members` = `btree_gist 1.7: 188 functions, 264 members; citext 1.6: 47 functions, 89 members; plpgsql 1.0: 3 functions, 4 members`. Any other count means the database differs from the committed migrations: stop and investigate.

**If the migration fails:**

| Failure                                                                         | Meaning                                                                                                                                                                                                      | Recovery                                                                                                                                           |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `42P13` "application functions without exactly the required search_path pin: …" | A function exists that the committed migrations did not create, or a function carries another setting (for example a guard bypass flag). Nothing was changed (one transaction). Later deploys stop (`P3009`) | Incident: identify who created it and why. Never pin or drop it blindly. After a reviewed fix, `prisma migrate resolve --rolled-back` and redeploy |
| `42883` "function … does not exist"                                             | A function the migrations created is missing or has a different signature. Nothing was changed                                                                                                               | Incident, as above                                                                                                                                 |
| Anything else                                                                   | Presumed rolled back; confirm with the check                                                                                                                                                                 | Investigate. Use `--rolled-back` only after confirming nothing was applied                                                                         |

**Never** run `prisma migrate resolve --applied` for this migration. Prisma does not model function configuration: `migrate status` and `migrate diff` report the database as up to date whether or not the pins exist.

**After deploying:** run the check again. Expect `application_functions = 116`, `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects` empty and the same `extension_members` (checklist D-16). The check is schema-qualified and gives the same result under any session `search_path`. It checks configuration, not function bodies.

**Residual risk (until B13-5):** the pin does not stop a closer-matching overload created in `public` (for example an operator on an application enum). Only a role that can `CREATE` in `public` can do that; today that is the database owner. The check reports such objects (`other_application_objects`); role separation removes the capability. Connections that were open during the migration keep their cached copy of the `persons_display_name_idx` expression and stop using that index for the people-list sort until they reconnect (observed locally; results stay correct, only slower). New connections use the index. Restarting the API after the migration, the normal release step, clears this.

**Rule for every later migration:** a migration that creates or replaces a function must include `SET search_path = pg_catalog, public, pg_temp`. `CREATE OR REPLACE FUNCTION` without it silently removes the pin; the check and the integration suite detect this.

### Attendance session replacement (`20261209120000_attendance_session_replacement`)

Batch 4.6-min B: event correction, void, session replacement and correction-request acceptance. Design: BATCH-4.6MIN-B-DESIGN.md §4, §12.7, §13.7 and §14.4 item 6; record: `docs/phase-4/BATCH-4.6MIN-B-NOTES.md`. **No deployment is authorized by the Batch B decisions.** **Production prerequisite (D-10):** the B13-5 database role separation ([`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md#database-roles-approved-for-production-decision-b13-5-not-yet-applied-operator)) must be in place before this migration reaches production. It is an operational step, not part of this migration.

The migration is **forward-only and runs in one transaction** (Prisma sends the file as one multi-statement query; PostgreSQL runs it as one implicit transaction): everything applies or nothing does. It adds columns, indexes, the append-only `user_person_link_history` (backfilled from the current links and the `workforce.account.linked`/`.unlinked` audit records; nothing existing is rewritten), rebuilds the attendance guards, adds the database Person lock, the commit-time checks and the D-16 (a) manual self-entry guard, amends the invariant view (T2, T4) and ends with the function-pin assertion.

**Locks and expected duration.** With `SET LOCAL lock_timeout = '5s'`, it first takes `SHARE ROW EXCLUSIVE` on `persons` and `users`, then `ACCESS EXCLUSIVE` on `audit_events`, `attendance_events`, `timed_sessions`, `session_breaks`, `attendance_exceptions` and `attendance_correction_requests`, and holds them until it commits. While it runs, every request that reads or writes those tables waits, which in practice is every audited write and every attendance read or write. The new columns are metadata-only; the duration is dominated by the non-concurrent index builds on the attendance tables, the pre-check scans and the audit-trail backfill scan, so it grows with those tables. It has **not** been measured on production-sized data: rehearse it on a restored copy of the pre-release backup, record the time, and apply it in a quiet period. If a lock cannot be acquired within 5 s the migration fails with nothing applied (`55P03`, below).

**Before deploying (operator):**

1. **Application compatibility.** Deploy a build that contains this migration directory. Older builds' capture, manual-entry, detection and correction-request writes go through unchanged CAPTURE branches (for an older build's WRONG_TIME submit, the request guard fills `basis_head_event_id`). After the migration the database also refuses any MANUAL clock or break event recorded through an account that is or was linked to its Person (D-16 a); the API already refuses this with `403 SELF_ENTRY`.
2. **Database settings.** `default_transaction_isolation` must stay READ COMMITTED for the runtime role and database (§4): attendance writes are refused at any other level.
3. **Database state.** Take the pre-release backup. Run `apps/api/prisma/checks/function-search-path.sql`: before the migration expect `application_functions = 116` and `unpinned_count = 0` (checklist D-16 at the hardening's values).

**Fail-closed pre-checks.** The migration counts (never returns row data) and refuses, with `23514` (`check_violation`) and nothing applied, a database holding: a VOID session or a CORRECTION/VOID event (no released build writes them); an auto-closed break not ending at its session's clock-out (N7-6); a clock-out with more than one OPEN `MISSING_CLOCK_IN`, or an OPEN `MISSING_CLOCK_IN` not dated by its clock-out (D-18 ii); a `MISSING_CLOCK_OUT` that names no session (N1-c); an account-link audit record that names neither a readable account nor a readable Person.

**If the migration fails:**

| Failure                                                                         | Meaning                                                                                                                      | Recovery                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `23514` with one of the pre-check messages above                                | Existing rows the new rules cannot accept. Nothing was changed (one transaction). Later deploys stop (`P3009`)               | **Development database:** recreate it (synthetic data only). **Retained data:** an incident. Keep the API on the previous release; never modify, delete or rewrite records to pass the check. A remedy needs a separate Owner-approved design. Then `prisma migrate resolve --rolled-back 20261209120000_attendance_session_replacement` and redeploy |
| `55P03` "canceling statement due to lock timeout"                               | A long transaction held one of the locked tables. Nothing was changed (`P3009`)                                              | Wait for it to end, then `pnpm --filter @iok/api exec prisma migrate resolve --rolled-back 20261209120000_attendance_session_replacement` and deploy again. Prefer a quiet period                                                                                                                                                                     |
| `42P13` "application functions without exactly the required search_path pin: …" | A function exists that the committed migrations did not create, or carries another setting. Nothing was changed              | Incident, as for the hardening migration above                                                                                                                                                                                                                                                                                                        |
| Anything else                                                                   | Presumed rolled back; confirm that `timed_sessions.origin` does not exist and `migrate status` shows the migration as failed | Investigate. Use `--rolled-back` only after confirming nothing was applied, then redeploy                                                                                                                                                                                                                                                             |

**Never** run `prisma migrate resolve --applied` for this migration: Prisma would report the schema up to date while the guards, triggers and functions are missing.

**After deploying:** run `apps/api/prisma/checks/function-search-path.sql` again. Expect the inventory of every committed migration (`INVENTORY` in `apps/api/test/function-search-path-migration.int-spec.ts`): `application_functions = 132` (116 plus 16 from this migration), `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects` empty and the unchanged `extension_members` (checklist D-16). Run `prisma migrate status` (D-9) and confirm the invariant view `attendance_invariant_violations` is empty.

**Rollback.** There is no down migration. A failed apply leaves nothing behind (`migrate resolve --rolled-back`, then redeploy). After a successful apply, rollback is a **restore from the pre-migration backup only**, which loses every change since the backup, audit events included (§9). A defect found after release is fixed by a new reviewed forward migration.

### Attendance approvals (`20261213120000_attendance_approvals`)

Batch 4.6B PR-1: attendance-day approvals with automatic invalidation. Record: `docs/phase-4/BATCH-4.6B-NOTES.md`; decisions: OPEN-DECISIONS §0z. **No deployment is authorized.** The production prerequisites of the session-replacement migration (B13-5 role separation, D-10; TF6 rehearsal) apply unchanged.

The migration is **forward-only, additive and runs in one transaction**: two enums, the empty tables `attendance_approvals` and `attendance_approval_revisions`, eight pinned functions, the approval guards, and AFTER triggers on `attendance_day_assignments` and `attendance_exceptions`. No existing row is read or changed. It ends with the function-pin assertion.

**Locks and expected duration.** With `SET LOCAL lock_timeout = '5s'` it takes `SHARE ROW EXCLUSIVE` on `attendance_day_assignments` and `attendance_exceptions` (writes to them wait; reads continue) and holds it until it commits. There is no backfill or index build on existing data, so it is expected to finish in well under a second at any size; this has not been measured on production-sized data. If a lock cannot be acquired within 5 s it fails with nothing applied (`55P03`): wait for the long transaction to end, `pnpm --filter @iok/api exec prisma migrate resolve --rolled-back 20261213120000_attendance_approvals`, and deploy again.

**Before deploying:** take the pre-release backup; `default_transaction_isolation` must stay READ COMMITTED (approval writes are refused at any other level); run `apps/api/prisma/checks/function-search-path.sql` and expect `application_functions = 132`, `unpinned_count = 0`. Deploy a build containing this migration: an older build never writes approvals, and the new triggers only add work to derivation and exception writes.

**After deploying:** run the function check again: `application_functions = 140` (132 plus 8), `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects` empty, `extension_members` unchanged (checklist D-16). Run `prisma migrate status` and confirm `attendance_invariant_violations` is empty. `42P13` from the closing assertion is an incident, as for the earlier migrations. **Never** run `prisma migrate resolve --applied` for this migration.

**Rollback.** No down migration. After a successful apply, rollback is a restore from the pre-migration backup only (§9); a defect is fixed by a new forward migration.

### Policy recalculation (`20261215120000_attendance_recalculations`)

Batch 4.6B PR-2: retroactive policy revisions through a previewed, committed recalculation. Record: `docs/phase-4/BATCH-4.6B-PR2-NOTES.md`; decisions: OPEN-DECISIONS §0z (D-1) and §0ab. **No deployment is authorized.** The production prerequisites of the earlier attendance migrations (B13-5 role separation, D-10; TF6 rehearsal) apply unchanged.

The migration is **forward-only, additive and runs in one transaction**: the empty tables `attendance_recalculations` and `attendance_recalculation_days`, five pinned functions, immutability and insert guards on both tables, a deferred day-count check, and a deferred constraint trigger on `attendance_policy_revisions` (a revision effective on or before the date of any recorded attendance event must be created by a recalculation in the same transaction). No existing row is read or changed. It ends with the function-pin assertion.

**Locks and expected duration.** With `SET LOCAL lock_timeout = '5s'` it takes `SHARE ROW EXCLUSIVE` on `attendance_policy_revisions` (the new trigger) and on the tables the new foreign keys reference (`attendance_policies`, `attendance_policy_revisions`, `users`, `persons`): writes to them wait; reads continue. No backfill or index build on existing data, so it is expected to finish in well under a second; not measured on production-sized data. On `55P03` nothing is applied: wait for the long transaction, `pnpm --filter @iok/api exec prisma migrate resolve --rolled-back 20261215120000_attendance_recalculations`, and deploy again.

**Before deploying:** take the pre-release backup; run `apps/api/prisma/checks/function-search-path.sql` and expect `application_functions = 140`, `unpinned_count = 0`. An older build keeps working: it creates only prospective revisions (after today), which the new check accepts while no attendance event is dated in the future.

**After deploying:** run the function check again: `application_functions = 145` (140 plus 5), `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects` empty, `extension_members` unchanged (checklist D-16). Run `prisma migrate status` and confirm `attendance_invariant_violations` is empty. **Never** run `prisma migrate resolve --applied` for this migration.

**Rollback.** No down migration. After a successful apply, rollback is a restore from the pre-migration backup only (§9); a defect is fixed by a new forward migration.

### Allocation decisions (`20261216120000_attendance_allocation_decision_enums`, `20261216130000_attendance_allocation_decisions`)

Phase 4.6C PR-1: append-only allocation decisions for unscheduled or ambiguous timed attendance. Record: `docs/phase-4/BATCH-4.6C-NOTES.md`; decisions: OPEN-DECISIONS §0ac. **No deployment is authorized.** The production prerequisites of the earlier attendance migrations (B13-5 role separation, D-10; TF6 rehearsal) apply unchanged.

Two **forward-only, additive** migrations, each in its own transaction. The first only adds the enum values `DECIDED` (`attendance_allocation_role`) and `ALLOCATION_DECISION` (`attendance_recompute_reason`), because a value cannot be used in the transaction that adds it. The second creates the empty table `attendance_allocation_decisions` with its guards (append-only, insert guard), adds the nullable column `attendance_allocations.allocation_decision_id` with a foreign key and a partial index, replaces `attendance_allocations_role_check` (existing rows are re-validated; every existing row satisfies it, `DECIDED` rows do not exist yet), replaces `attendance_allocation_guard` and `attendance_approval_authored` (same names, pinned), adds a deferred overlap check for `DECIDED` rows, and ends with the function-pin assertion. No existing row is changed.

**Locks and expected duration.** With `SET LOCAL lock_timeout = '5s'`: `ACCESS EXCLUSIVE` on `attendance_allocations` (new column, constraint replacement; the constraint re-validation and the partial index build read every existing allocation row), so attendance derivation writes and reads of that table wait for the migration; `SHARE ROW EXCLUSIVE` on the tables the new foreign keys reference (`persons`, `timed_sessions`, `assignments`, `users`). Expected to be short (one scan of `attendance_allocations`); not measured on production-sized data. On `55P03` nothing is applied: wait for the long transaction, `pnpm --filter @iok/api exec prisma migrate resolve --rolled-back <migration>`, and deploy again. The enum migration cannot be rolled back after it commits (PostgreSQL cannot drop an enum value); an older build ignores the new values.

**Before deploying:** take the pre-release backup; run `apps/api/prisma/checks/function-search-path.sql` and expect `application_functions = 145`, `unpinned_count = 0`. An older build keeps working against the new schema: it never writes `DECIDED` rows or decisions, and its allocation inserts leave the new column null.

**After deploying:** run the function check again: `application_functions = 148` (145 plus 3), `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects` empty, `extension_members` unchanged (checklist D-16). Run `prisma migrate status` and confirm `attendance_invariant_violations` is empty. **Never** run `prisma migrate resolve --applied` for these migrations.

**Rollback.** No down migration. After a successful apply, rollback is a restore from the pre-migration backup only (§9); a defect is fixed by a new forward migration.

### Guard flag hardening (`20261225120000_guard_flag_hardening`)

TF3 / B13-5, Owner decisions of 2026-12-25 (R-TF3-1 option B; no guard bypass accepted; SECURITY-OPERATIONS "Database roles"). **No deployment is authorized.**

One **forward-only** migration in one transaction. It replaces five guard functions (same names, triggers unchanged, pinned `search_path`): `access_system_role_guard` and `organization_identity_guard` honour `iok.allow_system_role_change` and `iok.allow_organization_settings_change` only when both `session_user` and `current_user` are members of the role that owns the guarded table (in production `iok_owner`; in a single-role database the role that migrates, so nothing changes there); `assignment_context_history_insert_guard`, `assignment_context_history_update_guard` and `attendance_approval_guard` honour `iok.assignment_context_writer` and `iok.attendance_approval_invalidation` only inside the database's own trigger chain (`pg_trigger_depth() > 1`) or for that owner. It changes no table, trigger, grant or row, adds no function and ends with the function-pin assertion. Error messages are unchanged; a refused migration-only flag adds a DETAIL.

**Locks and expected duration.** `CREATE OR REPLACE FUNCTION` only: no table lock beyond the catalogue; instant. On `55P03` nothing is applied: `prisma migrate resolve --rolled-back 20261225120000_guard_flag_hardening` and deploy again.

**Before and after deploying:** the function check gives `application_functions = 148` both times (the migration replaces five functions), `unpinned_count = 0`, `security_definer_count = 0` (checklist D-16). After the migration (before `api` is deployed), D-14 includes the owner-only flag probe. A later migration that needs one of the two flags must run as the migration owner (the `migrate` job does).

**Rollback.** No down migration; a defect is fixed by a new forward migration, or by a restore from the pre-migration backup (§9). An older build is unaffected: the API never sets these four flags.

## 5. Deployment order

1. **[operator]** Create the PostgreSQL service with automated backups and **no public TCP
   proxy**; note the private host. As its administrator, run the role script and set the
   `iok_app` password (SECURITY-OPERATIONS "Database roles", steps 1–2). `iok_owner` stays
   `NOLOGIN` without a password.
2. **[operator]** Generate the MFA key (`openssl rand -base64 32`). Store it in Railway
   variables **and** in the offline key escrow ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md#4-mfa-encryption-key)).
3. **[operator]** Create the `api` service: variables from the template (`DATABASE_URL` as
   `iok_app`; **no** `MIGRATION_DATABASE_URL`), the start command of §3, no pre-deploy command,
   automatic deploys disabled, private networking, **no public domain**, health check
   `/api/v1/health/ready`. Create the `migrate` service as in §4 (no variables yet).
4. **[operator]** Open the owner window, deploy `migrate` and wait for **Completed**, close the
   window (§4, release order), re-apply the role script and run D-14, D-15 and D-16 (must pass);
   only then deploy `api` and confirm the health check passes (private).
5. **[operator]** Create the `web` service: variables from the template, the public domain, and
   health check `/login`. Start with `WEB_TRUSTED_PROXY_HOPS=0` until D-4 passes.
6. **[operator]** Run checklist §8 (D-1 to D-16). Only then set `WEB_TRUSTED_PROXY_HOPS=1`, if
   D-4 passes.
7. **[operator]** First run (§7).

## 6. DNS and TLS

- **DNS.** One hostname for the web service (for example `hrms.<iok domain>`): a CNAME to the
  Railway-provided target. The API has **no** DNS record.
- **TLS.**
  - The edge terminates TLS with a managed certificate. Plain http must redirect to https.
  - The web app sends `Strict-Transport-Security: max-age=31536000`. `includeSubDomains` and
    `preload` are **not** set, because they affect every IOK subdomain and need IOK's decision.
  - Cookies are `__Host-` prefixed and Secure, so they only travel over https.
- **Allowed origins.** `ALLOWED_ORIGINS` and `APP_PUBLIC_URL` equal that one https origin.

## 7. First run (synthetic rehearsal: `apps/api/test/first-run.int-spec.ts`)

The same procedure runs in CI on a fresh database. Use real but non-test names only on the
real deployment.

1. **Database.** Created empty (§5.1).
2. **Migrations.** Applied with `migrate deploy` (§4); the built-in roles and the permission
   catalogue now exist.
3. **Bootstrap the first Owner [operator]**, in a Railway shell on the `api` service:
   `node dist/cli/iok-cli.js bootstrap-owner --email <owner email> --name "<name>" --operator "<operator name>"`.
   - The one-time link is printed only to an interactive terminal. With `--output <new file>`
     it is written to a 0600 file instead. It never goes to logs.
   - Deliver the link to the Owner privately.
4. **Activate.** The Owner opens the link and chooses a password. The account is not signed in
   automatically.
5. **Sign in.** The Owner signs in. Because Owners require MFA, no session exists yet; the
   enrollment step starts.
6. **Google Authenticator.** Scan the QR code (or enter the key), then confirm a code.
7. **Recovery codes.** They are shown once. Store them offline (printed, in a safe), separately
   from the phone.
8. **Second Owner.** The Owner opens **Invitations → Invite user**, chooses **Owner**, and
   delivers the shown link privately. (Decision Q4: at least two Owners.)
9. **Second Owner signs in.** They activate, sign in and enroll their own Google Authenticator.
   Confirm they can open Users and the Audit log.
10. **Last-Owner protection.** Nobody can deactivate themselves or revoke their own Owner role.
    The database refuses to remove the last active Owner by any path.
11. **First Employee.** Invite them with the **Employee** role. They sign in with a password
    only.
12. **Employee restrictions.** The Employee sees only their own account; Users, Invitations,
    Roles and the Audit log are refused (`403`).

## 8. Deployment verification checklist (run on the authorized deployment)

Status in this release: **NOT YET VERIFIED**, because no deployment exists. Record the result,
date and operator for each item.

| ID   | Check                               | How (commands are examples)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Expected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D-1  | Startup validation                  | Deploy once with `TRUST_PROXY_HOPS=2`, then fix it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | API refuses to start, naming `TRUST_PROXY_HOPS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D-2  | Session cookie                      | Sign in at `https://<web>`; inspect `Set-Cookie` in devtools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `__Host-iok_session=…; Path=/; Secure; HttpOnly; SameSite=Lax`, no `Domain`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D-3  | Headers                             | `curl -sI https://<web>/login` and `curl -sI https://<web>/api/v1/health/live`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | HSTS, CSP with nonce, `X-Frame-Options: DENY`, `Cache-Control: no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D-4  | **Edge appends the client IP**      | From a known public IP: `curl -s -X POST https://<web>/api/v1/auth/login -H 'content-type: application/json' -H 'origin: https://<web>' -H 'x-forwarded-for: 203.0.113.7' -d '{"email":"nobody@example.test","password":"x"}'`, then open the newest `auth.login.failed` event in the Audit log                                                                                                                                                                                                                                                                                                                                                                                                                                                     | The recorded address **equals** your public IP exactly (compare the stored `audit_events.ip_address`, not the approximate /24 view, which cannot tell a client from a proxy in the same range), and Railway's HTTP log `srcIp` for the request is the same address. With `WEB_CLIENT_IP_HEADER=x-real-ip`, repeat with each of: `-H 'x-real-ip: 203.0.113.7' -H 'x-forwarded-for: 203.0.113.8'` (different documentation addresses, so a leak names its header); two `-H 'x-real-ip: …'` headers; `-H 'x-real-ip: 203.0.113.7, 203.0.113.9'`; and, if the client has IPv6, an IPv6 run (`curl -6`). Every recorded address must be yours: `203.0.113.x` means a client-chosen address was honoured, and the web server's own private address means the edge did not supply a usable `X-Real-IP` (fail closed); **both are failures**. On failure: unset `WEB_CLIENT_IP_HEADER`, set `WEB_TRUSTED_PROXY_HOPS=0`, redeploy `web`, and report |
| D-5  | Web reachable only through the edge | Try the service's internal or any non-edge address from outside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Not reachable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D-6  | API is private                      | `curl https://<api>.railway.internal…` from the internet; check the API has no public domain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Unreachable; no public domain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D-7  | CSRF and Origin                     | In devtools on the deployed app: `fetch('/api/v1/auth/sessions/revoke-others', {method:'POST'})`; from a terminal: the same with `-H 'origin: https://evil.example'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `403 CSRF_REJECTED` both times                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D-8  | Rate limit identity                 | Send 55 login attempts, each with a **different** synthetic email (so the per-account limit of 10 cannot produce the 429) and varying forged `x-forwarded-for` and `x-real-ip` values, over **several new connections** (for example five `curl` processes of 11 requests each) from a client with one stable public address                                                                                                                                                                                                                                                                                                                                                                                                                        | With defaults (`LOGIN_RATE_LIMIT_PER_IP=50` per 15 minutes) attempts 1–50 return `401` and attempt 51 onwards `429`, whatever the forged values and connections. Rate-limited attempts are refused **before** any audit write, so they produce **no** `auth.login.failed` row: count `401` and `429` responses from the client output and Railway's HTTP log (they must agree), check that the number of `auth.login.failed` rows of the test equals the number of `401`s, and that every one carries the one real address (equal to your IP and to Railway's `srcIp`). Known limitation: an IPv6 client can rotate within its /64 to escape per-IP limits                                                                                                                                                                                                                                                                                 |
| D-9  | Migrations                          | `migrate` deployment log (Completed); `prisma migrate status` as the owner inside the window, or as the administrator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | All applied; up to date                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D-10 | Backup and restore drill            | [`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md#restore-drill-implemented-rehearsed) on a **separate** restore database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Fingerprint matches; append-only holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| D-11 | First run                           | §7 steps 3–12 with real Owners                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | As described                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D-13 | Production mode and document gate   | Check `NODE_ENV=production` in the API variables; `curl -s https://<web>/api/v1/people/<any-uuid>/documents` with an Owner session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `503 SERVICE_UNAVAILABLE` (storage not approved) until P28/P30 are approved and configured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D-14 | Database roles                      | Every release with a migration, the first included: after `migrate` completed and the owner window is closed (the job's narrowing already ran), and **before the new `api` deployment starts**. Re-run `apps/api/prisma/roles/database-roles.sql` as the administrator; `\du iok_app`, `\du iok_owner`, `\dp audit_events`, `\dp _prisma_migrations`, `\l <database>`, `pg_db_role_setting` for `iok_app`, `iok_owner` and the database, `rolcanlogin` and `rolpassword IS NOT NULL` of `iok_owner` (SECURITY-OPERATIONS step 6); `api` has no `MIGRATION_DATABASE_URL`; as `iok_app`: `ALTER TABLE audit_events DISABLE TRIGGER ALL`, `TRUNCATE audit_events`, `CREATE TEMP TABLE`, and a built-in role change with `iok.allow_system_role_change` | The script commits (its closing checks passed) and reports `owned_objects = 0` for `iok_app`. `iok_app`: no superuser, `CREATEDB` or `CREATEROLE`, `No inheritance`, member of no role, no members of either role. `audit_events` ACL `iok_app=ar/iok_owner`; no `iok_app` entry on `_prisma_migrations`; no `T` privilege for `PUBLIC`, `iok_app` or `iok_owner` and no `CONNECT` for `PUBLIC` (N8); no preset setting; `iok_owner` `Cannot login` and without a password. All four statements fail (`must be owner of table audit_events`, `permission denied for table audit_events`, `permission denied to create temporary tables`, `can only be changed by a migration` with the owner-only DETAIL). The API's `DATABASE_URL` user is `iok_app`. Otherwise do not deploy the new `api`; the previous deployment, if any, keeps serving; investigate                                                                                  |
| D-12 | Accessibility on devices            | Screen-reader pass ([`PHASE-1-ACCEPTANCE.md`](PHASE-1-ACCEPTANCE.md#manual-accessibility-checks))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | No blocking issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| D-15 | Attendance exception identifiers    | Run `apps/api/prisma/checks/attendance-exception-id-guard.sql` against the database (§4, exception identifier guard)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `constraint_ok = true`, `non_v4_rows = 0`. Otherwise stop: do not start the API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D-16 | Function search_path pins           | Run `apps/api/prisma/checks/function-search-path.sql` against the database (§4, function search_path check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `application_functions = 148` (116 from the hardening, 16 from `20261209120000_attendance_session_replacement`, 8 from `20261213120000_attendance_approvals`, 5 from `20261215120000_attendance_recalculations` and 3 from `20261216130000_attendance_allocation_decisions`; `20261225120000_guard_flag_hardening` replaces five and adds none), `unpinned_count = 0`, `security_definer_count = 0`, `other_application_objects = {}`, `extension_members = btree_gist 1.7: 188 functions, 264 members; citext 1.6: 47 functions, 89 members; plpgsql 1.0: 3 functions, 4 members`. Otherwise stop: do not start the API                                                                                                                                                                                                                                                                                                                   |

## 9. Rollback

- **Code.** Redeploy the previous Railway deployment of the affected service. `web` and `api`
  can roll back independently while the database schema is unchanged.
  - **Exception:** once `20261207120000_attendance_exception_id_check` is applied, never roll `api` back to a build before PR #56. Such a build generates UUIDv7 exception ids, which the database refuses (§4).
  - `20261208130000_function_search_path_hardening` needs no code rollback rule: every build works with pinned functions. Reverting the pins themselves would need a new reviewed migration and is not recommended (§4).
  - `20261209120000_attendance_session_replacement` has no down migration. After a successful apply, a schema rollback is a **restore of the pre-migration backup** only (losing every change since it). A code rollback to an earlier build is expected to keep its capture, manual-entry, detection and correction-request writes working against the migrated database (§4, application compatibility), without the correction, void and accept routes; confirm on a restored copy before relying on it.
- **Migrations are forward-only.**
  - There are no down-migrations. A schema change is rolled back with a new reviewed migration,
    or by restoring the pre-release backup.
  - Restoring a backup **loses every change made since the backup**, including audit events.
  - Take a manual backup immediately before any release that includes a migration.
- **Never** delete or edit an applied migration or audit rows to "undo" a release.
- **Configuration.** Revert the variable and redeploy. Startup validation stops unsafe values.
- **Migration job (`migrate`).** A `Crashed` job leaves the previous `api` serving: do not deploy
  the new `api`. Each migration is applied in its own transaction, so a failed one leaves nothing
  half-applied; `prisma migrate resolve --rolled-back <name>` (as the owner, in the window) and a
  new run, or a restore, as the migration's own section says. Close the owner window in every
  case (§4 step 6), and roll back by redeploying the previous `api` deployment if it was already
  replaced. The owner credential is never put on `api` to "fix" a release.
