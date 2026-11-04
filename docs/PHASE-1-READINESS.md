# IOK-HRMS — Phase 1 Readiness Report

Status: prepared in Phase 1 / Batch 9 (2026-11-04); updated in Batch 10 (final hardening and
release readiness). The Batch 10 results, with PASS / NOT YET VERIFIED status for every item,
are in [`PHASE-1-ACCEPTANCE.md`](PHASE-1-ACCEPTANCE.md). The runbooks are
[`DEPLOYMENT.md`](DEPLOYMENT.md), [`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md) and
[`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md).

**Verdict.** Phase 1 functionality is implemented and tested end to end, but it is **not yet
production-ready**. The remaining work is deployment verification (Batch 10). The checks
that can only be made on Railway are listed in [§12](#12-items-requiring-final-batch-10-verification).
Passing tests do not replace them.

Severity scale used below:

- **Critical:** exploitable now, or data loss.
- **High:** realistic security impact under a documented configuration.
- **Medium:** limited impact, or impact only under a likely misconfiguration.
- **Low:** hardening or usability.
- **Info:** observation only.

## 1. Requirement coverage matrix

Sources: the Phase 1 plan in [`IMPLEMENTATION-PLAN.md`](IMPLEMENTATION-PLAN.md) and the
decisions in [`DECISIONS.md`](DECISIONS.md).

Test abbreviations: **U** unit, **I** PostgreSQL integration, **E** Playwright against the
real API.

| Requirement                                                                                                                   | Implementation                                                                                         | Tests                                                                       | Status                       |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------- |
| pnpm workspace, NestJS API, Next.js web, PostgreSQL/Prisma, CI                                                                | Batches 1, 7                                                                                           | CI on every PR                                                              | Done                         |
| Migrations, drift check, guarded test database                                                                                | Batches 1–2, 9                                                                                         | `migrations.int-spec`, `db:drift` in CI                                     | Done                         |
| Append-only audit trail                                                                                                       | Batch 2; triggers reject UPDATE, DELETE and TRUNCATE                                                   | `audit.int-spec`                                                            | Done                         |
| Standard errors (RFC 9457), correlation IDs, validation                                                                       | Batch 2                                                                                                | `http-errors`, `validation`, `correlation-logging` int-specs                | Done                         |
| Password sign-in, Argon2id, progressive temporary lockout                                                                     | Batch 3                                                                                                | `auth-login`, `auth-bruteforce`, `auth-concurrency`; E                      | Done                         |
| Server-side sessions; idle 30 min and absolute 12 h (Q6); CSRF; Origin and Fetch-Metadata checks                              | Batch 3                                                                                                | `auth-sessions`, `security`; E (expiry, revocation, CSRF through the proxy) | Done                         |
| Roles, permissions, scoped grants (ORGANIZATION and SELF only, Q7)                                                            | Batch 4                                                                                                | `access-*` int-specs, `route-protection`; U                                 | Done                         |
| Only Owners define roles (Q3); built-in roles immutable; last active Owner protected (Q4)                                     | Batch 4, DB triggers                                                                                   | `access-administration`, `access-concurrency`; E                            | Done                         |
| Invitations, activation, administrator password reset (Q1, Q10), Owner bootstrap (Q5)                                         | Batch 5                                                                                                | `identity-*` int-specs; E                                                   | Done                         |
| User administration: directory, lifecycle, sessions                                                                           | Batch 6                                                                                                | `users-*` int-specs; E                                                      | Done                         |
| TOTP MFA required for Owner, Admin and Payroll Staff (Q2); recovery codes; administrative MFA reset with separation of duties | Batch 6b                                                                                               | `mfa-login`, `mfa-concurrency`; E                                           | Done                         |
| Login page, shell, dashboard placeholder, IOK branding (placeholder, Q8)                                                      | Batch 7                                                                                                | E (20 tests); screenshots                                                   | Done (official logo pending) |
| Users and Roles management UI                                                                                                 | Batch 8                                                                                                | E (16 tests); screenshots                                                   | Done                         |
| **Read-only, permission-controlled audit-log interface (Q11)**                                                                | **Batch 9:** `GET /audit/events` and `/audit`                                                          | `audit-log.int-spec` (10), E (3), U                                         | **Done**                     |
| "No payroll leakage" (gate)                                                                                                   | Payroll Staff is least-privilege; no payroll endpoints exist yet; Admin lacks compensation permissions | U (catalogue), E (reserved modules `404`)                                   | Done for Phase 1             |
| Emergency Owner recovery (Q4)                                                                                                 | Deferred by decision                                                                                   | —                                                                           | Deferred                     |
| Self-service email flows                                                                                                      | Deferred until an email provider exists (Q1, Q10)                                                      | —                                                                           | Deferred                     |
| Railway deployment and verification (Q9)                                                                                      | Documented only                                                                                        | —                                                                           | **Batch 10**                 |

Missing acceptance tests found in this review were added in Batch 9:

- an expired MFA challenge in the browser;
- idle session expiry through the app;
- password change end to end;
- a forged forwarding header;
- direct-API refusals independent of the UI;
- multi-role deactivation;
- reserved permissions never guarding a route.

## 2. Authentication and MFA readiness

| Area                                                                                             | Evidence                                                                          | Result |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------ |
| Bootstrap → activation → first sign-in                                                           | `identity-bootstrap.int-spec` (scratch databases); E activation and links         | Pass   |
| Employee password-only sign-in and sign-out                                                      | E `auth.e2e`                                                                      | Pass   |
| Privileged enrollment with Google Authenticator: real QR code and key, recovery codes shown once | E `auth.e2e`; screenshots in batch 7                                              | Pass   |
| TOTP verification; attempts remaining; replay rejection                                          | E; `mfa-login`, `mfa-concurrency` int-specs                                       | Pass   |
| Recovery-code sign-in, single use                                                                | E; int-specs                                                                      | Pass   |
| Invalid and expired challenges                                                                   | E `phase1.e2e` (expired in the database → "step expired"; no cookie)              | Pass   |
| A pending challenge never grants access                                                          | E: no session cookie, and `GET /api/v1/users` returns `401` with only a challenge | Pass   |
| Session expiry and revocation                                                                    | E (idle expiry `401` and redirect; administrator revocation `401`)                | Pass   |
| Password change and administrator reset                                                          | E (old password refused, new works; reset dialog states real consequences)        | Pass   |
| Deactivation and reactivation                                                                    | E: `401` immediately; no roles restored (DB check)                                | Pass   |
| Role change requires MFA                                                                         | E: a password-only session made privileged is blocked until MFA                   | Pass   |
| Google Authenticator as the only named app                                                       | Batch 7 decision; unchanged                                                       | Pass   |

## 3. Account administration readiness

All Batch 8 workflows were verified against the real API in `admin.e2e.ts` (16 tests):

- directory filtering, sorting and pagination;
- display-name edits with a real `409` stale-version conflict;
- invitations: create, reissue, revoke, duplicate and existing-account `409`, and the
  one-time link that is not stored anywhere;
- custom roles: create, edit and deactivate;
- grants: assign and revoke, with history;
- administrative session revocation;
- password reset;
- MFA reset and the separation-of-duties refusal.

Each sensitive operation requires the reason the API expects, and is audited. The audit log
now shows those events. `phase1.e2e` finds a real edit in the viewer by its request
reference. The status messages in the UI match backend behaviour; the Batch 8 correction to
the reset dialog was verified against the database.

## 4. Role and permission enforcement

| Scenario                                                   | Evidence                                                                                                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin cannot administer an Owner or Payroll Staff          | `users-administration.int-spec`; E (UI refusal and direct API `403`)                                                                                                                     |
| Nobody grants themselves anything; only Owners grant Owner | `access-administration.int-spec`; E direct API                                                                                                                                           |
| Built-in roles immutable                                   | DB trigger, int-spec; E direct API                                                                                                                                                       |
| Last active Owner cannot be removed (also concurrently)    | `access-concurrency.int-spec`; DB trigger                                                                                                                                                |
| Reactivation restores no roles                             | int-spec; E (DB count of unrevoked grants is 0)                                                                                                                                          |
| Deactivated users refused immediately                      | int-spec; E (`401` on every route)                                                                                                                                                       |
| Future-dated and revoked grants confer nothing             | int-specs; `audit-log.int-spec` (future and revoked `audit.read`)                                                                                                                        |
| Multiple roles and custom roles                            | int-specs; E (Admin with a custom Auditor role gains, then loses, audit access)                                                                                                          |
| Non-delegable permissions only in OWNER                    | DB trigger; editor disables them; int-spec                                                                                                                                               |
| Direct API calls fail independently of navigation          | E `phase1.e2e`                                                                                                                                                                           |
| Without `audit.read` there are no audit events             | int-spec (Admin, Payroll Staff, Employee, Admin+Employee); E                                                                                                                             |
| Reserved permissions open nothing                          | **New:** `route-protection.int-spec` fails if any route requires a non-ACTIVE permission (the authorization service itself ignores status); reserved modules have no endpoints (E `404`) |

## 5. Audit logging and audit viewer

- **API.** `GET /api/v1/audit/events` ([`AUDIT-LOG.md`](AUDIT-LOG.md)).
  - Access: `audit.read` organisation-wide. Owners hold it; Admins do not (Q3); custom roles
    may include it.
  - Pagination: keyset, newest first, `id` as tie-breaker, at most 100 per page.
  - Bounds: no total count, no export.
  - Validation: a strict query; tampered cursors are rejected.
  - Content: no full IPs or user agents; reasons and details are re-redacted.
- **Permission activation.** `audit.read` was activated from RESERVED by a migration, through
  the established catalogue process. The catalogue integration test confirms the database
  matches the contracts.
- **Viewer.** `/audit` filters by area, event, outcome, dates, request reference, actor and
  subject. It has a details dialog, loads older pages, uses Toronto time, is responsive, and
  is strictly read-only.
- **Read effects.** Reading writes nothing. A test checks that the row count and an existing
  row are unchanged after reads.

## 6. Integration test coverage

| Suite                                  | Count (Batch 9 final)                 |
| -------------------------------------- | ------------------------------------- |
| Contract unit tests                    | 60                                    |
| API unit tests                         | 385                                   |
| Web unit tests                         | 59                                    |
| PostgreSQL integration tests           | 357 (27 files)                        |
| Playwright, real API and disposable DB | 45: 20 Batch 7, 16 Batch 8, 9 Batch 9 |

All suites pass locally on a clean database. CI runs the same suites on every PR. No test
uses mocked success responses in place of the API. The web unit tests stub `fetch` only to
test the client and forwarder in isolation; each such case also has an end-to-end test.

## 7. Security verification results

### Defects found and fixed in Batch 9

| #   | Severity                  | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Fix and test                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-1 | **High**                  | **Client-controlled `X-Forwarded-For` crossed the trust boundary.** The web forwarder relayed the browser's `X-Forwarded-For`. Next.js keeps a client-supplied value, so the header is attacker-controlled. The Railway guide told operators to set the API's `TRUST_PROXY_HOPS` to "the number of proxies in front of the API", which is 2 (edge and web). With 2, the API takes the second-from-right entry, which the client wrote. Impact: per-IP rate limits (login, link endpoints, global) could be bypassed by rotating forged addresses (per-account lockout still applied), and forged IPs would enter audit and session records. | The forwarder no longer relays the header. It forwards one validated address: the entry appended by `WEB_TRUSTED_PROXY_HOPS` trusted proxies (Railway 1, local 0 = none). The API trusts exactly one hop (`TRUST_PROXY_HOPS=1`). Docs are corrected. Unit tests cover `clientAddress()` and the forwarder; an E test proves a forged header is not recorded as the client IP. |
| S-2 | Medium (test reliability) | **The Argon2 dummy-path timing test was flaky:** about 1 failure in 40 idle runs, because it compared single wall-clock samples.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Replaced by structural checks (detail below). Mutation-tested: skipping the dummy work, or using weaker parameters, fails the suite. 40/40 consecutive passes.                                                                                                                                                                                                                |
| S-3 | Low                       | **Reserved permissions were inert only by convention:** the authorization service does not check status.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A route-protection test now fails if any route requires a RESERVED permission.                                                                                                                                                                                                                                                                                                |

What the S-2 replacement test proves:

- `verifyDummy()` calls the real `verify()` with an Argon2id hash whose parameters equal
  production (`m=19456, t=2, p=1, 32-byte`);
- the dummy hash is created once and reused;
- the verification fails;
- a fixed 1 ms floor confirms the work is not skipped. There is no comparison between noisy
  samples.

### Reviewed with no defect found

- **Hashing and lockout.** Argon2id at OWASP parameters; progressive temporary lockout with no
  permanent lock; dummy work for unknown accounts.
- **Session tokens.** 256-bit tokens stored as SHA-256 hashes; HttpOnly cookie, SameSite=Lax,
  `__Host-` prefix and Secure in production; no token in any response body.
- **TOTP.** Secrets are AES-256-GCM encrypted with an environment key. Each step is accepted
  once (row lock). Recovery codes are hashed, single-use and consumed in the session
  transaction.
- **Redaction.** Secrets are redacted in logs and audit (int-specs). Audit reads re-redact.
- **CSRF and origin.** CSRF is session-bound. Origin and Fetch-Metadata checks run on the API.
  E tests confirm through the proxy: a missing token and a cross-site Origin both get `403`.
- **Proxy.** Fixed destination, validated paths, header allowlists, a 1 MB body limit, `405`
  for other methods, `503` without the internal address, and `no-store` on all API responses.
  Pages carry a nonce CSP and `no-store`.
- **Browser storage.** Only the sidebar preference. No console logging in the web source.
  One-time links are shown once, never stored, and masked in screenshots.
- **Privilege escalation.** See §4. Concurrency races are covered by the `*-concurrency`
  int-specs.
- **Query validation.** Strict zod schemas on every query and body. Unknown parameters are
  rejected.

## 8. Frontend accessibility and responsiveness

- **Layouts.** Checked at 1440, 768 and 390 px for every page; screenshots are in
  `docs/screenshots/phase-1/batch-7`, `batch-8` and `batch-9`, all inspected. Tables become
  stacked cards below the breakpoint. There is no horizontal overflow at 390 px (E).
- **Keyboard.** Every flow works by keyboard. Dialogs use the native `<dialog>`: focus is
  trapped, Escape closes them, and focus returns to the opener (E). The mobile drawer traps
  focus. A skip link is present.
- **Forms.** Labels and hints are tied with `aria-describedby`. Errors use `aria-invalid` and
  alerts with `role="alert"`.
- **Contrast.** Token colours are at least 4.5:1 for text.
- **Fixes in Batch 9.**
  - The audit log on mobile folds its filters behind a toggle.
  - Subjects read as "Session …3d2994" rather than an identical-looking ID prefix.
  - "Not signed in" replaces an internal actor label.
- **Not yet done.** No automated axe audit and no screen-reader walkthrough on real devices.
  Recommended for Batch 10 (§12).

## 9. Open defects and risks

| #   | Severity | Item                                                                                                                                                                                                       | Plan                                                                                    |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| R-1 | Medium   | Railway's edge is assumed to **append** the real client address and to be the only way to reach the web service. If either is false, S-1's protection depends on `WEB_TRUSTED_PROXY_HOPS=0`.               | Verify in Batch 10.                                                                     |
| R-2 | Medium   | With `WEB_TRUSTED_PROXY_HOPS=0` (or a misconfiguration), every client shares one per-IP bucket at the API. One client could exhaust the per-IP login limit for everyone (denial of service, not a bypass). | Configure 1 on Railway; verify.                                                         |
| R-3 | Low      | Rate limits are in memory, per instance; several instances multiply the limits.                                                                                                                            | Keep one API instance in Phase 1, or add a shared store when scaling (decision needed). |
| R-4 | Low      | `GET /invitations` returns at most 200 rows (newest first) with no pagination. Older invitations become invisible in the UI past 200.                                                                      | Add pagination when volume warrants it (later batch).                                   |
| R-5 | Low      | Audit reads are not themselves audited.                                                                                                                                                                    | Decide with Phase 9 reporting.                                                          |
| R-6 | Low      | Account control (for example Admin and Payroll Staff) is known only when an action is attempted; the UI shows the API's refusal.                                                                           | Optional capabilities field (later).                                                    |
| R-7 | Low      | There is no self-service page for one's own sessions or password change (the API supports both).                                                                                                           | Later batch or Phase 8 self-service.                                                    |
| R-8 | Info     | Date filters in the audit viewer use the browser's time zone for day boundaries; displayed times are Toronto time.                                                                                         | Acceptable for IOK (Toronto); revisit if needed.                                        |
| R-9 | Info     | The brand is a placeholder; the official IOK logo has not been supplied.                                                                                                                                   | Replace when assets arrive (Q8).                                                        |

No Critical or High defect remains open.

## 10. Explicitly deferred features

- **Phase 2 and later:**
  - workforce, organization, departments and programs (and their scopes);
  - scheduling, attendance and kiosks;
  - volunteers;
  - compensation and payroll, and QuickBooks;
  - leave;
  - operational reporting.
- **Settings:** system settings stay disabled (`settings.*` reserved).
- **Email flows:** self-service email delivery and forgot-password; an email provider is
  needed (Q1, Q10).
- **Email changes:** verified email change ([`USER-ADMINISTRATION.md`](USER-ADMINISTRATION.md)).
- **Owner recovery:** emergency recovery for a sole Owner without an authenticator (Q4,
  [`MFA.md`](MFA.md)).
- **Audit log:** retention, archiving and export.

## 11. Production deployment prerequisites

1. **Two services.**
   - `api`: private network only, `HOST=::`, no public domain.
   - `web`: the public domain.
   - See [`FRONTEND.md`](FRONTEND.md#railway-configuration-documentation-only-not-deployed).
2. **API environment.**
   - `NODE_ENV=production`;
   - `DATABASE_URL` (managed PostgreSQL with backups);
   - `MFA_ENCRYPTION_KEY`: 32 random bytes, stored only in Railway variables;
   - `SESSION_COOKIE_SECURE=true`;
   - `ALLOWED_ORIGINS` and `APP_PUBLIC_URL` set to the https web origin;
   - `TRUST_PROXY_HOPS=1`;
   - `INVITATION_DELIVERY=manual`.
3. **Web environment.**
   - `API_INTERNAL_URL=http://api.railway.internal:<port>`;
   - `WEB_TRUSTED_PROXY_HOPS=0` at first, then `1` only after deployment check D-4 confirms the
     edge appends the client address ([`DEPLOYMENT.md`](DEPLOYMENT.md#8-deployment-verification-checklist-run-on-the-authorized-deployment));
   - `NEXT_TELEMETRY_DISABLED=1`.
   - Batch 10: both services now refuse to start on unsafe or missing production settings.
4. **Migrations.** `prisma migrate deploy` on release. Never `migrate dev` against production.
5. **First Owner.** `bootstrap-owner` CLI. The link goes to a private terminal or file. Then
   enroll Google Authenticator. Create a **second Owner** as soon as possible (Q4).
6. **Secrets.** None in Git (gitleaks runs in CI). Rotate any secret that has ever left
   Railway variables.

## 12. Items requiring final Batch 10 verification

1. **Cookies:** `__Host-iok_session` is set with Secure, HttpOnly, SameSite=Lax and Path=/
   over https, through the web domain.
2. **Edge header:** the Railway edge appends the real client IP as the last `X-Forwarded-For`
   entry.
3. **Rate limits:** a forged header from the internet does not change the address the API
   records (repeat the S-1 test against the deployment).
4. **Exposure:** the web service cannot be reached except through the edge.
5. **Private API:** the API is unreachable from the public internet; the health endpoints
   answer only on the private network.
6. **Headers:** HSTS and the CSP are present on the deployed domain. Pages and API responses
   are `no-store`.
7. **CSRF and origin:** with the production origin list. The E proxy test is repeated against
   the deployment.
8. **Database operations:** migrations apply cleanly to a fresh managed database. A backup and
   restore drill.
9. **Bootstrap:** the first Owner end to end on the deployment, then a second Owner, then the
   first invitation.
10. **Accessibility:** an automated axe pass, and a short screen-reader check (VoiceOver or
    NVDA) of sign-in, MFA, users and the audit log.
11. **Load:** a smoke test of sign-in and audit-log paging under realistic volume.

### Batch 10 classification

Every item above, classified as Batch 10 required. None is omitted. Status details:
[`PHASE-1-ACCEPTANCE.md` §13](PHASE-1-ACCEPTANCE.md#13-items-requiring-live-infrastructure).

| #   | Item                        | Local                  | Automated tests                                   | Staging | Production                  | Deferred | Batch 10 status                             |
| --- | --------------------------- | ---------------------- | ------------------------------------------------- | ------- | --------------------------- | -------- | ------------------------------------------- |
| 1   | Cookies                     | —                      | Yes (`auth-login.int-spec.ts`, production config) | —       | Yes (D-2)                   | —        | Automated PASS; production NOT YET VERIFIED |
| 2   | Edge header                 | —                      | —                                                 | Yes     | Yes (D-4)                   | —        | NOT YET VERIFIED                            |
| 3   | Rate limits / forged header | Yes                    | Yes (`client-ip.int-spec.ts`, `phase1.e2e.ts`)    | —       | Yes (D-8)                   | —        | Automated PASS; production NOT YET VERIFIED |
| 4   | Web exposure                | —                      | —                                                 | —       | Yes (D-5)                   | —        | NOT YET VERIFIED                            |
| 5   | Private API                 | —                      | —                                                 | —       | Yes (D-6)                   | —        | NOT YET VERIFIED                            |
| 6   | Headers                     | Yes (production build) | Yes (`proxy.e2e.ts`)                              | —       | Yes (D-3)                   | —        | Local PASS; production NOT YET VERIFIED     |
| 7   | CSRF and origin             | —                      | Yes (`proxy.e2e.ts`, int-specs)                   | —       | Yes (D-7)                   | —        | Automated PASS; production NOT YET VERIFIED |
| 8   | Database operations         | Yes (backup rehearsal) | Yes (`migrations.int-spec.ts`, drift)             | —       | Yes (D-9, D-10)             | —        | Local PASS; production NOT YET VERIFIED     |
| 9   | Bootstrap                   | —                      | Yes (`first-run.int-spec.ts`)                     | —       | Yes (D-11)                  | —        | Automated PASS; production NOT YET VERIFIED |
| 10  | Accessibility               | —                      | Yes (`a11y.e2e.ts`, axe)                          | —       | Manual screen reader (D-12) | —        | Axe PASS; screen reader NOT YET VERIFIED    |
| 11  | Load                        | Yes (`perf.ops.ts`)    | —                                                 | Yes     | —                           | —        | Local smoke PASS; staging NOT YET VERIFIED  |
