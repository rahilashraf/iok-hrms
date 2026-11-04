# IOK-HRMS — Phase 1 Acceptance Report

Status: **release candidate prepared for review (Phase 1, Batch 10).** It is not deployed and
not approved for production. Final Phase 1 approval, deployment and Phase 2 are separate
decisions for IOK.

Status values:

| Status               | Meaning                                                  |
| -------------------- | -------------------------------------------------------- |
| **PASS**             | Verified in this release                                 |
| **FAIL**             | Verified and not met                                     |
| **BLOCKED**          | Cannot be verified without something not authorized here |
| **DEFERRED**         | Out of Phase 1 by an approved decision                   |
| **NOT YET VERIFIED** | Can be verified only on an authorized deployment         |

**No item that needs live infrastructure is marked PASS.**

## 1. Phase 1 acceptance criteria

From [`IMPLEMENTATION-PLAN.md`](IMPLEMENTATION-PLAN.md), the Phase 1 gate is: securely log in,
manage accounts and permissions, no payroll leakage, all validation green.

| Criterion                                                                                | Status               | Evidence                                                                                            |
| ---------------------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| Secure sign-in (password, Google Authenticator MFA for privileged roles, sessions, CSRF) | PASS                 | §3, §10                                                                                             |
| Manage accounts and permissions (users, invitations, roles, grants, resets, audit)       | PASS                 | §3, §4, §5                                                                                          |
| No payroll leakage                                                                       | PASS (Phase 1 scope) | §4: Payroll Staff is least-privilege; no payroll endpoints exist; reserved permissions open nothing |
| All validation green (CI)                                                                | PASS                 | §15 of the PR; CI on the final commit                                                               |
| Deployed and verified on Railway                                                         | NOT YET VERIFIED     | §13                                                                                                 |

## 2. Requirement coverage

