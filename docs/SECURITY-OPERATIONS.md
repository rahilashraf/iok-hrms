# IOK-HRMS — Security Operations (Phase 1)

Status: Phase 1, Batch 10. This guide is for the people who run IOK-HRMS. The design of each
control is in [`API-CONVENTIONS.md`](API-CONVENTIONS.md), [`ACCESS-CONTROL.md`](ACCESS-CONTROL.md),
[`MFA.md`](MFA.md), [`AUDIT-LOG.md`](AUDIT-LOG.md) and [`FRONTEND.md`](FRONTEND.md).

## Secrets

| Secret                             | Created by                | Stored in                                                      | Rotation                                                                                        |
| ---------------------------------- | ------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `DATABASE_URL` (credentials)       | Managed PostgreSQL        | Railway variables (reference, not copy)                        | On staff change or suspicion ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md#5-incident-procedures)) |
| `MFA_ENCRYPTION_KEY`               | `openssl rand -base64 32` | Railway variables + offline escrow (two copies)                | Planned, with `MFA_ENCRYPTION_PREVIOUS_KEYS` ([`MFA.md`](MFA.md))                               |
| One-time links (activation, reset) | The API, per request      | Shown once to the administrator; stored only as SHA-256 hashes | Single use; expire (72 h invitations, 60 min resets by default)                                 |
| Session tokens                     | The API                   | HttpOnly `__Host-` cookie; SHA-256 hash in the database        | Idle 30 min, absolute 12 h; revocable                                                           |

How secrets are handled:

- **Never in Git.** gitleaks scans the full history in CI on every push. The `.env` files are
  ignored. The `deploy/*.env.example` files hold placeholders only.
- **Never in logs.** Pino redaction and the audit writer's redaction remove passwords, tokens,
  links, codes and secrets. Tests assert this
  (`correlation-logging.int-spec`, `audit.int-spec`, `identity-*.int-spec`).
- **Startup validation.** The API refuses the published synthetic MFA test keys in production.

## Client-IP trust

The topology and settings are in [`DEPLOYMENT.md`](DEPLOYMENT.md#client-ip-trust-boundary-must-be-configured-exactly).

**Guarantees, tested:**

- **The web forwarder never relays the browser's `X-Forwarded-For`.** It forwards at most one
  address, taken from the trusted edge hop and validated as an IP literal. If the chain is
  missing, short or malformed, it forwards nothing (fail closed).
  - Tests: `forward.spec.ts`, and `phase1.e2e.ts` (a forged header is not recorded).
- **The API uses `clientIp()`** for rate limits, audit IPs and session IPs. That is `req.ip`
  when it is a valid IP literal, otherwise the socket peer; a malformed forwarded value can
  never become a rate-limit key.
  - Test: `client-ip.int-spec.ts`, which covers forged rotating addresses at 0 hops,
    single-address forwarding, last-entry trust, malformed values sharing one bucket, and
    per-address limits.
- **Production refuses `TRUST_PROXY_HOPS` other than 1**, and refuses a disabled rate limiter.

**Not yet verified:** that Railway's edge appends the real client address (deployment
checklist D-4). Until then, run with `WEB_TRUSTED_PROXY_HOPS=0`.

## Rate limiting

| Limit                        | Default                                                                                        | Key                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Global API requests          | 300 per minute                                                                                 | client IP                                             |
| Sign-in attempts             | 50 per IP and 10 per account per 15 min                                                        | client IP; normalized email (also for unknown emails) |
| Progressive lockout          | 5 failures → 60 s, doubling to 30 min max; never permanent                                     | account                                               |
| MFA codes                    | 5 attempts per challenge; failures feed the lockout                                            | challenge, account                                    |
| One-time-link endpoints      | 30 per IP per sign-in window                                                                   | client IP                                             |
| Expensive previews (P38C-L2) | 10 per user per route per minute, 1 in progress per user per route (Owner-approved 2026-12-25) | authenticated user id and route                       |

**Expensive previews (P38C-L2).** Four previews are limited per authenticated user and per
route: `PREVIEW_RATE_LIMIT_MAX` requests per `PREVIEW_RATE_LIMIT_WINDOW_MS`, and at most
`PREVIEW_CONCURRENCY_MAX` in progress.

- `GET /schedules/assignments/:id/move-future-duties/preview`: the move itself under the
  organization-wide exclusive access lock, rolled back;
- `POST /attendance/recalculations/preview`: a dry-run derivation under the recalculation lock;
- `GET /assignments/:id/schedule-impact`: plain reads with **no** lock. It is limited because the
  P38C-L2 register names it and because it is requested once per assignment, and again on every
  409, while an engagement or assignment ends;
- `GET /schedules/publications/preview`: plain reads with **no** lock. It is limited by Owner
  decision of 2026-12-25 because of its cost: one request assesses every pending change of a
  Program over up to 93 days, with its blocking problems, warnings, eligibility findings and
  undeliverable recipients.

The check runs after authentication, the route's permission guard and request validation, and
before the service. The service then performs the resource-scope and MFA checks, so an
out-of-scope 404 or 403 counts against the window, and an over-limit caller receives 429 before
any scope check (the 429 never depends on the resource id). A refused request takes no lock and
writes nothing. A request refused by the concurrency cap does not consume the window. A refusal
is the usual `429 RATE_LIMITED` problem with `Retry-After`: the window's remaining seconds, or 1
when a preview of the same user and route is still running. The running preview holds its slot
until its work settles, even after the client disconnects, so `Retry-After: 1` can repeat for up
to the preview's transaction timeout (about 60 s for the move preview). The corresponding commits
(`POST …/move-future-duties`, `POST /attendance/recalculations`, `POST /schedules/publications`)
and every other route keep only the global limit.

**Values: Owner-approved on 2026-12-25:** 10 requests per 60 seconds and 1 in progress, per user
and per route (the defaults). The same values apply to the publication preview (Owner decision
2026-12-25).

