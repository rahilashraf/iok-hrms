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
runtime privilege other than the intended set, a grant option, a membership, or a preset
`session_replication_role` or `iok.*` setting). It never sets or prints a password: roles it
creates have none until the operator sets one with `\password`. The local rehearsal
[`scripts/database-roles-rehearsal.sh`](../scripts/database-roles-rehearsal.sh) applies it to a
disposable database before and after `prisma migrate deploy` (run as the owner role), checks
idempotence, runs D-15 and D-16 as the runtime role, and proves that 29 kinds of statement are
refused for it (DDL in `public`, `CREATE OPERATOR` (residual M-1), `CREATE TRIGGER`,
`TRUNCATE`, `DISABLE TRIGGER`, `DROP TABLE/TRIGGER/FUNCTION`, replacing or re-configuring a guard
function, `UPDATE`/`DELETE` on `audit_events`, self-`GRANT`, `_prisma_migrations`,
`session_replication_role`, `ALTER DATABASE`, and guard-refused deletes), while the application's
statement kinds and the attendance job leader's session advisory lock work. It then backs up as
the owner, restores as the administrator and re-applies the script (ownership transfer path).

Notes:

- Default privileges (`ALTER DEFAULT PRIVILEGES FOR ROLE iok_owner IN SCHEMA public …`) give
  tables, sequences and functions created by later migrations the runtime privileges. **Re-run
  the role script after every migration** (it is idempotent) and record D-14: a new append-only
  table otherwise relies on its triggers alone, and the narrower grants above are re-applied.
- A non-owner cannot disable or drop the triggers. The append-only, undeletable,
  protected-identity and link guards then also hold against a compromised runtime credential.
- **Residual R-TF3-1 (not closed by role separation; decision needed).** The guards read
  `iok.*` session flags that any session can set, so the runtime role can still set the
  migration-only flags `iok.allow_system_role_change` and `iok.allow_organization_settings_change`
  (the rehearsal shows a built-in role change accepted, rolled back). Closing it needs a reviewed
  migration (for example, the guards honour those two flags only for `iok_owner`). Until then the
  API remains the boundary for them, as for the flags the API itself sets.
- **Residual R-TF3-2 (decision needed).** `TEMPORARY` stays granted to `PUBLIC` (PostgreSQL's
  default). The application does not use temporary tables; revoking it from `PUBLIC` on the
  production database is possible but was not part of the approved procedure.
- The API's own transactions need no ownership: the API integration suite was run with the
  runtime role as `DATABASE_URL` (scratch databases created by an administrator and migrated by
  the owner role: `TEST_DB_ADMIN_URL` and `TEST_DB_OWNER_URL` in
  `apps/api/test/support/scratch-database.ts`). The only failures were tests that need the owner
  by design: migration tests, direct-SQL probes that expect a guard's message where the runtime
  role is now refused earlier by privilege, fault-injection functions and trigger switches in
  fixtures, and reads of `_prisma_migrations` (details in the TF3 pull request).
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
   - Pre-deploy command: `sh -c 'DATABASE_URL="$MIGRATION_DATABASE_URL" exec pnpm --filter @iok/api db:migrate:deploy'`
     (DEPLOYMENT §4). If the variable is missing or not expanded, Prisma gets no valid URL and the
     deployment stops (fail closed); a migration run as `iok_app` also fails (no `CREATE`).
   - Start command: `env -u MIGRATION_DATABASE_URL pnpm --filter @iok/api start`, so the API
     process does not carry the owner credential.
   - Railway runs the pre-deploy command in a separate container with the service's variables,
     so the owner URL is a variable of the `api` service (residual R-TF3-3: it is visible to
     anyone who can read the service's variables, and to code running in the container before
     the start command removes it). A stricter option is to keep `iok_owner` `NOLOGIN` between
     releases (`ALTER ROLE iok_owner LOGIN` before a release, `NOLOGIN` after, as the
     administrator); every deploy then fails at pre-deploy unless the window is open.
4. **First deploy.** The pre-deploy command applies every migration as `iok_owner`.
5. **Re-apply the role script** (step 2's command, as the administrator). This narrows
   `audit_events` and `_prisma_migrations`, which only exist now. Its summary must show
   `owned_objects = 0` for `iok_app`.
6. **Verify (record in D-14, D-9, D-15, D-16).**
   - `prisma migrate status` with the owner URL reports up to date;
   - D-15 and D-16 give the expected values (they can be run as `iok_app`);
   - as `iok_app`: `ALTER TABLE audit_events DISABLE TRIGGER ALL` and `TRUNCATE audit_events`
     fail with `must be owner` / `permission denied`;
   - `\dp audit_events` shows `iok_app=ar/iok_owner`; `\dp _prisma_migrations` shows no
     `iok_app` entry; `\du iok_app` shows no attributes other than `No inheritance`.
7. **After every later migration:** step 5 and step 6 again.
8. **Rollback.** Re-pointing the API at `postgres` is **not** allowed. If the runtime role
   misbehaves, keep the previous release running (the grants are additive), and fix the grants by
   re-running the script. The roles can be dropped only after `REASSIGN OWNED` by an
   administrator.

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
