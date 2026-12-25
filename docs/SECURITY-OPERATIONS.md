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

| Limit                   | Default                                                    | Key                                                   |
| ----------------------- | ---------------------------------------------------------- | ----------------------------------------------------- |
| Global API requests     | 300 per minute                                             | client IP                                             |
| Sign-in attempts        | 50 per IP and 10 per account per 15 min                    | client IP; normalized email (also for unknown emails) |
| Progressive lockout     | 5 failures → 60 s, doubling to 30 min max; never permanent | account                                               |
| MFA codes               | 5 attempts per challenge; failures feed the lockout        | challenge, account                                    |
| One-time-link endpoints | 30 per IP per sign-in window                               | client IP                                             |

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

| Role                                | Used by                                         | Privileges                                                                                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iok_owner` (migration)             | Railway pre-deploy `prisma migrate deploy` only | Owns the schema and every table, sequence, function and trigger. Never used by the running service                                                                                                                                                                |
| `iok_app` (runtime, `DATABASE_URL`) | The API service                                 | `CONNECT`; `USAGE` on the schema; `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences (the triggers still refuse protected changes); `EXECUTE` on functions. **No** ownership, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `CREATE` or superuser |

Two narrower grants than the table above, applied by the role script: `audit_events` gets
`SELECT, INSERT` only (its `UPDATE, DELETE, TRUNCATE` were revoked by its migration and are
never granted back), and `_prisma_migrations` gets nothing. The runtime role is `NOINHERIT` and a
member of no role; neither role is superuser or has `CREATEDB`, `CREATEROLE`, `REPLICATION` or
`BYPASSRLS`. The owner role also gets `CREATE` on the database (trusted extensions such as
`citext` and `btree_gist` are created by the first migrations).

**Implementation (TF3):** the idempotent script
[`apps/api/prisma/roles/database-roles.sql`](../apps/api/prisma/roles/database-roles.sql) does all
of the grants, the ownership transfer and the default privileges in one transaction, and rolls
everything back if its closing checks find any deviation (an object not owned by `iok_owner`, a
runtime privilege other than the intended set, a grant option, a membership in either direction,
`TEMPORARY` for anyone but the administrator, or a preset `session_replication_role`, `iok.*` or
non-READ COMMITTED isolation setting). It also refuses to **widen** a table that a later
migration narrowed (the runtime role holding only part of its usual privileges on a table the
script does not list as narrowed). It never sets or prints a password: roles it creates have none
until the operator sets one with `\password`. The owner-run
[`apps/api/prisma/roles/runtime-narrowing.sql`](../apps/api/prisma/roles/runtime-narrowing.sql)
(`pnpm --filter @iok/api db:runtime-narrowing`, part of the pre-deploy command) narrows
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
It then backs up as the owner, restores as the administrator and re-applies the script
(ownership transfer path).

Notes:

- Default privileges (`ALTER DEFAULT PRIVILEGES FOR ROLE iok_owner IN SCHEMA public …`) give
  tables, sequences and functions created by later migrations the runtime privileges. The
  pre-deploy runtime narrowing keeps `_prisma_migrations` and `audit_events` narrowed before the
  API starts. **Re-run the role script after every migration** (it is idempotent; after go-live of
  the release, not during a deploy) and record D-14. A later migration that creates another table
  needing narrower grants must add it to the narrowed lists of both files; until then the role
  script stops rather than widening it.
- A non-owner cannot disable or drop the triggers. The append-only, undeletable,
  protected-identity and link guards then also hold against a compromised runtime credential.