In the Publication Centre a publisher's preview is requested when they choose "Preview
changes", choose "Review and publish" in the awaiting queue, after each publication, and when
they review a stale preview again. Working through more than about five awaiting items a minute
(a review and the reload after publishing each) reaches the window. The page then says "Too many previews in a short time. Try again in N
seconds." (N from `Retry-After`, left out when it is missing), announced politely; its "Try again"
button turns on when the wait is over and nothing is retried automatically. Changing the program or dates while a preview is still loading
can answer `Retry-After: 1` once, because the abandoned request still runs on the server.

- **In memory, per instance.** These counters live in the memory of each API process. **With
  more than one API instance, each has its own counters.** The effective limits then multiply
  by the instance count, and a restart resets them.
  - Phase 1 runs **one** API instance (the approved assumption).
  - Scaling out needs a decision on a shared store (for example PostgreSQL or Redis). It is
    not added now.
  - The progressive **account lockout** is stored in the database (`users.failed_login_count`,
    `locked_until`), so it holds across instances and restarts.
- **Pessimistic accounting.** A correct password for an MFA account whose second step is never
  completed still counts toward the account lockout. This stops repeated "password correct"
  probes. A person who starts sign-in many times without finishing waits out a short lockout.

## Monitoring and review [operator]

- **Weekly.** An Owner reviews the audit log for:
  - `access.escalation_blocked` and `access.last_owner_blocked`;
  - repeated `auth.login.locked`;
  - `identity.mfa.reset` and `identity.password_reset.issued`;
  - new grants of Owner or Admin.

  Use the filters **Roles and access** and **Outcome: Denied**.

- **Weekly (Phase 3, F8 item 3).** Run the scheduling invariant check inside the deployed service:

  ```bash
  pnpm --filter @iok/api cli schedule-invariants-check
  ```

  It runs `schedule_invariant_violations` (I1–I9, publication and coverage invariants, PUBI and
  CPUBI) in a **read-only** transaction and prints invariant codes, counts and entity ids only.
  Exit `0`: every invariant holds. Exit `1`: a violation exists; treat it as an incident (a
  database change that bypassed the application or a defect), stop publishing in the affected
  program until it is understood, and keep the report. Exit `6`: the check could not run
  (database unreachable, timeout); nothing was checked, so fix the cause and run it again. It
  writes nothing, so it can run with a
  read-only role. The backup rehearsal runs the same view after every restore.

- **Quarterly.** Run an access review: list Owners, Admins and custom-role holders; confirm each
  is still needed; revoke the rest. Also hold a restore drill ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)).
- **Errors.** Every problem response carries a **Reference** (correlation ID). It finds the
  request in the API logs and in the audit log ("Request reference").
- **Dependencies.** CI runs `pnpm audit --prod --audit-level high` (report only) and
  gitleaks. Review new advisories before each release.

## Incident response (outline) [operator]

1. **Contain.**
   - Revoke the affected sessions (user detail → Sessions → Sign out all).
   - Deactivate a compromised account.
   - Rotate leaked credentials.
2. **Investigate.**
   - Filter the audit log by actor, subject and request reference.
   - Note that audit entries cannot be altered or deleted.
