# IOK-HRMS — Local Development Setup

Status: Phase 1 / Batch 3 (workspace, API skeleton, database foundation, CI, API
infrastructure, audit trail, authentication and sessions, roles and permissions). There is no web app, account
creation flow or domain data yet.

## Prerequisites

| Tool       | Version                              | Notes                                            |
| ---------- | ------------------------------------ | ------------------------------------------------ |
| Node.js    | 24 LTS (`.nvmrc` pins 24.22.2)       | `engine-strict` rejects other majors.            |
| pnpm       | 10.34.9 (pinned in `packageManager`) | Enable with `corepack enable`.                   |
| PostgreSQL | 17 (via Docker) or a local 16+       | `docker compose` provides a local-only database. |

## 1. Install

```bash
nvm use            # or install Node 24.22.2 another way
corepack enable
pnpm install --frozen-lockfile
```

Only `@prisma/engines`, `prisma` and `@swc/core` may run install scripts (see
`pnpm-workspace.yaml`).

## 2. Start the local database

```bash
cp .env.example .env               # local-only docker compose credentials
docker compose up -d db
```

This creates two databases: `iok_hrms_dev` (development) and `iok_hrms_test` (integration
tests). Without Docker, create both databases and an `iok` role in your own PostgreSQL.

## 3. Configure the API

```bash
cp apps/api/.env.example apps/api/.env
```