**Owner decisions of 2026-12-25 on the TF3 residuals (implemented in PR #83, not merged; TF3 and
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
  `CONNECT` stays granted to `PUBLIC` (PostgreSQL's default; `iok_app` has its own grant); revoking
  it, and `CONNECT` on the `postgres` maintenance database, is an open hardening option for the
  Owner (review N8).
- **Persistent self-settings (review S4), PostgreSQL 17, verified by the rehearsal.** The runtime
  role cannot preset any `iok.*` flag for itself (`ALTER ROLE iok_app SET iok.… ` →
  `permission denied to set parameter`; placeholders need superuser or `GRANT SET ON PARAMETER`),
  cannot `ALTER DATABASE … SET` (not the owner) and cannot set `session_replication_role`
  (superuser only). Every guard flag is in any case judged by the checks above, whatever sets it,
  so no preset can bypass a guard: **closed for guard bypass**. Still possible, as for every
  PostgreSQL role (open, for the Owner; not accepted): `ALTER ROLE iok_app SET` of ordinary
  session settings (for example `default_transaction_isolation = serializable`, which makes the
  attendance guards refuse every write, or `statement_timeout`) and changing its own password.
  Both need the runtime credential and harm availability, not integrity. Options: (a) pin the
  isolation in the runtime URL (`?options=-c%20default_transaction_isolation%3Dread%5C%20committed`;
  verified locally that a client option overrides a role preset), $0, config only; (b) D-14 and
  the role script already detect and refuse presets; (c) an API start-up check that refuses to
  start when `pg_db_role_setting` holds any preset for its role (code change, not made); (d) a
  password change cannot be prevented by PostgreSQL; detection needs an administrator check of
  the role's password verifier after each release.
- **R-TF3-3, option A conditional on proof: the owner URL as a sealed `api` variable.** The
  runtime isolation that can be proved was proved, but exposures remain (build time, the
  pre-deploy container, the process that launches the start command, project members) and the
  Owner does not accept them: **open blocker**, options in "Migration credential isolation".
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
  manual backup with the owner URL, and re-apply the role script after any restore
  ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)).

**Rollout procedure (Railway; an authorized deployment only).** The production database is new
(MVP plan E1), so the roles exist before the first migration. Railway's PostgreSQL service
provides an administrator URL (user `postgres`, database `railway`): keep it in the PostgreSQL
service only, never in the `api` service.

1. **Administrator session.** From a trusted workstation or a Railway shell, connect with the
   administrator URL and confirm `SELECT rolsuper FROM pg_roles WHERE rolname = current_user;`
   returns `t` (the script refuses otherwise).
2. **Create the roles.** `psql "<admin url>" -X -v ON_ERROR_STOP=1 -f apps/api/prisma/roles/database-roles.sql`.
   Then set the two passwords interactively, in the same `psql` session or a new one:
   `\password iok_owner` and `\password iok_app` (random, at least 32 characters, generated by a
   password manager; never in a command line, a file in Git or a chat). Store them only in the
   Railway variables below and IOK's password manager.
3. **Variables of the `api` service.**
   - `DATABASE_URL` = `postgresql://iok_app:<password>@<private host>:5432/railway` (the runtime
     role; never `postgres`, never `iok_owner`).
   - `MIGRATION_DATABASE_URL` = `postgresql://iok_owner:<password>@<private host>:5432/railway`.
   - **Seal** `MIGRATION_DATABASE_URL` (Railway "sealed variable", R-TF3-3 option A): write-only
     in the dashboard, the API and the CLI, still provided to builds and deployments.
   - Pre-deploy command (DEPLOYMENT §4):
     `sh -c 'set -eu; : "${MIGRATION_DATABASE_URL:?is not set or empty}"; export DATABASE_URL="$MIGRATION_DATABASE_URL"; pnpm --filter @iok/api db:migrate:deploy; exec pnpm --filter @iok/api db:runtime-narrowing'`.
     A missing or empty variable stops it before Prisma runs (exit 2, the message names the
     variable, never a value); the runtime URL is never used as a fallback; a migration run as
     `iok_app` fails (`permission denied for table _prisma_migrations`).
   - Start command: `exec env -u MIGRATION_DATABASE_URL pnpm --filter @iok/api start`, so neither
     the API process nor the shell Railway starts it from keeps the owner credential (`exec`
     matters: `dash`, the usual `/bin/sh`, does not replace itself for a single command and would
     otherwise keep the variable in its environment for the life of the API).
   - A stricter option is to keep `iok_owner` `NOLOGIN` between releases (`ALTER ROLE iok_owner
LOGIN` before a release, `NOLOGIN` after, as the administrator); every deploy then fails at
     pre-deploy unless the window is open. Not adopted; it would remove most of the residual
     exposure below.
4. **First deploy.** The pre-deploy command applies every migration as `iok_owner`.
5. **Re-apply the role script** (step 2's command, as the administrator, after the release is
   live, not during a deploy). The pre-deploy runtime narrowing has already narrowed
   `audit_events` and `_prisma_migrations`; the script converges everything else and re-checks.
   Its summary must show `owned_objects = 0` for `iok_app`.