3. **Recover.** Follow [`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md) as needed.
4. **Record and notify.** Keep an incident record. Notify affected people as IOK's privacy
   obligations require (an IOK decision).

## Phase 1 security review results

Batch 9 and Batch 10 findings, by severity, with the tests that cover each fix:
[`PHASE-1-ACCEPTANCE.md`](PHASE-1-ACCEPTANCE.md#10-security-findings-by-severity).

## Database roles (approved for production, decision B13-5; not yet applied) [operator]

Today one `DATABASE_URL` both applies migrations and serves the application, so the application
connects as the **owner** of every table. An owner can, in principle, disable triggers or set
the `iok.allow_*` session flags that the protective triggers recognise. IOK approved
(**B13-5**, 2026-11-08) using **two roles** in production. Batch 2.13 changes no credential and
deploys nothing:

| Role                                | Used by                                                             | Privileges                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iok_owner` (migration)             | The run-to-completion `migrate` job, release windows only (R-TF3-3) | Owns the schema and every table, sequence, function and trigger. `NOLOGIN` without a password outside a release window; never used by, or given to, the running service                                                                                           |
| `iok_app` (runtime, `DATABASE_URL`) | The API service                                                     | `CONNECT`; `USAGE` on the schema; `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences (the triggers still refuse protected changes); `EXECUTE` on functions. **No** ownership, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `CREATE` or superuser |

Two narrower grants than the table above, applied by the role script: `audit_events` gets
`SELECT, INSERT` only (its `UPDATE, DELETE, TRUNCATE` were revoked by its migration and are
never granted back), and `_prisma_migrations` gets nothing. The runtime role is `NOINHERIT` and a
member of no role; neither role is superuser or has `CREATEDB`, `CREATEROLE`, `REPLICATION` or
`BYPASSRLS`. The owner role also gets `CREATE` on the database (trusted extensions such as
`citext` and `btree_gist` are created by the first migrations). `CONNECT` on the application
database is granted only to these two roles (and superusers bypass it): it is revoked from
`PUBLIC` (N8).

**Implementation (TF3):** the idempotent script
[`apps/api/prisma/roles/database-roles.sql`](../apps/api/prisma/roles/database-roles.sql) does all
of the grants, the ownership transfer and the default privileges in one transaction, and rolls
everything back if its closing checks find any deviation (an object not owned by `iok_owner`, a
runtime privilege other than the intended set, a grant option, a membership in either direction,
`TEMPORARY` for anyone but the administrator, `CONNECT` for `PUBLIC`, a preset
`session_replication_role`, `iok.*` or non-READ COMMITTED isolation setting, or, outside a release
window, an owner role that can sign in or has a password). It also refuses to **widen** a table that a later
migration narrowed (the runtime role holding only part of its usual privileges on a table the
script does not list as narrowed). It never sets or prints a password: roles it creates have none
until the operator sets one with `\password`, and it creates the owner role `NOLOGIN`. The
administrator opens and closes the owner's release window with
[`apps/api/prisma/roles/owner-login.sql`](../apps/api/prisma/roles/owner-login.sql) (below). The owner-run
[`apps/api/prisma/roles/runtime-narrowing.sql`](../apps/api/prisma/roles/runtime-narrowing.sql)
(`pnpm --filter @iok/api db:runtime-narrowing`, the second step of the `migrate` job) narrows
`_prisma_migrations` and `audit_events` right after every `prisma migrate deploy`, without a
superuser, psql or role names, so the default privileges a migration gives these two tables
never reach the running API (review S1). A table that a future migration creates and that needs
narrower grants is covered only once it is added to the lists (the migration's review must do so). The two files carry the same narrowed list. The local rehearsal
[`scripts/database-roles-rehearsal.sh`](../scripts/database-roles-rehearsal.sh) applies the role
script to a disposable database, runs `prisma migrate deploy` and the runtime narrowing as the
owner role (and checks the narrowing before any administrator step), re-applies the script and
checks idempotence, runs D-15 and D-16 as the runtime role, and proves that 37 kinds of
statement are refused for it (DDL in `public`, `CREATE OPERATOR` (residual M-1),
`CREATE TRIGGER`, `TRUNCATE`, `DISABLE TRIGGER`, `DROP TABLE/TRIGGER/FUNCTION`, replacing or
re-configuring a guard function, `UPDATE`/`DELETE` on `audit_events`, self-`GRANT`,
`_prisma_migrations`, `session_replication_role`, `ALTER DATABASE`, guard-refused deletes, the
migration-only flags (R-TF3-1), the assignment-history writer flag, `CREATE TEMP TABLE` (R-TF3-2) and `ALTER ROLE` presets of `iok.*`
flags), while the application's statement kinds, the flags the API sets and the attendance job
leader's session advisory lock work, and the owner role can still use the migration-only flags.
It checks N8 (a role without a grant cannot connect), commits and then recovers the two S4
residuals (below), backs up as the owner, restores as the administrator and re-applies the script
(ownership transfer path), and finally rehearses an owner login window end to end (R-TF3-3,
below).

Notes:

- Default privileges (`ALTER DEFAULT PRIVILEGES FOR ROLE iok_owner IN SCHEMA public …`) give
  tables, sequences and functions created by later migrations the runtime privileges. The
  job's runtime narrowing keeps `_prisma_migrations` and `audit_events` narrowed before the
  API starts. **Re-run the role script after every migration** (it is idempotent; after `migrate`
  completes and the window is closed, before the new `api` is deployed) and record D-14. A later migration that creates another table
  needing narrower grants must add it to the narrowed lists of both files; until then the role
  script stops rather than widening it.
- A non-owner cannot disable or drop the triggers. The append-only, undeletable,
  protected-identity and link guards then also hold against a compromised runtime credential.

**Owner decisions of 2026-12-25 on the TF3 residuals (merged in PR #83, `f1b3754`; TF3 and
B13-5 stay open until the Owner accepts them):**

- **R-TF3-1, option B: migration-only flags honoured only for the migration owner.** Inventory
  of the `iok.*` settings the guards read (current function definitions, every migration):

  | Setting                                  | Read by                                                                                             | Set by                                                                                                 | Status after 20261225120000                                  |
  | ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
  | `iok.allow_system_role_change`           | `access_system_role_guard` (roles, role_permissions)                                                | Migrations only                                                                                        | **Closed**: only the owner of the table (and a superuser)    |
  | `iok.allow_organization_settings_change` | `organization_identity_guard` (organizations, legal_employers)                                      | Migrations only                                                                                        | **Closed**: only the owner of the table (and a superuser)    |
  | `iok.assignment_context_writer`          | `assignment_context_history_insert_guard`, `_update_guard`                                          | The database's own triggers (`assignment_context_created`, `assignment_context_transition`)            | **Closed**: only inside that trigger chain, or for the owner |
  | `iok.attendance_approval_invalidation`   | `attendance_approval_guard` (value must equal `pg_current_xact_id()`)                               | The database's own triggers (`attendance_approval_derivation_invalidation`, `_exception_invalidation`) | **Closed**: only inside that trigger chain, or for the owner |
  | `iok.allow_legal_identity_change`        | `organization_identity_guard` (legal names)                                                         | The API (Owner legal-identity workflow)                                                                | Runtime flag, unchanged: the API is the boundary             |
  | `iok.allow_age_reclassification`         | `person_guard`                                                                                      | The API (people service)                                                                               | Runtime flag, unchanged                                      |
  | `iok.assignment_transition_at`           | `assignment_context_transition`, `assignment_transition_cut`                                        | The API (work service)                                                                                 | Runtime value, unchanged                                     |
  | `iok.attendance_derivation`              | `attendance_allocation_guard`, `attendance_day_assignment_guard`, `attendance_exception_guard`      | The API (derivation)                                                                                   | Runtime flag, unchanged                                      |
  | `iok.attendance_reconstruction`          | `attendance_exception_guard`, `attendance_reconstructing` (value must equal `pg_current_xact_id()`) | The API (correction evidence)                                                                          | Runtime value, unchanged                                     |

  (`iok.supervision.*` and `iok.program_oversight` are advisory-lock keys, not settings.)
  Migration `20261225120000_guard_flag_hardening` redefines the two migration-only guards so that the flag
  counts only when `pg_has_role(session_user, <owner of the guarded table>, 'MEMBER')` **and**
  `pg_has_role(current_user, <same>, 'MEMBER')`. The table owner is exactly the role that can
  already disable the trigger or replace the guard, so the check gives nobody new power; it needs
  no role name, so the default single-role layout (development, tests, CI) behaves as before;
  `session_user` cannot be changed without a superuser and `current_user` only by `SET ROLE`
  (membership) or a `SECURITY DEFINER` function (none exist, D-16), and both are required, so a
  superuser session that did `SET ROLE iok_app` is refused too. This relies on `iok_app` owning
  nothing and being a member of no role, and on no role being a member of `iok_owner`: the role
  script checks all three. A refused flag adds the DETAIL "… is honoured only for the migration
  owner". Persistent presets do not help either: `ALTER ROLE iok_app SET iok.*` is refused for a
  non-superuser on PostgreSQL 16+ (rehearsal probe), and a preset would meet the same check.
  Tests: `apps/api/test/guard-flag-hardening.int-spec.ts` (runtime role refused with each
  flag and nothing changes; the owner can; `SET ROLE` to the runtime role refused; API runtime
  flags still work; the single-role layout unchanged) and the existing guard specs.

- **Trigger-set flags closed (Owner: no residual guard bypass accepted).** Triggers run as the
  invoker, so a value a trigger sets can also be set by the session: before this change the
  runtime role could `SET iok.assignment_context_writer = on` and write or close
  `assignment_context_history` rows directly, or set `iok.attendance_approval_invalidation` to
  `pg_current_xact_id()` and return an approval to PENDING (both shown locally). The same
  migration makes the three guards that read these flags (`assignment_context_history_insert_guard`,
  `assignment_context_history_update_guard`, `attendance_approval_guard`) also require
  `pg_trigger_depth() > 1` (the guard runs inside another trigger: a client statement runs it at
  depth 1) **or** the migration owner (as above; migrations and test fixtures in the single-role
  layout write history directly). No `SECURITY DEFINER` function is needed (D-16 stays at 0).
  This is sound because only the four writer triggers write those two tables, no trigger function
  runs dynamic SQL, no foreign key cascades into them, there are no rules, and the runtime role
  cannot create triggers, rules or functions; the regression spec asserts that inventory, so a
  later migration that adds a writer, a cascade or dynamic SQL fails it. Approval invalidation
  remains reachable through its legitimate cause, a derivation change, which the runtime role
  makes with the API's runtime flag `iok.attendance_derivation` (the API is the boundary for its
  own runtime flags, as before).
- **R-TF3-2: `TEMPORARY` revoked.** The role script revokes `TEMPORARY` on the database from
  `PUBLIC` and from both roles and checks it. Neither role needs temporary tables: the API, the
  migrations, `prisma migrate deploy`/`status`, `prisma db execute`, D-15/D-16, `pg_dump` and
  `pg_restore` all work without (rehearsal, exit 0). The administrator (superuser) is unaffected.
- **N8 (Owner decision of 2026-12-25): `CONNECT` revoked from `PUBLIC` on the application
  database.** The role script revokes it and checks that `PUBLIC` has no `CONNECT` and both roles
  have their own grant; explicit grants to any other role are left alone. Verified locally (rehearsal
  and `guard-flag-hardening.int-spec.ts`): a role without a grant is refused (`permission denied
for database`); the runtime role (API client, D-15/D-16, every runtime probe), the owner role
  (`prisma migrate deploy`/`status`, `prisma db execute`, the runtime narrowing, `pg_dump`), and the
  administrator (role script, `pg_restore`, ownership transfer) are unaffected. Superusers bypass
  the check, so Railway's `postgres` user and anything Railway runs as it are unaffected. Not
  covered: `CONNECT` on the `postgres` maintenance database (left at PostgreSQL's default; not part
  of the decision), and a provider-created role such as Railway's optional read-only user
  `railway_readonly` (not used; if it is ever enabled it needs `GRANT CONNECT ON DATABASE railway
TO railway_readonly` by the administrator, ASSUMPTION about how that user is created).
- **Persistent self-settings (review S4), PostgreSQL 17, verified by the rehearsal.** The runtime
  role cannot preset any `iok.*` flag for itself (`ALTER ROLE iok_app SET iok.… ` →
  `permission denied to set parameter`; placeholders need superuser or `GRANT SET ON PARAMETER`),
  cannot `ALTER DATABASE … SET` (not the owner) and cannot set `session_replication_role`
  (superuser only). Every guard flag is in any case judged by the checks above, whatever sets it,
  so no preset can bypass a guard: **closed for guard bypass**. Still possible, as for every
  PostgreSQL role: `ALTER ROLE iok_app SET` of ordinary session settings and changing its own
  password. Both need the runtime credential and harm availability, not integrity. **Owner
  decision of 2026-12-25:**
  - **Isolation pinned in the connection configuration.** Every connection the API opens (the
    Prisma pool and the job leader's connection) sends the startup option
    `-c default_transaction_isolation=read\ committed`
    ([`apps/api/src/prisma/session-options.ts`](../apps/api/src/prisma/session-options.ts)). A
    client option outranks a role or database preset, so `ALTER ROLE iok_app SET
default_transaction_isolation = serializable` no longer changes the API's transactions. It is
    set in code, not in `DATABASE_URL`, so it cannot be forgotten in Railway; because an `options`
    parameter in the URL would replace it, the configuration refuses `DATABASE_URL` with an
    `options` parameter. Verified: `guard-flag-hardening.int-spec.ts` (a preset made with the
    runtime credential; a plain client sees `serializable`, the API's `PrismaService` transaction
    sees `read committed`) and the rehearsal (the same option through `PGOPTIONS`).
  - **Residual accepted by the Owner, with detection and recovery verified locally:** the runtime
    role can still preset other ordinary settings (for example `statement_timeout`) and change its
    own password.
    - _Preset:_ detected by the role script (it stops on an isolation preset: `a preset setting
(default_transaction_isolation) applies to iok_app`) and by the D-14 query on
      `pg_db_role_setting` (any preset of either role or the database must return no row).
      Recovery: the administrator runs `ALTER ROLE iok_app RESET ALL;`, re-runs the role script
      and D-14, then redeploys `api` so new connections start clean. Rehearsed (committed, detected,
      recovered).
    - _Own password change:_ open connections continue, but every new connection with the
      configured password fails (`password authentication failed`), so the API's readiness check
      `/api/v1/health/ready` fails (verified with the API's `PrismaDatabaseProbe` in
      `guard-flag-hardening.int-spec.ts`). On Railway the configured health check keeps running
      after deploy and an unresponsive replica is restarted by the restart policy; a deployment
      that keeps failing becomes `Crashed`, which notifies project members (Railway docs,
      "Healthchecks: continuous healthchecks" and "Deployment actions: restart a crashed
      deployment"). Recovery (incident response, "Rotate leaked credentials"): the administrator
      sets a new password (`\password iok_app`), the operator updates `DATABASE_URL` of `api` and
      redeploys; then D-14. Rehearsed and integration-tested (readiness false after the change, true
      after the reset). A changed password means the runtime credential was used by someone else:
      treat it as an incident (contain, then investigate the audit log), not only as an outage.
- **R-TF3-3 (Owner decision of 2026-12-25): a separate run-to-completion migration job, no
  owner credential on `api`, and the owner role `NOLOGIN` outside release windows.** Design,
  Railway facts, exposure, lifecycle, cost and what was proved: "Migration credential isolation"
  below. Implemented in the repository and rehearsed locally; nothing is provisioned on Railway,
  so TF3 and B13-5 stay open until it is merged and verified on the deployment.
- The API's own transactions need no ownership. A local run of the API integration suite with
  the runtime role as `DATABASE_URL` was made during the TF3 work (scratch databases created by an
  administrator and migrated by the owner role); it is not reproduced by this change and its log
  is not committed, so treat it as indicative. To repeat it on a disposable server: apply the
  role script to the base `*_test` database, migrate it as the owner role and re-apply the
  script, then run
  `DATABASE_URL=<runtime role, *_test> TEST_DB_ADMIN_URL=<superuser, *_test> TEST_DB_OWNER_URL=<owner role, *_test> pnpm --filter @iok/api exec vitest run --config vitest.integration.config.ts`
  (passwords through the environment only; not `test:integration`, which migrates with
  `DATABASE_URL`). Expected failures are tests that need the owner by
  design: migration tests, direct-SQL probes that expect a guard's message where the runtime role
  is now refused earlier by privilege, fault-injection functions and trigger switches in
  fixtures, and reads of `_prisma_migrations`.
- The runtime role cannot `ANALYZE` tables it does not own (PostgreSQL skips them with a
  warning). Production statistics come from autovacuum; a performance test or an operator that
  wants fresh statistics runs `ANALYZE` as the owner role.
- **Backups:** `pg_dump` as `iok_app` is refused (it cannot read `_prisma_migrations`). Run the
  pre-release manual backup as the owner role inside the release window (rehearsed), or any other
  manual backup as the administrator, and re-apply the role script after any restore
  ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)). Outside a window the owner role cannot sign in.

**Rollout procedure (Railway; an authorized deployment only).** The production database is new
(MVP plan E1), so the roles exist before the first migration. Who does what:

- **Administrator:** an IOK operator using Railway's PostgreSQL superuser (`postgres`, database
  `railway`). Its credential stays in the PostgreSQL service's own variables, never in `api`,
  `migrate` or `web`. Reach it with `railway connect Postgres` from a trusted workstation: with no
  public TCP proxy the CLI tunnels over SSH and opens `psql` (Railway docs, CLI "connect":
  "If the database has no public TCP Proxy, `railway connect` automatically tunnels over SSH
  instead — no public URL required"). Only the administrator can open the owner's window: the
  owner and runtime roles cannot alter `LOGIN`, `VALID UNTIL` or another role's password
  (rehearsed).
- **Release operator:** an IOK operator with access to the Railway project, who deploys `migrate`,
  `api` and `web`. Today the same person may hold both duties (no new policy is introduced).
  Requiring a second person to open and close the window is an option for the Owner, not adopted.

1. **Administrator session.** `railway connect Postgres`; confirm
   `SELECT rolsuper FROM pg_roles WHERE rolname = current_user;` returns `t` (the scripts refuse
   otherwise).
2. **Create the roles.** `\i apps/api/prisma/roles/database-roles.sql` in that session (or
   `psql "<admin url>" -X -v ON_ERROR_STOP=1 -f apps/api/prisma/roles/database-roles.sql`). It
   creates `iok_app` (LOGIN, no password) and `iok_owner` (`NOLOGIN`, no password), revokes
   `TEMPORARY` and `CONNECT` from `PUBLIC`, and checks everything. Then `\password iok_app`
   (random, at least 32 characters, from IOK's password manager; never on a command line, in a
   file in Git or in a chat). Store it only in `api`'s `DATABASE_URL` and the password manager.
   **Never** set a long-lived password for `iok_owner`.
3. **Services.**
   - `api`: `DATABASE_URL` = `postgresql://iok_app:<password>@<private host>:5432/railway` (never
     `postgres`, never `iok_owner`; no `options` parameter: the API pins its isolation itself and
     refuses one). **No** `MIGRATION_DATABASE_URL` and **no** pre-deploy command. Start command
     (DEPLOYMENT §3) refuses to start if `MIGRATION_DATABASE_URL` is present. Automatic GitHub
     deploys **disabled** (releases are ordered by hand, below).
   - `migrate` (run-to-completion job, DEPLOYMENT §4): same repository and branch, build command
     `pnpm install --frozen-lockfile`, the start command of DEPLOYMENT §4, restart policy
     **Never**, no cron schedule, no health check, no public domain or TCP proxy, one replica,
     automatic deploys **disabled**. Its only database variable is `MIGRATION_DATABASE_URL`, and
     only during a release window (step 4); it has no `DATABASE_URL` (the job refuses one).