`apps/api/.env` is git-ignored. The API validates every variable at startup and exits with a
list of invalid variable **names** (values are never printed). In production it also requires
`TRUST_PROXY_HOPS=1`, an enabled rate limiter, and an MFA key that is not one of the published
synthetic test keys ([`DEPLOYMENT.md`](DEPLOYMENT.md#2-configuration)). Set your own
`MFA_ENCRYPTION_KEY` in `apps/api/.env` (the API will not start without it):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Integration tests derive a synthetic key automatically (`test/helpers.ts`); a real key is
never needed or committed for tests.

| Variable                                                                                  | Default                 | Purpose                                                                   |
| ----------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `NODE_ENV`                                                                                | `development`           | `development`, `test` or `production`                                     |
| `HOST`                                                                                    | `0.0.0.0`               | Bind address; use `::` on Railway private networking                      |
| `PORT`                                                                                    | `3001`                  | HTTP port                                                                 |
| `LOG_LEVEL`                                                                               | `log`                   | `fatal`, `error`, `warn`, `log`, `debug`, `verbose`                       |
| `DATABASE_URL`                                                                            | — (required)            | `postgresql://` connection URL                                            |
| `DATABASE_HEALTH_TIMEOUT_MS`                                                              | `2000`                  | Readiness-probe and connection timeout                                    |
| `DEFAULT_TIMEZONE`                                                                        | `America/Toronto`       | Display time zone until the Organization record (Phase 2)                 |
| `TRUST_PROXY_HOPS`                                                                        | `0`                     | Behind the web forwarder: `1` (never more; see API-CONVENTIONS)           |
| `RATE_LIMIT_ENABLED`                                                                      | `true`                  | Global per-client rate limit (`true`/`false`)                             |
| `RATE_LIMIT_WINDOW_MS`                                                                    | `60000`                 | Rate-limit window                                                         |
| `RATE_LIMIT_MAX`                                                                          | `300`                   | Requests per client per window                                            |
| `HTTP_HSTS_ENABLED`                                                                       | prod: `true`            | Strict-Transport-Security header                                          |
| `REQUEST_BODY_LIMIT_KB`                                                                   | `100`                   | Maximum JSON body size                                                    |
| `SESSION_IDLE_MINUTES`                                                                    | `30`                    | Session idle timeout (5–1440)                                             |
| `SESSION_ABSOLUTE_HOURS`                                                                  | `12`                    | Session absolute lifetime (1–168)                                         |
| `SESSION_TOUCH_INTERVAL_SECONDS`                                                          | `60`                    | Minimum gap between session activity writes                               |
| `SESSION_COOKIE_SECURE`                                                                   | prod: `true`            | `__Host-iok_session` + Secure; `false` rejected in production             |
| `ALLOWED_ORIGINS`                                                                         | dev: localhost:3000     | Origins allowed to send state-changing requests (prod: required, https)   |
| `LOGIN_LOCKOUT_THRESHOLD`                                                                 | `5`                     | Consecutive failures before a temporary lockout                           |
| `LOGIN_LOCKOUT_BASE_SECONDS`                                                              | `60`                    | First lockout; doubles per further failure                                |
| `LOGIN_LOCKOUT_MAX_SECONDS`                                                               | `1800`                  | Lockout cap (lockouts are never permanent)                                |
| `LOGIN_RATE_LIMIT_WINDOW_MS`                                                              | `900000`                | Sign-in rate-limit window                                                 |
| `LOGIN_RATE_LIMIT_PER_IP`                                                                 | `50`                    | Sign-in attempts per client IP per window                                 |
| `LOGIN_RATE_LIMIT_PER_ACCOUNT`                                                            | `10`                    | Sign-in attempts per email per window                                     |
| `LOGIN_FAILURE_MIN_MS`                                                                    | `300`                   | Minimum response time of a refused sign-in (0–2000; 0 refused in prod)    |
| `APP_PUBLIC_URL`                                                                          | `http://localhost:3000` | Web app origin used in activation and reset links (prod: required, https) |
| `INVITATION_TTL_HOURS`                                                                    | `72`                    | Invitation link lifetime (1–720)                                          |
| `PASSWORD_RESET_TTL_MINUTES`                                                              | `60`                    | Reset link lifetime (10–1440)                                             |
| `INVITATION_DELIVERY`                                                                     | `manual`                | `manual` (link returned once) or `dev-mailbox` (local files; not prod)    |
| `DEV_MAILBOX_DIR`                                                                         | `.dev-mailbox`          | Where `dev-mailbox` writes messages (git-ignored)                         |
| `MFA_ENCRYPTION_KEY`                                                                      | — (required)            | Base64 of 32 random bytes; encrypts TOTP secrets ([`MFA.md`](MFA.md))     |
| `MFA_ENCRYPTION_PREVIOUS_KEYS`                                                            | — (optional)            | Retired keys, decrypt only (rotation)                                     |
| `MFA_CHALLENGE_TTL_SECONDS` / `MFA_ENROLLMENT_TTL_MINUTES` / `MFA_CHALLENGE_MAX_ATTEMPTS` | `300` / `10` / `5`      | Sign-in MFA challenge limits                                              |
| `ACCOUNT_TOKEN_RATE_LIMIT_PER_IP`                                                         | `30`                    | Public link-endpoint attempts per IP per sign-in window                   |
| `SHADOW_DATABASE_URL`                                                                     | — (optional)            | Only for `prisma migrate dev` when creating new migrations                |

## 4. Migrate and run

```bash
pnpm db:deploy     # apply committed migrations to DATABASE_URL
pnpm dev:api       # build once and start the API (restarts when dist/ changes)
```

For automatic rebuilds, run `pnpm --filter @iok/api dev:watch` in a second terminal.

To run the API and the web app together (API on 3001, web on <http://localhost:3000>):

```bash
pnpm dev
```

`pnpm dev:web` starts only the web app. It reaches the API through its same-origin
`/api/v1/*` forwarder at `API_INTERNAL_URL`, which defaults to `http://127.0.0.1:3001`. See
[`FRONTEND.md`](FRONTEND.md).

Check it:

```bash
curl -i http://localhost:3001/api/v1/health/live    # 200 {"status":"ok"}
curl -i http://localhost:3001/api/v1/health/ready   # 200 when DB is up, 503 when it is down
```

## 5. Quality checks (same as CI)

```bash
pnpm verify        # format:check + lint + typecheck + unit tests + build
```

### Browser tests (Playwright)

```bash
pnpm test:e2e
```

This builds the API and the web app, recreates the disposable, guarded `iok_hrms_e2e_test`
database on your local server, and runs the browser suite against the real API. Details:
[`FRONTEND.md`](FRONTEND.md#tests).

### Integration tests

Integration tests change data, so they only run against a disposable local **test**
database. `pnpm test:integration` first runs the test-database guard
(`apps/api/scripts/test-database-guard.ts`), then applies migrations, then runs the tests.
If the guard fails, **nothing touches the database**: no migrations and no tests run.

```bash
DATABASE_URL=postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test pnpm test:integration
```

The guard checks the whole target and lists every problem it finds. The password is never
printed. It requires:

- the database name to be lowercase and end in `_test`;
- the host to be `localhost`, `127.0.0.1` or `::1`. To allow a container hostname as well,
  set `TEST_DATABASE_ALLOWED_HOSTS` to a comma-separated list, e.g.
  `TEST_DATABASE_ALLOWED_HOSTS=db`;
- no Railway host (`*.railway.app`, `*.railway.internal`, `*.rlwy.net`), even if allowlisted;
- no `host`, `hostaddr`, `dbname` or `service` connection parameters, since these can
  redirect the connection;
- `NODE_ENV`, `APP_ENV`, `RAILWAY_ENVIRONMENT_NAME` and `RAILWAY_ENVIRONMENT` not set to a
  production value, and no Railway runtime variables (`RAILWAY_PROJECT_ID` and similar);
- `SHADOW_DATABASE_URL`, if set, to meet the same rules.

Related commands:

```bash
pnpm --filter @iok/api db:guard:test   # run only the guard against DATABASE_URL
pnpm db:deploy:test                    # guard, then apply migrations (no tests)
```

The Vitest global setup runs the same guard again, so running Vitest directly is also
protected.

`test:integration` also builds the API (`tsc`), because the bootstrap tests run the real CLI
(`dist/cli/iok-cli.js`) as a separate process. Those tests need a database with no Owner, so
they create temporary databases named `iok_<label>_<random>_test` on the same local server
(both the base and the temporary targets pass the guard), apply the migrations from empty,
and drop them afterwards. The test database user therefore needs permission to create
databases. The docker compose and CI users have it.

**Deadlock detection in the concurrency races (test databases only).** The scheduling
concurrency suite (`schedules-concurrency.int-spec.ts`) races transactions that may deadlock
on purpose, and a deadlock abort is an accepted outcome. Its race connections therefore run
with `deadlock_timeout = 100ms` instead of PostgreSQL's 1 s default (Owner decision, Batch
3.4A "Option A"). Otherwise the runtime of the 200-lap race depends on how many laps happen to
deadlock.

- The helper `connectForRaces` (`apps/api/test/support/schedule-sql.ts`) applies the setting.
  It refuses any target that fails the test-database guard, sets the value **per session**,
  and fails the suite if the effective value is anything else.
- With the docker compose and CI users, which are the containers' own superusers, the
  session setting just works.
- If you run the tests with a **non-superuser** role, the session setting is refused. Do not
  grant that role extra privileges. Configure the **disposable test server** itself, as its
  superuser:

  ```bash
  psql -U <superuser> -d postgres -c "ALTER SYSTEM SET deadlock_timeout = '100ms'" -c "SELECT pg_reload_conf()"
  ```

  Never do this on a shared, staging or production server; application connections there
  keep PostgreSQL's default. **The docker compose server does not qualify:** it also hosts
  `iok_hrms_dev`. It needs no change anyway, because its superuser sets the value per session.

`pnpm db:drift` is read-only. It exits non-zero when the live database differs from
`schema.prisma`:

```bash
DATABASE_URL=postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test pnpm db:drift
```

`pnpm db:deploy` (unguarded) is the operational command for development and deployment
databases. Use `pnpm db:deploy:test` for test databases.

API conventions (errors, validation, logging, audit) are described in
[`API-CONVENTIONS.md`](API-CONVENTIONS.md).

Integration tests write audit rows that, by design, can never be deleted. Recreate the local
test database if it grows large:

```bash
dropdb iok_hrms_test && createdb iok_hrms_test
```

### Accounts in the web app (local walkthrough)

1. Create the first Owner's activation link with the bootstrap command in step 1 below.
2. With `pnpm dev` running, open the link in the browser: it activates the account and leads
   to sign-in and Google Authenticator enrollment.
3. As the Owner, open **Users**, **Invitations** and **Roles & Permissions** in the sidebar.
   - **Invite user** shows a one-time activation link to share privately. No email is sent.
   - User details offer the other administrative actions: edit the name, assign and revoke
     roles, sessions, password and two-step verification resets, and deactivation.
   - Routes and rules: [`FRONTEND.md`](FRONTEND.md#administration-batch-8).

### Accounts through the API (local walkthrough)

The steps below do the same by calling the API directly. Run
this against your **development** database only, with synthetic names and emails. Full
behaviour: [`ACCOUNTS.md`](ACCOUNTS.md).

1. Build and start the API (`pnpm --filter @iok/api dev`), then, in another terminal, create
   the first Owner's activation link (printed only to an interactive terminal):

   ```bash
   pnpm --filter @iok/api cli bootstrap-owner --email owner@example.test --name "Local Owner" --operator "Local Developer"
   ```

2. Copy the token after `#token=` from the printed link and activate. Choose your own
   compliant password; never reuse a real one:

   ```bash
   read -r TOKEN
   ```

   ```bash
   read -rs NEW_PASSWORD
   ```

   ```bash
   jq -n --arg token "$TOKEN" --arg password "$NEW_PASSWORD" '{token: $token, password: $password}' | curl -s -X POST http://localhost:3001/api/v1/activation/complete -H 'content-type: application/json' --data @-
   ```

3. Sign in. The Owner role requires MFA, so the first sign-in returns `202` with an `ENROLL`
   challenge instead of a session: call `POST /api/v1/auth/mfa/challenge/enrollment` with the
   `challengeToken`, add the returned secret to Google Authenticator (the official IOK HRMS MFA app; tap **+**, then **Enter a setup key**), then
   `POST /api/v1/auth/mfa/challenge/enrollment/confirm` with the token and the 6-digit code; the
   response sets the session cookie, contains `csrfToken`, and shows the recovery codes once
   ([`MFA.md`](MFA.md)). For employees without MFA, a plain sign-in looks like this:

   ```bash
   jq -n --arg password "$NEW_PASSWORD" '{email: "owner@example.test", password: $password}' | curl -s -c .cookies -X POST http://localhost:3001/api/v1/auth/login -H 'content-type: application/json' --data @- | jq -r .csrfToken > .csrf
   ```

4. Invite Payroll Staff (the Owner is the only role that can):

   ```bash
   ROLE_ID=$(curl -s -b .cookies http://localhost:3001/api/v1/access/roles | jq -r '.roles[] | select(.key=="PAYROLL_STAFF") | .id')
   ```

   ```bash
   jq -n --arg role "$ROLE_ID" '{email: "payroll@example.test", displayName: "Local Payroll", roles: [{roleId: $role, scopeType: "ORGANIZATION"}]}' | curl -s -b .cookies -H "x-csrf-token: $(cat .csrf)" -H 'content-type: application/json' -X POST http://localhost:3001/api/v1/invitations --data @-
   ```

   The response contains `activationUrl` once (manual delivery). Activate it as in step 2.

5. Administrator reset for a user (`USER_ID` from the invitation response's `invitation.userId`):

   ```bash
   jq -n --arg id "$USER_ID" '{userId: $id, reason: "Local test"}' | curl -s -b .cookies -H "x-csrf-token: $(cat .csrf)" -H 'content-type: application/json' -X POST http://localhost:3001/api/v1/password-resets --data @-
   ```

   Complete it with `POST /api/v1/password-reset/complete` and `{token, password}`.

Delete `.cookies` and `.csrf` afterwards. To have links written to files instead of returned,
set `INVITATION_DELIVERY=dev-mailbox` in `apps/api/.env`: messages appear as JSON files in
`apps/api/.dev-mailbox/` (git-ignored, owner-only permissions).

Integration tests exercise all of this against the guarded test database
(`apps/api/test/identity-*.int-spec.ts`); the bootstrap tests create and drop their own
temporary `iok_*_test` databases on the same local server.

## Workspace layout

```
apps/api            NestJS 12 REST API (/api/v1), Prisma 7 + PostgreSQL
apps/web            Next.js 16 web app (App Router, Tailwind 4), Playwright browser tests
packages/contracts  Shared zod schemas and types for API requests/responses
docker/             Local database init scripts
.github/workflows   CI (lint, typecheck, tests, migrations, drift, build, browser tests, secret scan)
```

## Changing the database schema (later batches)

1. Edit `apps/api/prisma/schema.prisma`.
2. `pnpm db:migrate --name <change>` against the **development** database (needs
   `SHADOW_DATABASE_URL` or permission to create one).
3. Commit the generated folder under `apps/api/prisma/migrations/`. Never edit an applied
   migration; add a new one. Never run destructive migrations against shared or production
   databases without explicit approval.

## Security notes

- Never commit `.env` files, real people's data, credentials, tokens or PINs.
- The credentials in `.env.example` and `docker-compose.yml` are local-only placeholders.
- CI runs gitleaks on the full git history.