6. **Verify (record in D-14, D-9, D-15, D-16).**
   - `prisma migrate status` with the owner URL reports up to date;
   - D-15 and D-16 give the expected values (they can be run as `iok_app`);
   - as `iok_app`: `ALTER TABLE audit_events DISABLE TRIGGER ALL` and `TRUNCATE audit_events`
     fail with `must be owner` / `permission denied`;
   - `\dp audit_events` shows `iok_app=ar/iok_owner`; `\dp _prisma_migrations` shows no
     `iok_app` entry; `\du iok_app` shows no attributes other than `No inheritance`;
   - `\l railway` shows no `T` (TEMPORARY) for `PUBLIC`, `iok_app` or `iok_owner`;
   - `SELECT setdatabase, setconfig FROM pg_db_role_setting WHERE setrole IN ('iok_app'::regrole, 'iok_owner'::regrole, 0);`
     returns no row (no preset of any setting for either role or the database);
   - as `iok_app`: `BEGIN; SELECT set_config('iok.allow_system_role_change', 'on', true); UPDATE roles SET key = key WHERE kind = 'SYSTEM'; ROLLBACK;`
     fails with `can only be changed by a migration` and the DETAIL "… honoured only for the
     migration owner".
7. **After every later migration:** the pre-deploy narrowing runs automatically; once the release
   is live, step 5 and step 6 again. If they fail, roll the release back (step 8) and investigate.
8. **Rollback.** Re-pointing the API at `postgres` is **not** allowed. If the runtime role
   misbehaves, keep the previous release running (the grants are additive), and fix the grants by
   re-running the script. The roles can be dropped only after `REASSIGN OWNED` by an
   administrator.

### Migration credential isolation (R-TF3-3) [operator]

Option A (the owner URL as a sealed variable of `api`) was approved on condition that the runtime
isolation of the migration credential is proved. What was shown **locally** (2026-12-25; Node.js
24, pnpm 10, `/bin/sh` = dash, synthetic URL value; Railway itself not exercised):

1. **The API process does not receive it.** The start command was run inside `sh -c` with a
   synthetic `MIGRATION_DATABASE_URL` and a `--require` probe in the Node process that runs
   `dist/main.js`: `process.env` has no `MIGRATION_DATABASE_URL`, nor has `/proc/self/environ`,
   nor the `sh -c node …` and `pnpm` processes between them. Control run without `env -u`: present
   in all of them.
2. **The launching shell keeps it unless it `exec`s.** Without `exec`, the `sh -c` that runs
   `env -u …` stays alive as an ancestor of the API and its `/proc/<pid>/environ` (readable by the
   same user) still holds the variable. With `exec env -u …` that shell is replaced and only the
   process that started the shell remains (on Railway: unknown, see below). Hence the `exec` in
   the start command.
3. **The pre-deploy command fails closed.** Unset or empty: exit 2 before Prisma runs
   (`MIGRATION_DATABASE_URL: is not set or empty`). The previous form also failed closed
   (`Connection url is empty`). The runtime URL as the migration URL: fails
   (`permission denied for table _prisma_migrations`). A wrong password: fails (P1000). Prisma's
   output names the host, database, schema and user, never the password; no run printed it.
   `prisma.config.ts` falls back to a placeholder only when `DATABASE_URL` is absent, which the
   command never leaves it.
4. **The API does not read it.** Nothing in `apps/` or `packages/` references
   `MIGRATION_DATABASE_URL`; the environment schema parses a fixed set of keys (unknown keys are
   dropped) and configuration errors list variable names only.

**Remaining exposures under option A (none accepted; open blocker for the Owner):**

- Anyone with access to the Railway project who can edit the `api` service: a sealed value cannot
  be read back, but such a person can change the pre-deploy or start command, or add a variable,
  and so obtain or use it at the next deploy. Railway's own systems decrypt it to run the service
  (Railway docs: "Railway still decrypts it to run your service").
- **Build time:** Railway docs say sealed values are "still provided to builds and deployments".
  The build runs `pnpm install` (third-party lifecycle scripts), so the owner URL is in reach of
  any dependency's install or build script. Whether Railpack passes service variables to every
  build step as environment variables is not documented in the snapshot used (assumption: yes).
