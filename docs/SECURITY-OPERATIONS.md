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