4. **Every release with a migration (including the first deployment): the owner window.**
   1. _Administrator_ opens the window: in `psql`, `\password iok_owner` (a **new** random
      password), then `\set window open` and `\i apps/api/prisma/roles/owner-login.sql` (default
      120 minutes; `\set valid_minutes 60` before it for less). It refuses while the owner
      role can still log in (close an open or expired window first) and without a fresh
      password (the previous close removed it), and sets `LOGIN VALID UNTIL now() + window`.
   2. _Release operator_ sets `migrate`'s `MIGRATION_DATABASE_URL` =
      `postgresql://iok_owner:<new password>@<private host>:5432/railway`, **sealed**, and commits
      the staged change without redeploying (hold Alt while clicking Deploy; Railway docs, "Staged
      changes").
   3. _Release operator_ takes the pre-release backup as the owner (BACKUP-RECOVERY "Manual
      logical backup"). Not needed for the first deployment.
   4. _Release operator_ deploys `migrate` (Command Palette, "Deploy Latest Commit") and waits for
      the deployment to end as **Completed** (exit 0). `Crashed`/`Failed`: stop; do not deploy
      `api`; go to step 4.6 and investigate (the job prints no secret).
   5. _Release operator_ does **not** deploy `api` yet: it is deployed in step 6a, after the role
      script (step 5) and D-14 (step 6, Verify) have passed (Owner decision 2026-12-25).
   6. _Administrator_ closes the window:
      `psql "<admin url>" -X -v ON_ERROR_STOP=1 -v window=close -f apps/api/prisma/roles/owner-login.sql`
      (or `\set window close` and `\i …`): `NOLOGIN`, `PASSWORD NULL`, every owner session
      ended. _Release operator_ removes the `migrate` deployment (Deployments, "Remove") and
      deletes its `MIGRATION_DATABASE_URL` (Alt + Deploy, no redeploy). The password is dead in
      any case; the password manager keeps no copy.
5. **Re-apply the role script** (step 2's command; the default `owner_window=closed` also checks
   that the window is closed). The job's runtime narrowing has already narrowed `audit_events` and
   `_prisma_migrations`; the script converges everything else and re-checks. Its summary must show
   `owned_objects = 0` for `iok_app`, and `can_login = f`, `has_password = f` for `iok_owner`.
6. **Verify (record in D-14, D-9, D-15, D-16).**
   - `prisma migrate status` reported up to date in the window (or run it later as the
     administrator: `DATABASE_URL=<admin url> pnpm --filter @iok/api db:migrate:status` from a
     trusted workstation through the tunnel);
   - D-15 and D-16 give the expected values (they can be run as `iok_app`);
   - as `iok_app`: `ALTER TABLE audit_events DISABLE TRIGGER ALL` and `TRUNCATE audit_events`
     fail with `must be owner` / `permission denied`;
   - `\dp audit_events` shows `iok_app=ar/iok_owner`; `\dp _prisma_migrations` shows no
     `iok_app` entry; `\du iok_app` shows no attributes other than `No inheritance`;
     `\du iok_owner` shows `Cannot login`;
   - `\l railway` shows no `T` (TEMPORARY) for `PUBLIC`, `iok_app` or `iok_owner`, and no
     `=c/` entry (CONNECT for `PUBLIC`, N8); `iok_app=c/` and `iok_owner=Cc/` are present;
   - `SELECT setdatabase, setconfig FROM pg_db_role_setting WHERE setrole IN ('iok_app'::regrole, 'iok_owner'::regrole, 0);`
     returns no row (no preset of any setting for either role or the database);
   - `SELECT rolcanlogin, rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'iok_owner';`
     returns `f | f` (the window is closed);
   - as `iok_app`: `BEGIN; SELECT set_config('iok.allow_system_role_change', 'on', true); UPDATE roles SET key = key WHERE kind = 'SYSTEM'; ROLLBACK;`
     fails with `can only be changed by a migration` and the DETAIL "… honoured only for the
     migration owner".

**6a. Deploy `api`** (same commit), wait for its health check, then `web`, only after steps 5 and 6
passed.

7. **After every later migration:** step 4 (window, `migrate`, close), steps 5 and 6, then 6a.
   If step 5 or 6 fails, do not deploy the new `api` (the previous deployment keeps serving) and
   investigate; roll back (step 8) only if needed.
8. **Rollback.** Re-pointing the API at `postgres` or `iok_owner` is **not** allowed. If the
   runtime role misbehaves, keep the previous release running (the grants are additive), and fix
   the grants by re-running the script. A failed `migrate` run leaves the previous `api` serving
   (migrations are transactional per migration, DEPLOYMENT §4); close the window either way. The
   roles can be dropped only after `REASSIGN OWNED` by an administrator. **Emergency close:** if
   the owner credential may have leaked at any time, the administrator runs the close step at
   once; it ends the owner's sessions too.

### Migration credential isolation (R-TF3-3) [operator]

**Owner decision (2026-12-25):** a separate, run-to-completion migration job or an equivalent
isolated release job; the migration credential absent from the running API; no permanently
running fourth service; the owner login disabled outside release windows if operationally safe,
with proof that the next migration can reactivate it through an independently authorized
administrator. No provisioning or spending is authorized by it.

**Chosen design (V1):** the `migrate` service above (run-to-completion, restart policy Never, no
cron, deployed by hand, Completed then Removed) plus the `NOLOGIN` window opened and closed by the
Railway `postgres` superuser. A separate administrator role was considered and rejected: on
PostgreSQL 16+ a non-superuser can change `LOGIN` of `iok_owner` only with `ADMIN OPTION` on it,
which is a membership that the role script refuses (it would also pass the migration-owner guard
check), and the role script itself must run as a superuser anyway.

**Railway facts** (documentation snapshot and docs.railway.com, read 2026-12-25; anything not
documented is marked ASSUMPTION):

| Question                               | Answer                                                                                                                                                                                                                                                                                                                                                                          | Source                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| One-off / run-to-completion job        | A service whose process exits: "Completed: … when the running app exits with a zero exit code"; restart policy `Never`: "Railway will never automatically restart your service"; a non-zero exit is `Crashed`. Cron services exist but run on a schedule (at least 5 minutes apart), which a release does not need. `railway run` runs **locally** and never gets sealed values | Deployments reference "Deployment states"; Restart policy; Cron jobs; CLI `run`; Variables "Sealed variables"                           |
| Cost of an exited or removed job       | Compute is billed per minute of use ($0.000463/vCPU-minute, $0.000231/GB-minute); builds are free; "Remove: if a deployment is completed, you can remove it … This will remove the deployment and stop any further project usage". ASSUMPTION: a Completed deployment whose process has exited uses no billable CPU or memory even before it is removed (we remove it anyway)   | Pricing "Plans: resource usage pricing" ("Service builds are free"); Deployment actions "Remove"                                        |
| Variables at build time                | Service variables are provided to "the build process for each service deployment" and to the running deployment; sealed values are "still provided to builds and deployments". **Railpack builds expose variables to the build automatically; Dockerfile builds do not** (only names declared with `ARG`)                                                                       | Variables; Variables "Sealed variables"; guide "Handle Build-Time vs Runtime Secrets in Docker Builds" (railway.com/guides, 2026-11-24) |
| `api` without any owner credential     | Variables belong to one service; another service sees a value only through an explicit reference variable. `api` gets no `MIGRATION_DATABASE_URL`, no reference to it and no pre-deploy command, so its build, containers, shells and `iok-cli` never hold it; its start command refuses to start if one appears (tested with `dash`)                                           | Variables "Service variables", "Reference variables"                                                                                    |
| Ordering `migrate` before `api`        | Ordering by reference variables applies only to batch deploys; "GitHub push deploys — … each service deploys independently". So both services have automatic deploys disabled and the operator deploys `migrate`, waits for Completed, then, after the close and D-14, `api` ("Deploy Latest Commit")                                                                           | Deployment actions "Deployment dependencies - startup ordering"; GitHub autodeploys "Disable automatic deployments"                     |
| Setting a variable without redeploying | Variable changes are staged; "Holding the Alt key while clicking the Deploy button allows you to commit the changes without triggering a redeploy". Sealed values can be edited (3-dot menu), not read back                                                                                                                                                                     | Staged changes; Variables "Updating a sealed variable"                                                                                  |
| Administrator access                   | `railway connect <db>` opens `psql`; without a public TCP proxy it tunnels over SSH. ASSUMPTION: the CLI uses the PostgreSQL service's own superuser variables (it "fetches connection variables"), so the superuser credential never needs to be copied into another service                                                                                                   | CLI `connect`                                                                                                                           |
| Plan limits                            | Hobby: up to 50 services per project; restart policy `Never` available on every plan                                                                                                                                                                                                                                                                                            | Free plan page ("up to 50 services per project" on Hobby); Restart policy "Plan limitations"                                            |

**Exposure of the owner credential (V1):**

| Where                                                         | Has it?                                                                                                                                                              | When                                                 |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `api` build, pre-deploy, runtime container, shells, `iok-cli` | No (never set; start refuses if present)                                                                                                                             | Never                                                |
| `web`                                                         | No                                                                                                                                                                   | Never                                                |
| `migrate` build (Railpack: `pnpm install` lifecycle scripts)  | Yes (Railpack passes variables to the build)                                                                                                                         | Only during a window; the password dies at the close |
| `migrate` job container (`pnpm`, Prisma)                      | Yes, in the environment of the job's processes                                                                                                                       | Minutes, during a window; the container then exits   |
| `migrate` outside a window                                    | No (variable deleted, deployment removed); a stale value would be useless                                                                                            | —                                                    |
| Database                                                      | Only a SCRAM verifier, removed at close (`PASSWORD NULL`)                                                                                                            | During a window                                      |
| Railway's systems                                             | Decrypt sealed values to run the job ("Railway still decrypts it to run your service")                                                                               | During a window                                      |
| Humans                                                        | The administrator (chooses it), the release operator (pastes it; sealed afterwards); project members who can edit `migrate` could alter its commands during a window | During a window; the password manager keeps no copy  |
| Logs                                                          | No (nothing prints it; the job fails with variable names only)                                                                                                       | —                                                    |

Outside a window a leaked owner URL is useless (`NOLOGIN`, no password), and only a superuser can
reopen it. The residual is the window itself (typically under 30 minutes, at most `valid_minutes`)
and build-time exposure inside it; V2 removes the latter.

**Credential lifecycle (`iok_owner`):** created `NOLOGIN` without a password by the role script;
per release, a new random password chosen by the administrator (`\password`, hashed by `psql`
before sending), `LOGIN` with `VALID UNTIL` (5–480 minutes, default 120), copied once into
`migrate`'s sealed variable; used by the pre-release backup and the job; removed at close
(`NOLOGIN PASSWORD NULL`, sessions ended), the variable deleted and the deployment removed. A
window that is not closed stops accepting the password at `VALID UNTIL`, and the role script /
D-14 then fails until it is closed. Rotation is therefore automatic: no password is ever reused.
The runtime password is long-lived (rotated by the administrator with `\password iok_app` and a
`DATABASE_URL` update, e.g. after a suspected leak); the superuser's stays in the PostgreSQL
service.

**Variants compared (cost under Option D as amended 2026-12-26: Hobby, existing workspace usage alerts, no hard limit; nothing provisioned):**

| Variant                                                                                            | Removes                                                            | Leaves                                                                                                                                                                | Cost                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **V1 (chosen)** `migrate` service, Railpack build, run-to-completion, `NOLOGIN` window             | The owner credential from `api` entirely; any use outside a window | Build-time and job exposure inside the window; manual ordering; project members during a window                                                                       | Builds free; a run of about 1–5 minutes at ≤1 vCPU and ≤0.5 GB is about $0.001–$0.003 (estimate from the published per-minute rates); $0 between releases (removed); within Hobby's included $5 |
| V2: V1 with a Dockerfile builder for `migrate` (no `ARG` for the owner URL)                        | Also the build-time exposure (documented Dockerfile behaviour)     | Job container during the window; a Dockerfile to maintain and verify (not written: Docker Hub pulls are not available in this environment, so it could not be tested) | As V1                                                                                                                                                                                           |
| V3: migrations from a trusted workstation through `railway connect --tunnel-only` (no Railway job) | Any Railway-side exposure of the owner credential                  | Workstation exposure (dependencies installed there run scripts); not reproducible by Railway; `--tunnel-only` prints the superuser's connection details               | $0                                                                                                                                                                                              |
| Rejected: the previous option A (sealed variable on `api`, pre-deploy)                             | —                                                                  | The owner credential on the API service (build, pre-deploy, launcher): contrary to the decision                                                                       | $0                                                                                                                                                                                              |

**What was proved locally** (disposable PostgreSQL 17 server, synthetic data;
`scripts/database-roles-rehearsal.sh`, exit 0): owner `NOLOGIN` without password between
releases; the runtime role cannot set the owner's `LOGIN` or password; opening without a fresh
password is refused; a password with `NOLOGIN` is refused (`is not permitted to log in`); the
administrator opens the window; the owner cannot extend it (`permission denied to alter role`);
inside it the pre-release `pg_dump`, `prisma migrate deploy`, a synthetic next migration (a new
table), the runtime narrowing and `prisma migrate status` run as the owner, and the runtime role
can use the new table; close: `NOLOGIN`, no password, no session, the window's password refused
(`password authentication failed`); the role script converges; an owner left `LOGIN`, and a
window that only expired (`VALID UNTIL` passed, the password refused), are detected by the role
script; the runtime role connects, reads and writes at every step. The `migrate` and `api` start
commands were checked with `dash`. Railway itself was not exercised (nothing provisioned): D-14 on
the deployment is still required.

The rehearsal stands in for the staging test of the original procedure (a restore of a production
backup cannot exist before the first deployment); a staging restore remains recommended before
role changes on a database with retained data.

## Documents storage and Google Drive (Phase 2) [operator]

Production document storage is **disabled**: document routes answer `503` until IOK approves a
provider **and** a malware scanner (P28, P30, P43). Before enabling it, these items must be
done and recorded:

- live Shared Drive testing;
- confirmation that the `drive.file` scope is sufficient;
- IOK's Workspace edition and configuration;
- a Canadian data-residency review;
- an approved malware scanner (P30);
- encryption and credential management for the service-account key;
- an independent backup of the Drive files;
- a retention and deletion policy (P16);
- monitoring and incident response for the store.

See `phase-2/PHASE-2-ACCEPTANCE.md` ("Production readiness") and
[`GOOGLE-WORKSPACE-SETUP.md`](GOOGLE-WORKSPACE-SETUP.md).

## Phase 2 security review results

The complete Phase 2 review (Batch 2.13) and its dispositions are in
[`phase-2/BATCH-2.13-SECURITY-REVIEW.md`](phase-2/BATCH-2.13-SECURITY-REVIEW.md).

H1 (account linking and protected details) was **closed** by decision B13-1 (2026-11-08): linking
needs organization-wide `workforce.read_protected`, and own protected-detail reads are audited.
Keep reviewing `workforce.account.linked` and `workforce.person.protected_viewed` events in the
weekly audit review.

In the same review, look for repeated `schedule.busy.disclosed` events (Phase 3 D-5) by one actor
for the same Person (`subjectId` or `details.personIds`), especially next to
`schedule.occurrence.created` and `schedule.occurrence.cancelled` events for that Person in a
short window: the create, read, cancel probing pattern of P33-14.

**A1 (account takeover by recovery) is enforced closed** by decision B13-6 (2026-11-08). Password
reset, MFA reset, reactivation, invitation reissue and a new invitation for a pending account
linked to a Person need organization-wide `workforce.read_protected`.

**Credentials set before a link: enforced by decision B13-8 (2026-11-08).** Linking ends every
session and stops a password whose provenance is not trusted (`USER-ADMINISTRATION.md`). In the
weekly review, check `workforce.account.linked` events with `signInBlocked: true`; each should be
followed by an identity-verified recovery, not by repeated failed sign-ins.

### Credential provenance migration (B13-8)

Migration `20261115120000_credential_provenance` treats every existing password as untrusted.
Every account already linked to a Person gets `RESET_REQUIRED`, and its pending links are revoked
or expired. Unlinked accounts are not changed.

**Before applying it to a database with real data:**

1. List the affected accounts. Each needs an identity-verified recovery by an Owner or HR Officer
   afterwards:
   `SELECT id, email FROM users WHERE person_id IS NOT NULL AND credential_state = 'PASSWORD_SET';`
2. Make sure at least one active Owner is **not** linked to a Person and can sign in. Otherwise
   the migration aborts with "B13-8: no active, unlinked Owner would remain able to sign in" and
   changes nothing. Resolve this with the Owner (for example, unlink an Owner's account
   temporarily) before applying it again. Never edit `credential_trusted` by hand to get past
   the check.
3. Brief Owners and HR Officers. Affected people will be unable to sign in until they are
   recovered.

**Remaining operational risk.** Recovery links for linked accounts are still delivered manually to
the authorized Owner or HR Officer. Recover linked accounts only under the restricted procedure in
`USER-ADMINISTRATION.md` ("Recovering accounts linked to a Person"); this is **not
production-ready**: decision B13-7 requires delivery to a previously verified,
employee-controlled channel before production. The manual procedure is approved only for
controlled testing. In the weekly review:

- check every `identity.password_reset.issued`, `identity.mfa.reset`, `identity.user.reactivated`
  `identity.invitation.created` and `identity.invitation.reissued` event for a linked account. Its
  `identityVerification` method is recorded by the API; the reason gives the date and verifier;
- check `access.escalation_blocked` events with `reason: identity_verification_required`;
- check every `access.escalation_blocked` event with `reason: linked_account_recovery`;
- check `workforce.person.protected_viewed` events (`view: self_protected_details`) that follow a
  recovery.

## Dependency advisories

| Advisory                                                                                                                                    | Package                                         | Where                                                                                                                                              | Remediation                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (critical): command injection on Windows when spawning batch files | `cross-spawn` 7.0.6 (vulnerable >=7.0.0 <7.1.0) | `@iok/api` > `@prisma/client` 7.10.1 > `prisma` 7.10.1 > `@prisma/dev` 0.24.17 > `foreground-child` 3.3.1, and `eslint` 10.15.0 (development only) | Lockfile-only resolution to 7.1.2, within both dependents' `^7.0.6` ranges. No `package.json`, override or Prisma change. |

**Exposure before the fix:**

- Present in the Linux production build image (full `pnpm install --frozen-lockfile`) and in CI (Ubuntu only).
- Exploitable only through Windows `cmd.exe`, so not exploitable in production or CI.

**Why 7.1.2 rather than the minimum 7.1.0:** 7.1.1–7.1.2 close follow-up bypasses of the same fix (quoted batch names, tabs, `PATHEXT`).

**Review of 7.1.2:**

- Every functional change is in the Windows-only code path.
- No new dependencies and no install-time scripts.
- Published by the same maintainer as 7.0.6; the integrity hash matches the reviewed tarball.

**Keep in mind:**

- A dependency that pins `cross-spawn` 7.0.x would reintroduce the advisory. Add a narrow override only if that happens.
- The CI audit step reports only, so `pnpm audit --prod` must be checked on every dependency change.
