# IOK-HRMS — Web App (Phase 1, Batch 7)

The web app (`apps/web`) is the browser front end of IOK-HRMS: sign-in, multi-factor
authentication, one-time account links, and the authenticated application shell. It is a
Next.js 16 App Router app in TypeScript with Tailwind CSS 4. It talks to the NestJS API only
through a same-origin `/api/v1/*` forwarder. **The API is always authoritative.** Every page
guard and hidden menu item in the web app exists for usability only.

Batch 7 contains no user, role, audit or workforce screens. See
[Batch 8 integration points](#batch-8-integration-points).

## Folder structure

```
apps/web
├── src/
│   ├── proxy.ts                  Per-request CSP nonce + Cache-Control: no-store for pages
│   ├── app/
│   │   ├── layout.tsx            Root layout (font, tokens, metadata; all pages dynamic)
│   │   ├── (auth)/               Public pages: login, login/verify, login/recover,
│   │   │                         login/enroll, login/recovery-codes, activate, reset-password
│   │   ├── (app)/                Authenticated shell (layout guard) + dashboard
│   │   ├── api/v1/[...path]/     Same-origin forwarder to the private API
│   │   ├── error.tsx, not-found.tsx
│   │   └── globals.css           Design tokens (@theme)
│   ├── components/
│   │   ├── ui/                   Button, Field/PasswordField, Card, Alert, Spinner,
│   │   │                         EmptyState, StatusBadge, PageHeading
│   │   ├── auth/                 Sign-in, MFA, enrollment, recovery codes, one-time links
│   │   ├── shell/                AppShell, SidebarNav, AccountMenu
│   │   └── brand.tsx             Text placeholder brand (no logo yet)
│   └── lib/
│       ├── api-client.ts         Typed browser client (errors by code, CSRF, retry)
│       ├── challenge-store.tsx   In-memory sign-in state (React context only)
│       ├── fragment-token.ts     Reads and strips `#token=` from one-time links
│       ├── navigation.ts         Sidebar items + permission checks (UX only)
│       ├── format.ts             Time formatting (America/Toronto, en-CA)
│       └── server/               Server-only: config, forwarder, session lookup
├── e2e/                          Playwright: harness, fixtures, specs, screenshot capture
├── playwright.config.ts
└── vitest.config.ts
```

## Commands

Run all commands from the repository root unless stated otherwise.

| Command                              | What it does                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| `pnpm dev`                           | Builds contracts and the Prisma client, then runs API (3001) and web (3000) together |
| `pnpm dev:web`                       | Web only (`next dev` on 3000); expects the API on `API_INTERNAL_URL`                 |
| `pnpm --filter @iok/web build`       | Production build (`next build`)                                                      |
| `pnpm --filter @iok/web test`        | Frontend unit tests (Vitest)                                                         |
| `pnpm --filter @iok/web typecheck`   | TypeScript                                                                           |
| `pnpm test:e2e`                      | Builds API and web, then runs the Playwright suite against the real API              |
| `pnpm --filter @iok/web screenshots` | Re-captures `docs/screenshots/phase-1/batch-7/` (needs both built)                   |
| `pnpm verify`                        | Format, lint, typecheck, unit tests and build for the whole workspace                |

### Starting the API and web app together (local)

You need the local database and `apps/api/.env` from [`LOCAL-SETUP.md`](LOCAL-SETUP.md)
(steps 1–4). Its defaults already allow the web origin: `ALLOWED_ORIGINS` defaults to
`http://localhost:3000` in development, and `APP_PUBLIC_URL` is `http://localhost:3000`.

```bash
pnpm db:deploy
```

```bash
pnpm dev
```

Open <http://localhost:3000>. To run them in separate terminals instead, use `pnpm dev:api`
in one terminal and `pnpm dev:web` in the other. To create the first account, use the Owner
bootstrap command in [`LOCAL-SETUP.md`](LOCAL-SETUP.md). Open the printed
`http://localhost:3000/activate#token=…` link in the browser. The page activates the account
and then sends you to sign in. Because the Owner role requires MFA, the first sign-in walks
you through Google Authenticator enrollment.

## Environment variables

| Variable                  | Where      | Default                 | Purpose                                                                                                                |
| ------------------------- | ---------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `API_INTERNAL_URL`        | web server | `http://127.0.0.1:3001` | Private origin of the API (scheme, host and port only; validated). Read only on the server and never sent to browsers. |
| `PORT`                    | web server | `3000`                  | `next start` port (Railway sets it)                                                                                    |
| `NEXT_TELEMETRY_DISABLED` | web server | —                       | Set to `1` to disable Next.js telemetry                                                                                |
| `E2E_DATABASE_URL`        | tests      | `DATABASE_URL` or local | Server and credentials for the disposable `iok_hrms_e2e_test` database                                                 |

The web app has **no `NEXT_PUBLIC_*` variables** and no secrets. The API keeps its own
environment ([`LOCAL-SETUP.md`](LOCAL-SETUP.md)).

## Same-origin API forwarding

The route `app/api/v1/[...path]/route.ts` forwards to `API_INTERNAL_URL` using
`lib/server/forward.ts` (decision Q9). Browsers see only same-origin `/api/v1/*` paths, so the
API needs no CORS. The session cookie stays first-party, and Origin and Fetch-Metadata checks
see the real web origin.

- **Not an open proxy.** The destination is fixed and always lies under `/api/v1/`.
  - Path segments must match `[A-Za-z0-9._~-]+`. `.` and `..`, encoded slashes, empty
    segments and more than 16 segments are rejected with `404` problem+json.
  - Only GET, HEAD, POST, PATCH, PUT and DELETE are forwarded; anything else gets `405`.
- **Header allowlists in both directions.**
  - Request headers: `accept`, `accept-language`, `content-type`, `cookie`, `origin`,
    `sec-fetch-*`, `user-agent`, `x-correlation-id`, `x-csrf-token` and `x-forwarded-for`.
  - Response headers: `cache-control`, `content-type`, `retry-after`, `x-correlation-id`
    and `x-content-type-options`. Every `Set-Cookie` header is relayed one by one.
  - Anything else, such as `authorization`, `host` or internal headers, is dropped.
- **Pass-through.** Method, body, query string, status code and `application/problem+json`
  bodies are relayed unchanged. Redirects are not followed (`redirect: manual`).
- **No caching.** Every forwarded response is sent with `Cache-Control: no-store`.
- **Limits.** Request bodies are capped at 1 MB; larger requests get `413`. If the API is
  unreachable, the forwarder answers `503` problem+json with a fresh `correlationId` and
  never reveals the internal address.

Pages, as opposed to API responses, get a strict per-request CSP from `src/proxy.ts`:

- `script-src` uses a nonce with `strict-dynamic`; `style-src` allows only same-origin and
  nonce-tagged styles;
- `connect-src 'self'` and `frame-ancestors 'none'`;
- `Cache-Control: no-store`.

`next.config.ts` adds the remaining security headers: `X-Frame-Options: DENY`, `nosniff`,
`Referrer-Policy: no-referrer`, a Permissions-Policy and Cross-Origin-Opener-Policy.

### Railway configuration (documentation only, not deployed)

Run two services in one Railway project:

1. **api**
   - Build: `pnpm install --frozen-lockfile && pnpm --filter @iok/contracts build && pnpm --filter @iok/api build`.
   - Start: `pnpm --filter @iok/api db:migrate:deploy && pnpm --filter @iok/api start`.
   - Bind to the private network (`HOST=::`) and give it **no public domain**.
   - Production variables as in `LOCAL-SETUP.md`, including:
     - `ALLOWED_ORIGINS=https://<web domain>` and `APP_PUBLIC_URL=https://<web domain>`;
     - `SESSION_COOKIE_SECURE=true`;
     - `TRUST_PROXY_HOPS` set to the number of proxies actually in front of the API.
2. **web**
   - Build: `pnpm install --frozen-lockfile && pnpm --filter @iok/contracts build && pnpm --filter @iok/web build`.
   - Start: `pnpm --filter @iok/web exec next start --port $PORT`.
   - Give it the public domain. Set `API_INTERNAL_URL=http://api.railway.internal:<api port>`
     and `NEXT_TELEMETRY_DISABLED=1`.

Before production use, verify on Railway:

- the `__Host-iok_session` cookie (Secure, HttpOnly, SameSite=Lax);
- that `x-forwarded-for` reaches the API with the intended hop count;
- that the API is unreachable from the public internet.

These are listed as Q9 follow-ups.

## Session, CSRF and guards

- **Session.** The session is the API's HttpOnly cookie: `iok_session` locally and
  `__Host-iok_session` in production. The web app never reads, stores or forwards a session
  token in JavaScript.
- **CSRF.** The token is session-bound and comes from `GET /auth/me`. Server components pass
  it to client components as a prop, and the API client sends it as `x-csrf-token` on every
  state-changing request. The API also checks Origin and Fetch-Metadata.
- **Guards.** Server-side guards use `lib/server/session.ts`, which calls `/auth/me` with the
  incoming cookie once per request. The `(app)` layout redirects:
  - no or ended session → `/login`;
  - session that requires MFA but has not completed it (`403 MFA_REQUIRED`) →
    `/login?reason=mfa`;
  - signed-in users who open `/login` → `/`.
- **Client checks.** A client-side check on `visibilitychange` catches sessions that were
  revoked or expired while the tab was hidden. API errors `UNAUTHENTICATED` and
  `MFA_REQUIRED` redirect to sign-in with a reason notice.
- **The API stays authoritative.** Every guard here is UX only. Hiding a page or menu item
  does not grant or deny anything; the API enforces permissions on every request.

### API client (`lib/api-client.ts`)

- Calls `apiRequest(path, { method, body, schema, csrfToken, retry, signal })`.
  - Supports GET, POST and PATCH, with `credentials: 'same-origin'` and `cache: 'no-store'`.
  - Optional validation of the response body against a `@iok/contracts` zod schema.
- **Errors.** Failures become `ApiError` with `status`, `code`, `detail`, `fieldErrors`,
  `correlationId` and `retryAfter`. Pages branch only on `code` (for example
  `MFA_CODE_INVALID` or `RATE_LIMITED`), never on message text.
  - A non-problem body becomes a generic `INTERNAL_ERROR`.
  - A network failure becomes `NETWORK_ERROR`.
  - The correlation ID is shown as "Reference: …" so it can be quoted to support.
- **Retry.** A GET is retried once on a network error or `503`. Mutations are never retried.
- **Nothing persisted.** Passwords, challenge tokens, authenticator secrets, recovery codes
  and session tokens never go to localStorage, sessionStorage, cookies set by JavaScript, or
  URLs. The only value in localStorage is the sidebar's collapsed or expanded preference.

## Authentication flows

| Route                     | Purpose                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `/login`                  | Email and password. `200` → dashboard. `202` with `mfaChallenge` → verify or enroll. Shows the specific errors listed below.          |
| `/login/verify`           | 6-digit TOTP. Shows attempts remaining and the expiry time; links to the recovery-code page and back to sign in.                      |
| `/login/recover`          | Recovery-code sign-in (single use, uses the same VERIFY challenge).                                                                   |
| `/login/enroll`           | First-time MFA setup for privileged accounts (ENROLL challenge): explanation → QR + setup key → confirm code → recovery codes.        |
| `/login/recovery-codes`   | Shows the new recovery codes once, with a Copy action and a required "I have stored these" acknowledgement.                           |
| `/activate#token=…`       | Invitation or Owner bootstrap activation: masked email, new password with confirmation, policy errors, success. No automatic sign-in. |
| `/reset-password#token=…` | Completes an administrator reset (there is no "forgot password" email flow in Phase 1). Success → sign in with the new password.      |

Sign-in errors are mapped by code:

- `VALIDATION_FAILED` → field errors.
- `INVALID_CREDENTIALS` → one generic message, which never reveals whether the account
  exists.
- `RATE_LIMITED` → "try again in N minutes", using `Retry-After`.
- Network or `503` → service unavailable.
- Expired or ended sessions → reason notices on `/login?reason=expired|mfa|signed-out|challenge-expired`.

### MFA details

- **Google Authenticator only.** Google Authenticator is the official and only recommended
  MFA app. The enrollment screens explain how to add the IOK HRMS account in it, by scanning
  the QR code (**+** → **Scan a QR code**) or entering the setup key (**+** → **Enter a setup
  key**, account name `IOK HRMS`, **Time based**). No other app is named. The app that
  generated a code is not detected or enforced: standard TOTP carries no such information, so
  the server simply verifies codes ([`MFA.md`](MFA.md#official-authenticator-app-google-authenticator)).
- **Challenge in memory only.** The challenge token (VERIFY or ENROLL) lives only in React
  context (`SignInProvider`, which wraps the `(auth)` layout). Reloading the page loses it
  by design; the user then signs in again. It is never a session.
- **Locally generated QR code.** The enrollment QR code is generated in the browser by the
  `qrcode` library from the real `otpauthUri` that the API returns. The setup key shown
  under it is the same secret, grouped for readability. Neither is ever logged, stored or
  sent anywhere; only the 6-digit code goes to the API's confirm call.
- **Recovery codes.** They are shown once and then cleared from memory when the user
  continues. The Copy action uses the Clipboard API.
- **Secret markers.** The QR code, setup key and recovery codes carry `data-secret`
  attributes so that the screenshot tooling masks them.

### One-time links

The token travels in the URL fragment, so browsers never send it to servers or in Referer
headers. `lib/fragment-token.ts`:

1. reads `#token=`;
2. validates its shape (43 base64url characters);
3. removes the fragment from the address bar and history straight away with
   `history.replaceState`, before any request.

The page sends the token to the API only to preview the masked email and to complete the
action. A missing, malformed, used or expired token shows one generic "link can't be used"
message.

## Navigation and routing

- **Sidebar items.** Dashboard, Workforce, Scheduling, Attendance, Volunteers,
  Compensation & Payroll, Leave, Reports, Users & Roles, and Settings & Audit.
- **Which items appear.** An item appears only if the user's effective permissions
  (`GET /access/me`) cover that module. For example, the built-in Employee role (own
  records only) sees Workforce, Scheduling, Attendance, Volunteers and Leave, but not
  Compensation & Payroll, Reports, Users & Roles or Settings & Audit. An Administrator sees
  everything except Compensation & Payroll.
- **Future modules.** Modules that are not built yet are shown **disabled**: they are not
  links, use muted styling and carry an "Arrives in Phase N" label, so they never look
  functional. Only Dashboard is a link in Batch 7.
- **Desktop.** The sidebar collapses to an icon rail; the preference is stored in
  localStorage and is not sensitive.
- **Below 1024 px.** The sidebar becomes a modal drawer:
  - focus moves into the drawer and is trapped there;
  - Escape closes it, and focus returns to the menu button;
  - page scrolling is locked while it is open.
- **Shell extras.** A skip link and an account menu (keyboard accessible, Escape to close).
  Signing out calls `POST /auth/logout` with CSRF.
- **Dashboard.** It shows only real data: the user's name, roles, MFA status and session
  time from the API. There are no invented counts or charts. An empty state explains that
  modules arrive in later phases.

## Design tokens and components

Tokens are defined once in `src/app/globals.css` (`@theme`), and components use only token
utilities, never raw hex values.

- **Colours.** `brand-50…900` (deep blue-teal placeholder, primary `brand-600 #1f5a74`) and
  `accent`. Neutrals: `canvas`, `surface`, `surface-muted`, `line`, `line-strong`, `ink`,
  `ink-muted` and `ink-subtle`. Feedback colours: `success`, `warning`, `danger` and
  `info`, each at ≥ 4.5:1 contrast on its tint. `focus` is the focus-ring colour.
- **Type and shape.** Inter Variable, self-hosted (no external font requests), with a
  system-font fallback. Radius tokens `radius-control` and `radius-card`; shadow tokens
  `shadow-card` and `shadow-popover`.
- **Accessibility basics.** A global `:focus-visible` outline and a
  `prefers-reduced-motion` rule. Interactive controls are at least 44 px tall on touch
  layouts.
- **Brand.** The brand is a **text placeholder**: an "IOK" monogram plus "IOK HRMS /
  Institute of Knowledge". No logo file exists in the repository, and none was invented.
  Replace `components/brand.tsx` and the brand tokens once the official IOK assets are
  supplied (decision Q8).

## Tests

### Unit tests (Vitest, `src/**/*.spec.ts`)

- `lib/server/forward.spec.ts`
  - path validation;
  - request and response header allowlists;
  - relay of several `Set-Cookie` headers;
  - pass-through of problem+json;
  - `405`, `404` and `413` responses;
  - a `503` that does not leak the internal address.
- `lib/server/config.spec.ts`: validation of `API_INTERNAL_URL`.
- `lib/fragment-token.spec.ts`: token shape validation.
- `lib/api-client.spec.ts`
  - same-origin calls with credentials;
  - the CSRF header;
  - contract validation;
  - error mapping by code, with field errors, correlation ID and Retry-After;
  - generic errors;
  - retrying a GET but never a mutation;
  - redirects for ended or MFA-required sessions.

**Mocking used in unit tests:**

- `fetch` is a stub, passed to `forward()` or set with `vi.stubGlobal` for the API client.
- `server-only` is stubbed in `config.spec.ts`.

The same behaviour runs for real in the Playwright suite.

### Browser tests (Playwright, `e2e/*.e2e.ts`)

These tests use **no mocks**.

- **What runs.** The real API (`apps/api/dist`) and the production web build.
- **Database.** A disposable PostgreSQL database `iok_hrms_e2e_test`.
  - It passes through the API's test-database guard (local host, `_test` suffix).
  - It is dropped, recreated and migrated with the committed migrations on every run.
- **Setup data.** The suite creates synthetic accounts, roles and links directly in that
  database through `e2e/support/fixtures.ts` (Argon2id hashes, the API's own token hashing).
- **TOTP codes.** They are computed with `otpauth` from the secret the API returned to the
  test.
- **Coverage:**
  - `auth.e2e.ts`
    - Unauthenticated redirects.
    - Form validation before any API call.
    - Invalid credentials.
    - Keyboard-only sign-in (tab order, Enter submits, show/hide password).
    - Employee sign-in and sign-out; the Employee sees only permitted modules, and
      later-phase modules are not links.
    - MFA verify: wrong code, attempts remaining, success.
    - Enrollment: real QR code and key, confirm, recovery codes, acknowledgement.
    - Recovery-code sign-in, including single use.
    - Challenge lost on reload.
    - A password-only session that becomes privileged is blocked until MFA.
    - Revoked or expired sessions.
  - `links.e2e.ts`
    - Activation: masked email, fragment removed, policy errors, success, then a normal
      sign-in.
    - Invalid and missing links.
    - Administrator reset: the new password works and the old one does not.
  - `proxy.e2e.ts`
    - Cookie relay and CSRF through the proxy: rejected without the token, accepted with
      it, cross-site Origin rejected.
    - Not an open proxy: encoded `..` and encoded-slash paths are refused, and OPTIONS is
      not forwarded.
    - Page CSP nonce and `no-store`.
  - `shell.e2e.ts`
    - Collapsible sidebar that persists.
    - Mobile drawer with focus trap, Escape and no horizontal overflow at 390 px.
    - Keyboard-accessible account menu.

Rate limiting (`RATE_LIMITED` with `Retry-After`) is covered by the API's integration tests
and the API client unit tests. The browser suite raises the API's limits so that it can
create many sessions.

Run locally (Postgres running; `E2E_DATABASE_URL` only if your credentials differ):

```bash
pnpm test:e2e
```

In CI the `e2e` job does the same. Playwright starts the API and web servers itself
(`reuseExistingServer` is off when `CI` is set).

## Screenshots

Captured from the real running app and API by `e2e/screenshots.capture.ts` (Playwright).

- Desktop is 1440 px wide, tablet is 768 px wide where the layout differs, and mobile is
  390 px wide. Captures are full page, at 2× pixel density.
- Data is synthetic only (`*.example.test` accounts).
- The QR code, setup key and recovery codes are **masked** (grey blocks).

Files are in [`screenshots/phase-1/batch-7/`](screenshots/phase-1/batch-7/).

| #   | Page / state                                                | Files                                                                                                                                                                                                                      |
| --- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Sign in                                                     | [desktop](screenshots/phase-1/batch-7/01-login-desktop.png) · [mobile](screenshots/phase-1/batch-7/01-login-mobile.png)                                                                                                    |
| 02  | Sign in — validation errors                                 | [desktop](screenshots/phase-1/batch-7/02-login-validation-desktop.png) · [mobile](screenshots/phase-1/batch-7/02-login-validation-mobile.png)                                                                              |
| 03  | Sign in — invalid credentials                               | [desktop](screenshots/phase-1/batch-7/03-login-invalid-desktop.png) · [mobile](screenshots/phase-1/batch-7/03-login-invalid-mobile.png)                                                                                    |
| 04  | MFA enrollment — introduction                               | [desktop](screenshots/phase-1/batch-7/04-mfa-enroll-intro-desktop.png) · [mobile](screenshots/phase-1/batch-7/04-mfa-enroll-intro-mobile.png)                                                                              |
| 05  | MFA enrollment — QR code and key (masked)                   | [desktop](screenshots/phase-1/batch-7/05-mfa-enroll-setup-desktop.png) · [mobile](screenshots/phase-1/batch-7/05-mfa-enroll-setup-mobile.png)                                                                              |
| 06  | Recovery codes (masked)                                     | [desktop](screenshots/phase-1/batch-7/06-recovery-codes-desktop.png) · [mobile](screenshots/phase-1/batch-7/06-recovery-codes-mobile.png)                                                                                  |
| 07  | MFA verification                                            | [desktop](screenshots/phase-1/batch-7/07-mfa-verify-desktop.png) · [mobile](screenshots/phase-1/batch-7/07-mfa-verify-mobile.png)                                                                                          |
| 08  | MFA verification — wrong code, attempts remaining           | [desktop](screenshots/phase-1/batch-7/08-mfa-verify-error-desktop.png) · [mobile](screenshots/phase-1/batch-7/08-mfa-verify-error-mobile.png)                                                                              |
| 09  | Recovery-code sign-in                                       | [desktop](screenshots/phase-1/batch-7/09-recovery-code-login-desktop.png) · [mobile](screenshots/phase-1/batch-7/09-recovery-code-login-mobile.png)                                                                        |
| 10  | Activation                                                  | [desktop](screenshots/phase-1/batch-7/10-activation-desktop.png) · [mobile](screenshots/phase-1/batch-7/10-activation-mobile.png)                                                                                          |
| 11  | Activation — password policy error                          | [desktop](screenshots/phase-1/batch-7/11-activation-policy-error-desktop.png) · [mobile](screenshots/phase-1/batch-7/11-activation-policy-error-mobile.png)                                                                |
| 12  | Activation — success                                        | [desktop](screenshots/phase-1/batch-7/12-activation-success-desktop.png) · [mobile](screenshots/phase-1/batch-7/12-activation-success-mobile.png)                                                                          |
| 13  | Invalid or used link                                        | [desktop](screenshots/phase-1/batch-7/13-link-invalid-desktop.png) · [mobile](screenshots/phase-1/batch-7/13-link-invalid-mobile.png)                                                                                      |
| 14  | Password reset                                              | [desktop](screenshots/phase-1/batch-7/14-password-reset-desktop.png) · [mobile](screenshots/phase-1/batch-7/14-password-reset-mobile.png)                                                                                  |
| 15  | Password reset — success                                    | [desktop](screenshots/phase-1/batch-7/15-password-reset-success-desktop.png) · [mobile](screenshots/phase-1/batch-7/15-password-reset-success-mobile.png)                                                                  |
| 20  | Dashboard — employee                                        | [desktop](screenshots/phase-1/batch-7/20-dashboard-employee-desktop.png) · [tablet](screenshots/phase-1/batch-7/20-dashboard-employee-tablet.png) · [mobile](screenshots/phase-1/batch-7/20-dashboard-employee-mobile.png) |
| 21  | Dashboard — sidebar collapsed                               | [desktop](screenshots/phase-1/batch-7/21-dashboard-sidebar-collapsed-desktop.png)                                                                                                                                          |
| 22  | Account menu open                                           | [desktop](screenshots/phase-1/batch-7/22-account-menu-desktop.png)                                                                                                                                                         |
| 23  | Navigation drawer                                           | [tablet](screenshots/phase-1/batch-7/23-navigation-drawer-tablet.png) · [mobile](screenshots/phase-1/batch-7/23-navigation-drawer-mobile.png)                                                                              |
| 24  | Dashboard — Administrator (MFA on; future modules disabled) | [desktop](screenshots/phase-1/batch-7/24-dashboard-admin-desktop.png) · [mobile](screenshots/phase-1/batch-7/24-dashboard-admin-mobile.png)                                                                                |

The auth pages use a single centered card, so their tablet layout matches mobile and has no
separate tablet capture. To regenerate the screenshots, build the API and the web app
(`pnpm build`), then run `pnpm --filter @iok/web screenshots`.

## Known limitations

- **No real brand.** The brand mark and colours are placeholders until IOK supplies a logo
  and palette.
- **No self-service email flows.** There is no "forgot password" flow, because Phase 1 uses
  administrator-assisted reset and has no email provider.
- **Dashboard content.** The dashboard shows account and session information only;
  module content arrives with each phase.
- **No Users & Roles or audit screens.** Users & Roles and Settings & Audit are disabled
  placeholders; their screens are Batch 8 and later.
- **English only (Q13).** Text is kept in components and is not yet extracted for
  localization.
- **Session refresh.** Session state refreshes on navigation and when the tab becomes
  visible. There is no idle-timeout countdown in the UI, because the API's idle and
  absolute timeouts decide.
- **Railway not verified.** The Railway topology is documented but not deployed or verified.

## Batch 8 integration points

- **Navigation.** Set `href` on the `users` and `settings` items in `lib/navigation.ts` and
  remove `arrives`. Visibility already uses `users.read`, `roles.read`, `settings.read` and
  `audit.read`.
- **New pages.** Add them under `src/app/(app)/…`. The `(app)` layout already guarantees a
  signed-in session that satisfies MFA, and passes `session` (with `csrfToken`) and
  `access` to the shell.
- **Data loading.** Server components can call `sessionState()` and `effectiveAccess()`
  from `lib/server/session.ts`. Client components call `apiRequest()` with the shared
  contract schemas and the CSRF token prop.
- **Page titles.** Add new paths to `PAGE_TITLES` in `lib/navigation.ts`.
- **Shared UI.** Reuse `ui/*` (Field, Button, Alert, EmptyState, StatusBadge, PageHeading)
  and `ApiErrorAlert` for problem+json errors. A data table component is still needed for
  the directory and audit log.
- **Endpoints.** These API endpoints already exist: `/users`, `/invitations`,
  `/password-resets`, `/access/roles` and `/access/grants`, plus the MFA administrative
  reset. There is no HTTP endpoint for reading the audit log yet; it is part of Batch 8's
  scope.