The full matrix is in [`PHASE-1-READINESS.md`](PHASE-1-READINESS.md#1-requirement-coverage-matrix),
updated for Batch 10. Every Phase 1 requirement is implemented and tested, except those
DEFERRED by decision (§11).

## 3. Authentication and MFA results

| Check                                                                                               | Status | Evidence                                                               |
| --------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------- |
| Bootstrap → activation → MFA enrollment → recovery codes → second Owner → Employee (fresh database) | PASS   | `first-run.int-spec.ts` (6 tests)                                      |
| Employee password-only sign-in and sign-out                                                         | PASS   | `auth.e2e.ts`                                                          |
| Google Authenticator enrollment (real QR code and key), verification, attempts remaining            | PASS   | `auth.e2e.ts`, `mfa-login.int-spec.ts`                                 |
| Recovery-code sign-in, single use, concurrent redemption                                            | PASS   | `auth.e2e.ts`, `mfa-concurrency.int-spec.ts`                           |
| Invalid, expired and replayed challenges; a pending challenge grants nothing                        | PASS   | `phase1.e2e.ts`, `mfa-login.int-spec.ts`                               |
| Session expiry (idle and absolute), revocation, sign-out                                            | PASS   | `phase1.e2e.ts`, `auth-sessions.int-spec.ts`                           |
| Password change; administrator reset (old password fails, sessions revoked, MFA kept)               | PASS   | `phase1.e2e.ts`, `admin.e2e.ts`, `identity-password-reset.int-spec.ts` |
| Progressive temporary lockout, expiry, concurrency; per-IP and per-account limits                   | PASS   | `auth-bruteforce.int-spec.ts`, `client-ip.int-spec.ts`                 |
| Role change makes MFA required                                                                      | PASS   | `auth.e2e.ts`                                                          |

## 4. Authorization verification

| Check                                                                     | Status | Evidence                                                            |
| ------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------- |
| Admin cannot administer an Owner or Payroll Staff                         | PASS   | `users-administration.int-spec.ts`, `admin.e2e.ts`, `phase1.e2e.ts` |
| No self-grants; only Owners grant Owner                                   | PASS   | `access-administration.int-spec.ts`, `phase1.e2e.ts`                |
| Built-in roles immutable; non-delegable permissions only in OWNER         | PASS   | DB triggers + int-specs; `phase1.e2e.ts`                            |
| Last active Owner protected (API, concurrency, database trigger)          | PASS   | `access-concurrency.int-spec.ts`, `first-run.int-spec.ts`           |
| Deactivated users refused at once; reactivation restores no roles         | PASS   | `phase1.e2e.ts`, int-specs                                          |
| Future-dated and revoked grants confer nothing; multiple and custom roles | PASS   | `audit-log.int-spec.ts`, `access-enforcement.int-spec.ts`           |
| Reserved permissions cannot guard any route                               | PASS   | `route-protection.int-spec.ts`                                      |
| Direct API calls refused independently of the UI                          | PASS   | `phase1.e2e.ts`, `first-run.int-spec.ts`                            |

## 5. Audit log verification

| Check                                                                                                        | Status | Evidence                                 |
| ------------------------------------------------------------------------------------------------------------ | ------ | ---------------------------------------- |
| `audit.read` only: Owners yes, Admin, Payroll Staff and Employee no; custom Auditor role granted and revoked | PASS   | `audit-log.int-spec.ts`, `phase1.e2e.ts` |
| Read-only; append-only table (UPDATE, DELETE and TRUNCATE rejected), including after restore                 | PASS   | `audit.int-spec.ts`, backup rehearsal    |
| Keyset pagination, newest first, deterministic; bounded; strict validation                                   | PASS   | `audit-log.int-spec.ts`                  |
| No secrets, full IPs or user agents; redacted on read                                                        | PASS   | `audit-log.int-spec.ts`                  |
| Every audited action catalogued for the viewer                                                               | PASS   | `audit-actions.spec.ts`                  |

## 6. Frontend and accessibility results

| Check                                                                                                         | Status                         | Evidence                                                            |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------- |
| Automated WCAG 2.0/2.1/2.2 A+AA (axe-core 4.14) on every Phase 1 page and dialog, desktop 1440 and mobile 390 | PASS: 0 violations after fixes | `a11y.e2e.ts`                                                       |
| Reflow at 320 CSS px (WCAG 1.4.10) on key pages                                                               | PASS                           | `a11y.e2e.ts`                                                       |
| Keyboard: sign-in, dialogs (focus trap, Escape, focus return), drawer, menus                                  | PASS                           | `auth.e2e.ts`, `admin.e2e.ts`, `shell.e2e.ts`                       |
| Responsive layouts and visual review (1440, 768, 390)                                                         | PASS                           | `docs/screenshots/phase-1/batch-7` to `batch-10`                    |
| Screen-reader pass (VoiceOver or NVDA)                                                                        | **NOT YET VERIFIED**           | No screen reader was used in this work. See the manual checks below |

Fixed in Batch 10, found by axe:

- **Brand mark.** It used `aria-label` on a plain `<span>`, which ARIA does not allow (serious;
  every page). It now has `role="img"` and the name "IOK HRMS, Institute of Knowledge".
- **Secondary text contrast.** The `ink-subtle` token was 4.27–4.62:1, below the AA minimum of
  4.5:1 (serious). It was darkened to `#5d6876`, which gives 5.24–5.66:1. This affected the
  footer, the dashboard's phase labels and the reserved-permission list.

### Manual accessibility checks

To be done by a person, on a device, before go-live:

- **VoiceOver (macOS/iOS) or NVDA (Windows).** Sign in, enroll Google Authenticator, verify,
  then the Users list and details, a dialog, and the Audit log with its details.
- **Confirm:**
  - headings and landmarks are announced;
  - errors are announced (`role="alert"`);
  - dialog titles are read when a dialog opens;
  - the QR code has a text alternative, and the setup key is readable;
  - status badges are read with their text.

## 7. Performance findings

[`perf/phase-1-batch-10.md`](perf/phase-1-batch-10.md) holds the raw table and query plans.

**Setup.**

- **Environment:** one Linux development machine (4 vCPU, 16 GiB), PostgreSQL 16, production
  builds.
- **What was timed:** the browser path (through the web forwarder). The figures are p50/p95 in
  ms at about 6,000 accounts and 100,000 audit events.

| Operation                                                     | p50                   | p95                   |
| ------------------------------------------------------------- | --------------------- | --------------------- |
| Password sign-in (Argon2id)                                   | 22.0                  | 25.2                  |
| MFA password step (202) / code check                          | 21.0 / 9.6            | 23.2 / 11.1           |
| Session lookup (`/auth/me`)                                   | 4.9                   | 5.3                   |
| Users page 1 / last page (100) / search                       | 12.2 / 12.4 / 16.9    | 12.4 / 14.2 / 18.4    |
| Roles / permission catalogue                                  | 6.5 / 5.7             | 13.3 / 6.4            |
| Audit first page / page 21 by cursor / filtered               | 7.5 / 8.2 / 7.9       | 8.2 / 9.5 / 9.2       |
| Pages until content: dashboard / users / audit / user details | 140 / 242 / 193 / 175 | 424 / 252 / 242 / 233 |

**Findings.**

- **Audit queries** use the `occurred_at` index (execution under 0.12 ms at 100k rows). Deep
  keyset pages cost the same as the first page.
- **The user directory** sorts the whole `users` table (2 ms at 6k rows; linear). That is
  acceptable at IOK's expected scale. An expression index on `lower(display_name)` would help
  at roughly 100k accounts. No change was made, because the evidence does not justify it.
- **No N+1 queries:** the directory and the audit log each resolve names in one extra query.
  Every list is bounded (100 per page maximum; audit has no count).
- **Limitations.** This is a smoke test on one machine with a single client, not a load or
  capacity test. Production latency adds network hops.

## 8. Database migration results

| Check                                                                   | Status            | Evidence                                                      |
| ----------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------- |
| All 8 migrations apply in order to an empty database (`migrate deploy`) | PASS              | `migrations.int-spec.ts`, `first-run.int-spec.ts`, CI         |
| No drift between migrations and `schema.prisma`                         | PASS              | `db:drift` (CI and local), rehearsal on the restored database |
| Permission catalogue in the database equals `@iok/contracts`            | PASS              | `access-catalogue.int-spec.ts`                                |
| Constraints and triggers intact after a restore                         | PASS              | Backup rehearsal fingerprint                                  |
| No destructive data changes (only `audit.read` → ACTIVE)                | PASS              | Migration review                                              |
| Production uses `migrate deploy` only                                   | PASS (documented) | [`DEPLOYMENT.md`](DEPLOYMENT.md#4-migrations)                 |
| Migrations on the managed production database                           | NOT YET VERIFIED  | Deployment checklist D-9                                      |

## 9. Backup and restore

| Check                                                   | Status           | Evidence                                                    |
| ------------------------------------------------------- | ---------------- | ----------------------------------------------------------- |
| Local rehearsal (`scripts/backup-restore-rehearsal.sh`) | PASS             | See below                                                   |
| Encrypted off-site backups, retention, access control   | NOT YET VERIFIED | Operator setup ([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)) |
| Restore drill on the deployment                         | NOT YET VERIFIED | Checklist D-10                                              |
| Recovery objectives (RPO, RTO)                          | BLOCKED          | IOK approval needed                                         |

Local rehearsal on synthetic data:

- **Data:** 6,026 accounts, 100,212 audit events, 26 grants, 25 TOTP credentials and 250
  recovery codes. Eight migrations, 62 constraints and 14 triggers.
- **Timings:** a 5.4 MB custom-format dump in 456 ms; restored in 832 ms.
- **Fingerprint identical:** row counts, catalogue checksum, role-permission and grant
  checksums, constraints and trigger names.
- **After restore:** the audit log still rejects UPDATE and DELETE, there is no drift, and
  migration status is up to date.
- **Guard:** the script refuses non-local and non-`_test` databases.

## 10. Security findings by severity

### Found and fixed in Batch 10

| #     | Severity                | Finding                                                                                                                                                                                              | Fix                                                                                                                                           | Tests                                                     |
| ----- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| B10-1 | Medium                  | **HSTS never reached browsers.** The API sets it, but the web forwarder's response allowlist drops it, and the public web app did not set its own.                                                   | The web app sends `Strict-Transport-Security: max-age=31536000` in production. `includeSubDomains` and `preload` await IOK's domain decision. | Checked on a production build (`curl -I`); deployment D-3 |
| B10-2 | Medium                  | **Production could start with settings known to undermine protections:** `TRUST_PROXY_HOPS` other than 1 (spoofing or a shared bucket), the rate limiter disabled, or a published synthetic MFA key. | The API refuses all three at startup with actionable messages, and never echoes values.                                                       | `app-config.spec.ts`                                      |
| B10-3 | Medium                  | **Malformed forwarded values were used as-is** for the rate-limit key and request IP. Reachable only if something other than the web forwarder talks to the private API.                             | `clientIp()`: a valid IP literal or the socket peer.                                                                                          | `ip.spec.ts`, `client-ip.int-spec.ts`                     |
| B10-4 | Low                     | **The web server validated its settings only per request**, and silently defaulted in production.                                                                                                    | Startup check (`instrumentation.ts`): production requires explicit `API_INTERNAL_URL` and `WEB_TRUSTED_PROXY_HOPS`.                           | `config.spec.ts`; manual start without them is refused    |
| B10-5 | Serious (accessibility) | `aria-label` on a generic element; text contrast 4.27–4.62:1.                                                                                                                                        | See §6.                                                                                                                                       | `a11y.e2e.ts`                                             |

### Fixed in Batch 9 (for completeness)

- **High:** a client-controlled `X-Forwarded-For` crossed the trust boundary.
- **Medium:** a flaky Argon2 timing test (replaced).
- **Low:** reserved permissions could be used on routes; now prevented by a test.

Details: [`PHASE-1-READINESS.md`](PHASE-1-READINESS.md#7-security-verification-results).

### Reviewed with no defect found

- **Credentials:** Argon2id at OWASP parameters, with dummy work for unknown accounts; no
  password or hash in any response.
- **Sessions:** 256-bit tokens stored hashed, `__Host-` Secure HttpOnly SameSite=Lax cookies,
  idle and absolute expiry, revocation on reset and deactivation.
- **TOTP:** secrets AES-256-GCM encrypted, single use per step under a row lock.
- **Recovery codes:** hashed, single use, consumed in the session transaction.
- **CSRF and Origin:** session-bound CSRF plus Origin and Fetch-Metadata checks through the
  proxy.
- **Proxy:** allowlists, `no-store`, 1 MB limit, fixed destination.
- **Authorization and delegation**, and **invitation and reset links** (hashed, single use,
  fragment-only, never logged).
- **Database:** constraints and triggers, and concurrency (the `*-concurrency.int-spec.ts`
  files).

### Open risks (none Critical or High)

| #   | Severity | Risk                                                                                                                                                        | Mitigation                                                                     |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| R-1 | Medium   | Railway's edge behaviour (appends the client IP; the only way in) is unverified                                                                             | Run with `WEB_TRUSTED_PROXY_HOPS=0` until D-4 and D-5 pass                     |
| R-2 | Medium   | With `WEB_TRUSTED_PROXY_HOPS=0`, all clients share one per-IP bucket: one client could exhaust the sign-in limit for everyone (inconvenience, not a bypass) | Verify D-4, then set 1                                                         |
| R-3 | Low      | Rate limits are in memory, per instance                                                                                                                     | Single API instance (approved assumption); a shared store is a future decision |
| R-4 | Low      | `GET /invitations` is capped at 200 rows with no pagination                                                                                                 | Paginate when volume requires                                                  |
| R-5 | Low      | Audit reads are not themselves audited                                                                                                                      | Decide with Phase 9 reporting                                                  |
| R-6 | Low      | No in-app recovery if every Owner loses their authenticator and codes                                                                                       | Two or more Owners, codes in a safe; emergency procedure deferred (Q4)         |

## 11. Known limitations

These are deferred by decision.

- **Phase 2 and later:** workforce, scheduling, attendance and kiosks, volunteers, payroll and
  QuickBooks, leave, and reports.
- **Settings:** system settings.
- **Email:** self-service email flows and verified email change.
- **Emergency Owner recovery.**
- **Audit:** export and retention.
- **Brand:** the official IOK logo, not yet supplied (placeholder, Q8).
- **Self-service account page:** none in the UI yet; the API supports it.
- **Language:** English only (Q13).

## 12. Items verified locally

Everything in §3–§9 marked PASS: the suites run on every commit in CI, and the rehearsals ran
locally:

- the full automated suites;
- the axe audit;
- the first-run rehearsal;
- the backup and restore rehearsal;
- the performance smoke test;
- production-build header and startup checks.

## 13. Items requiring live infrastructure

From [`PHASE-1-READINESS.md`](PHASE-1-READINESS.md#12-items-requiring-final-batch-10-verification),
each classified:

| #   | Item                                                             | Classification                                       | Status                                                                                 |
| --- | ---------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | `__Host-` cookie attributes over https on the web domain         | Automated tests (production config) + **production** | Attributes PASS in `auth-login.int-spec.ts`; on the domain NOT YET VERIFIED (D-2)      |
| 2   | Edge appends the real client IP                                  | **Staging or production**                            | NOT YET VERIFIED (D-4)                                                                 |
| 3   | A forged header does not change the recorded IP                  | Automated (local) + **production**                   | Local PASS (`phase1.e2e.ts`, `client-ip.int-spec.ts`); deployed NOT YET VERIFIED (D-8) |
| 4   | Web reachable only through the edge                              | **Production**                                       | NOT YET VERIFIED (D-5)                                                                 |
| 5   | API unreachable from the internet                                | **Production**                                       | NOT YET VERIFIED (D-6)                                                                 |
| 6   | HSTS, CSP and `no-store` on the deployed domain                  | Local + **production**                               | Local PASS (production build); deployed NOT YET VERIFIED (D-3)                         |
| 7   | CSRF and Origin with production origins                          | Automated + **production**                           | Automated PASS (`proxy.e2e.ts`); deployed NOT YET VERIFIED (D-7)                       |
| 8   | Migrations on a fresh managed database; backup and restore drill | Local rehearsal + **production**                     | Local PASS; deployed NOT YET VERIFIED (D-9, D-10)                                      |
| 9   | First and second Owner, first invitation                         | Automated (fresh DB) + **production**                | Automated PASS (`first-run.int-spec.ts`); deployed NOT YET VERIFIED (D-11)             |
| 10  | Axe pass; screen-reader check                                    | Automated + **manual**                               | Axe PASS; screen reader NOT YET VERIFIED (D-12)                                        |
| 11  | Load smoke test under realistic volume                           | Local + **staging**                                  | Local PASS (§7); staging NOT YET VERIFIED                                              |

## 14. Deployment prerequisites

See [`DEPLOYMENT.md`](DEPLOYMENT.md) (runbook and checklist D-1 to D-12),
[`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md) and [`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md).
Before deploying, IOK must decide or provide:

- the web domain;
- the backup storage, the key escrow, and the recovery objectives;
- the HSTS `includeSubDomains` policy;
- the named operators for the first run;
- the official logo (optional for launch, Q8).

## 15. Final reviewer checklist

- [ ] CI is green on the final PR commit (all jobs).
- [ ] Security findings (§10) reviewed; no open Critical or High.
- [ ] Screenshots reviewed (`docs/screenshots/phase-1/batch-10` and earlier batches).
- [ ] The accessibility fixes look right; manual screen-reader checks scheduled.
- [ ] Runbooks approved: [`DEPLOYMENT.md`](DEPLOYMENT.md), [`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md), [`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md).
- [ ] Decisions to take: domain, HSTS scope, RPO and RTO, backup storage, key escrow, operators.
- [ ] Deployment authorized separately, then checklist D-1 to D-12 executed and recorded.
- [ ] Final Phase 1 approval given separately; Phase 2 authorized separately.
