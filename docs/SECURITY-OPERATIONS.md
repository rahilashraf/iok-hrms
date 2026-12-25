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

| Role                                | Used by                                         | Privileges                                                                                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iok_owner` (migration)             | Railway pre-deploy `prisma migrate deploy` only | Owns the schema and every table, sequence, function and trigger. Never used by the running service                                                                                                                                                                |
| `iok_app` (runtime, `DATABASE_URL`) | The API service                                 | `CONNECT`; `USAGE` on the schema; `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences (the triggers still refuse protected changes); `EXECUTE` on functions. **No** ownership, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `CREATE` or superuser |

Notes:

- Grant the runtime privileges with `ALTER DEFAULT PRIVILEGES FOR ROLE iok_owner …`, so tables
  created by later migrations inherit them. Re-check after every migration (`\dp` in `psql`).
- A non-owner cannot disable or drop the triggers. The append-only, undeletable,
  protected-identity and link guards then also hold against a compromised runtime credential.
- The `iok.allow_*` flags must stay reachable only through the reviewed migration paths. Verify
  this with the rehearsal probes on the restore database.
- **Before adopting this, test it on a staging restore:** the API's own transactions (for example
  `SET LOCAL jit`) must not need ownership.

**Rollout procedure (for an authorized deployment; not performed in Batch 2.13):**

1. **Restore.** On a staging copy restored from a production backup, as a superuser: create
   `iok_owner` (NOLOGIN or a separate password) and `iok_app` (LOGIN).
2. **Transfer ownership.** `ALTER SCHEMA public OWNER TO iok_owner`. Then reassign every table,
   sequence and function to it, including `_prisma_migrations`
   (`REASSIGN OWNED BY <current owner> TO iok_owner` when the current owner is dedicated).
3. **Grant the runtime privileges.**
   - `GRANT CONNECT ON DATABASE … TO iok_app`;
   - `GRANT USAGE ON SCHEMA public TO iok_app`;
   - `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO iok_app`;
   - `GRANT USAGE, SELECT ON ALL SEQUENCES …`;
   - `GRANT EXECUTE ON ALL FUNCTIONS …`;
   - and the same through `ALTER DEFAULT PRIVILEGES FOR ROLE iok_owner …` for future objects.
4. **Point each service at its role.** The API's `DATABASE_URL` uses `iok_app`. The pre-deploy
   migration command alone uses `iok_owner` (its own variable, kept out of the API service).
5. **Verify on staging.**
   - Run the full API integration suite against it.
   - Run the backup rehearsal: its guard probes must be refused for `iok_app`.
   - `ALTER TABLE audit_events DISABLE TRIGGER ALL` must fail as `iok_app`.
   - `prisma migrate status` as `iok_owner` reports up to date.
6. **Production.** Repeat during a maintenance window, after a fresh backup; record it in the
   deployment checklist (`DEPLOYMENT.md` D-14).
7. **Rollback.** Point `DATABASE_URL` back at the previous owner role; the grants are additive and
   can stay.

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