- **Pre-deploy container:** the owner URL is in the environment of the pre-deploy command and of
  every process it starts (`pnpm`, Prisma, the migration engine) and in their `/proc/<pid>/environ`
  for the duration of the migration. A compromised dependency executed there gets it.
- **Process that launches the start command:** Railway runs a Railpack start command "in a shell
  process"; what starts that shell (the container's init) presumably holds every service variable
  for the life of the container (assumption; not documented). Code that escapes the API process
  as the same user could read its `/proc/<pid>/environ`.
- **`railway ssh` / `railway shell` and the CLI (`iok-cli`)**: an interactive session in the
  container inherits the container environment (assumption), so an operator command, or the
  `iok-cli` started there (it passes its environment to child processes), can see the owner URL.
  Sealed values are not given to `railway run` or `railway variables` on a workstation.
- **Logs:** nothing in the repository prints it; a future command that echoes its environment, or
  a shell `set -x` in a custom command, would put it in Railway's deploy logs.
- **Network reach:** the owner URL works from wherever the database is reachable. Keep Postgres
  on the private network only (no public TCP proxy) so a leaked URL is not usable from outside.
- **Credential lifetime:** the owner password is long-lived; the `NOLOGIN` window above (or a
  rotation after each release) would shorten it.

**Options to keep the owner URL out of the `api` service entirely (Owner decision; nothing
provisioned).** Verified in the Railway documentation snapshot (2026-12): variables belong to a
service (another service sees them only through an explicit reference variable); sealed values
are still provided to that service's builds and deployments; the pre-deploy command runs in a
separate container with the service's variables; Hobby allows up to 50 services per project and
bills compute per second of use ($20 per vCPU-month, $10 per GB-month of memory) with no
per-service charge; a restart policy of `never` exists; environment RBAC and workspace guardrails
are Enterprise / committed-spend features. Not found in the snapshot (assumptions): ordering a
deploy of one service after another, and whether Railpack exposes service variables as
environment variables to every build step.

| Option                                 | What changes                                                                                                                                                                                                                                                                                                                                                                                         | Removes                                                                       | Leaves                                                                                                                                                                | Cost under Option D (Hobby, $25 hard limit)                                                                                                                                    |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1. Separate `migrate` service         | A fourth service from the same repository whose only database variable is the owner URL; start command `pnpm --filter @iok/api db:migrate:deploy && pnpm --filter @iok/api db:runtime-narrowing`, restart policy `never`, auto-deploy off; `api` loses `MIGRATION_DATABASE_URL` and its pre-deploy command; releases run `migrate` first, then `api` (manual order: no cross-service ordering found) | The owner URL from the `api` build, pre-deploy, runtime, shells and `iok-cli` | The `migrate` service's own build and container (a dependency's install script there still sees it); project members who can edit `migrate`; release ordering by hand | No plan change; a few minutes of compute per release (well under $0.10 a month by the published rates, estimate); within 50 services. Option D's "three services" becomes four |
| M2. M1 deployed from a pre-built image | As M1, but `migrate` runs an image built in CI (GitHub Actions on the public repository, standard runner, free) and pushed to GHCR, so Railway builds nothing with the owner URL present                                                                                                                                                                                                             | Also the build-time exposure                                                  | Container runtime of `migrate`; project members; image publishing to maintain                                                                                         | As M1; GHCR for a public image is free (assumption to verify before use)                                                                                                       |
| M3. `NOLOGIN` window                   | `iok_owner` stays `NOLOGIN`; an administrator enables `LOGIN` for a release and disables it after                                                                                                                                                                                                                                                                                                    | Usefulness of a leaked URL outside the window                                 | Exposure during the window; the administrator credential is used at every release                                                                                     | $0; operator time per release                                                                                                                                                  |
| M4. Option A as documented             | Sealed variable on `api`, `exec env -u`, fail-closed pre-deploy                                                                                                                                                                                                                                                                                                                                      | The API process and its shell                                                 | Everything listed above                                                                                                                                               | $0                                                                                                                                                                             |

Recommended: M1 now (with M3 if the Owner wants the window), M2 later if build-time exposure must
also go. Combined with: Postgres on the private network only (no public TCP proxy), project
membership limited to the deploying operators, sealed variables. TF3 and B13-5 stay open until
the Owner decides.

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
