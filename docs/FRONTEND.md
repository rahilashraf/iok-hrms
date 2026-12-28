# IOK-HRMS — Web App (Phase 1, Batches 7–10; Phase 2, Batch 2.2)

The web app (`apps/web`) is the browser front end of IOK-HRMS: sign-in, multi-factor
authentication, one-time account links, and the authenticated application shell. It is a
Next.js 16 App Router app in TypeScript with Tailwind CSS 4. It talks to the NestJS API only
through a same-origin `/api/v1/*` forwarder. **The API is always authoritative.** Every page
guard and hidden menu item in the web app exists for usability only.

Batch 7 built the foundation (authentication, shell, design system). Batch 8 adds the
administration pages: users, invitations, roles and permissions. See
[Administration](#administration-batch-8). Phase 2, Batch 2.2 adds the organization and
program pages; see [Organization and programs](#organization-and-programs-phase-2-batch-22).
Workforce and later modules are not built.

## Folder structure

```
apps/web
├── src/
│   ├── proxy.ts                  Per-request CSP nonce + Cache-Control: no-store for pages
│   ├── app/
│   │   ├── layout.tsx            Root layout (font, tokens, metadata; all pages dynamic)
│   │   ├── (auth)/               Public pages: login, login/verify, login/recover,
│   │   │                         login/enroll, login/recovery-codes, activate, reset-password
│   │   ├── (app)/                Authenticated shell (layout guard), dashboard, and
│   │   │                         users/, users/[id]/, invitations/, roles/, roles/new/,
│   │   │                         roles/[id]/ (Batch 8)
│   │   ├── api/v1/[...path]/     Same-origin forwarder to the private API
│   │   ├── error.tsx, not-found.tsx
│   │   └── globals.css           Design tokens (@theme)
│   ├── components/
│   │   ├── ui/                   Button, Field/PasswordField, Select, TextArea, Dialog,
│   │   │                         Pagination, Card, Alert, Spinner, EmptyState,
│   │   │                         StatusBadge, PageHeading
│   │   ├── auth/                 Sign-in, MFA, enrollment, recovery codes, one-time links
│   │   ├── admin/                Users, invitations, roles, permission editor, dialogs
│   │   ├── shell/                AppShell, SidebarNav, AccountMenu
│   │   └── brand.tsx             Text placeholder brand (no logo yet)
│   └── lib/
│       ├── api-client.ts         Typed browser client (errors by code, CSRF, retry)
│       ├── challenge-store.tsx   In-memory sign-in state (React context only)
│       ├── fragment-token.ts     Reads and strips `#token=` from one-time links
│       ├── navigation.ts         Sidebar items, breadcrumbs, permission checks (UX only)
│       ├── session-context.tsx   Signed-in user id, CSRF token and permissions (memory)
│       ├── use-api.ts            GET hook with loading, error and retry states
│       ├── labels.ts             Status, scope and permission display helpers
│       ├── format.ts             Time formatting (America/Toronto, en-CA)
│       └── server/               Server-only: config, forwarder, session lookup, page guard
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
| `pnpm test:a11y`                     | axe-core WCAG 2.2 A/AA audit of every Phase 1 page and dialog (`e2e/a11y.e2e.ts`)    |
| `pnpm ops:perf`                      | Bounded performance smoke test (`ops` project); writes `docs/perf/`                  |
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
| `WEB_TRUSTED_PROXY_HOPS`  | web server | `0`                     | Proxies in front of the web app whose `X-Forwarded-For` entry is believed (Railway: `1`). See the forwarding section.  |
| `WEB_CLIENT_IP_HEADER`    | web server | `x-forwarded-for`       | `x-real-ip` on Railway: forward only a single valid `X-Real-IP` address; `X-Forwarded-For` ignored. Needs hops ≥ 1.    |
| `PORT`                    | web server | `3000`                  | `next start` port (Railway sets it)                                                                                    |
| `NEXT_TELEMETRY_DISABLED` | web server | —                       | Set to `1` to disable Next.js telemetry                                                                                |
| `E2E_DATABASE_URL`        | tests      | `DATABASE_URL` or local | Server and credentials for the disposable `iok_hrms_e2e_test` database                                                 |

In production (`next start`), `API_INTERNAL_URL` and `WEB_TRUSTED_PROXY_HOPS` must be set
**explicitly**: `src/instrumentation.ts` refuses to start otherwise and names the variable,
never its value (Batch 10). Locally, `next start` therefore needs both, for example
`API_INTERNAL_URL=http://127.0.0.1:3001 WEB_TRUSTED_PROXY_HOPS=0`. In production the web app
also sends `Strict-Transport-Security: max-age=31536000` (no `includeSubDomains`, pending IOK's
decision).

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
    `sec-fetch-*`, `user-agent`, `x-correlation-id` and `x-csrf-token`.
  - `x-forwarded-for` is **not** relayed (Batch 9 fix). Next.js keeps a client-supplied value,
    so the browser controls that header. The forwarder instead sends one address:
    `clientAddress()`, the entry appended by the nearest of `WEB_TRUSTED_PROXY_HOPS` trusted
    proxies, validated as an IP literal. With 0 (local), it sends none, so the API sees the web
    server and per-IP limits are shared but cannot be spoofed.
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
     - `TRUST_PROXY_HOPS=1`: only the web app's forwarder, which sends one validated
       address. Not 2: the edge is the web app's proxy, not the API's.
2. **web**
   - Build: `pnpm install --frozen-lockfile && pnpm --filter @iok/contracts build && pnpm --filter @iok/web build`.
   - Start: `pnpm --filter @iok/web exec next start --port $PORT`.
   - Give it the public domain. Set `API_INTERNAL_URL=http://api.railway.internal:<api port>`,
     `WEB_TRUSTED_PROXY_HOPS=0` until deployment check D-4 confirms the edge appends the
     client address, then `1` (Railway's edge); and `NEXT_TELEMETRY_DISABLED=1`.

The complete runbook and checklist are in [`DEPLOYMENT.md`](DEPLOYMENT.md).

Before production use, verify on Railway:

- the `__Host-iok_session` cookie (Secure, HttpOnly, SameSite=Lax);
- that Railway's edge **appends** the real client address as the last `X-Forwarded-For`
  entry, and that the web service cannot be reached except through the edge. If either is
  false, a client could choose its own address; then set `WEB_TRUSTED_PROXY_HOPS=0`;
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

- Calls `apiRequest(path, { method, body, schema, csrfToken, idempotencyKey, retry, signal })`.
  - Supports GET, POST, PATCH and PUT, with `credentials: 'same-origin'` and
    `cache: 'no-store'`.
  - Optional validation of the response body against a `@iok/contracts` zod schema.
  - **Idempotency (Phase 2).** `idempotencyKey` sends an `Idempotency-Key` header on a
    mutation (never on GET). The response's `replayed` flag is `true` when the API answered
    with `Idempotency-Replayed: true`, so a replay is never mistaken for a new record.
    `lib/idempotency.ts` (`useIdempotentOperation`) keeps one random UUID per logical create:
    the same key while the payload is unchanged (a retry after a lost response), a new key
    when the payload changes or after success. Keys are held in memory only.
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

- **Sidebar.** Dashboard; an **Administration** group (Organization, Programs, Positions,
  Work Locations, Legal Employer, Users, Invitations, Roles & Permissions, Audit Log); and the
  modules of later phases. There is no Departments item and no Person page (Phase 2 design).
- **Organization items** need `organization.read` organisation-wide (OWNER and ADMIN hold
  it; Employee and Payroll Staff do not). "Organization" is matched exactly, so it is not
  highlighted on its sub-pages.
- **Which items appear.** Each item appears only if the user's effective permissions
  (`GET /access/me`) cover it. Administration items need **organisation-wide** permissions:
  Users needs `users.read`, Invitations needs `users.manage`, Roles & Permissions needs
  `roles.read`, and Audit Log needs `audit.read` (Owners; not Admins, decision Q3). The
  built-in Employee role holds `users.read` for its own account only, so
  Employees see no Administration group. They do see the later-phase modules their role
  covers (Workforce, Scheduling, Attendance, Volunteers, Leave).
- **Future modules.** Modules that are not built yet are shown **disabled**: they are not
  links, use muted styling and carry an "Arrives in Phase N" label, so they never look
  functional. Settings stays disabled (later phase).
- **Breadcrumbs.** `crumbsFor()` in `lib/navigation.ts`, e.g. Users › User details or
  Organization › Programs › Program. On small
  screens only the current page is shown.
- **Desktop.** The sidebar collapses to an icon rail; the preference is stored in
  localStorage and is not sensitive.
- **Below 1024 px.** The sidebar becomes a modal drawer:
  - focus moves into the drawer and is trapped there;
  - Escape closes it, and focus returns to the menu button;
  - page scrolling is locked while it is open.
- **Shell extras.** A skip link and an account menu (keyboard accessible, Escape to close).
  Signing out calls `POST /auth/logout` with CSRF.
- **Dashboard.** It shows only real data: the user's name, roles, MFA status and session
  time from the API. There are no invented counts or charts.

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
- `lib/admin-logic.spec.ts` (Batch 8)
  - administration navigation per permission set (SELF-only access sees none);
  - breadcrumbs and active section;
  - roles offered for granting (never Owner to a non-Owner, no inactive roles, only
    today's scopes);
  - permission-editor availability (Owner-only, unusable scope, not held, reserved);
  - grant states and label helpers.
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
  - `admin.e2e.ts` (Batch 8). Privileged accounts are signed in through the real MFA
    enrollment flow; their session cookie is then placed in the browser.
    - Directory: Owner search, role and status filters, sorting, and pagination over 27
      accounts.
    - Access: Admin sees the directory, but has no role creation. Employee sees no
      administration; the directory, invitations and roles pages and another person's
      account are refused, and `GET /users` returns `403`.
    - Editing: name validation, and a stale-version conflict (`409`) when another Owner
      edits first, followed by reload and successful save.
    - Lifecycle: deactivation (reason required, sessions ended, `401` for the user) and
      reactivation. The one-time link is not in storage or the URL, and no roles are
      restored.
    - Own account: no controls, and the API refuses self-revocation and self-deactivation
      (last-Owner protection).
    - Delegation: Admin is refused administering Payroll Staff (`403` shown), is not
      offered Owner, and the API refuses granting Owner.
    - Roles: assign (validation, scope, reason), revoke (reason required), and history.
    - Sessions: revoke one session (the user gets `401`).
    - Resets: password reset with a manual link. MFA reset by the same administrator is
      refused (separation of duties); a second administrator succeeds.
    - Invitations: validation, manual delivery result, duplicate `409`, reissue
      (Superseded), revoke, and refusal for an existing account. A pending invitation is
      shown on the user page.
    - Custom roles: built-in roles are read-only. Create (validation; Owner-only and
      unusable permissions disabled), edit permissions, and deactivate.
    - Mobile administration drawer with no horizontal overflow.
    - Keyboard: dialog opened with Enter, focus stays inside, Escape closes, and focus
      returns to the opener.
  - `phase1.e2e.ts` (Batch 9). These check database rows and API status codes, not only the
    page.
    - Audit log:
      - An Owner finds a real change just made through the API, opens its details and
        filters to its request. The row count matches the API.
      - Paging through 30 events loads them all, with no repeats and no gaps.
      - `audit.read` is its own permission: an Admin and an Employee get `403` from the API,
        and the page shows no access. A custom "Auditor" role grants it; revoking that grant
        removes it again.
    - Forwarding: a forged `X-Forwarded-For` sent through the web app is not the address the
      API records (checked in `audit_events.ip_address`).
    - MFA: a pending challenge gives the browser no session (`401` from the API). A challenge
      expired in the database sends the user back with the "step expired" notice.
    - Sessions: an idle-expired session gets `401`, and the app returns to sign in.
    - Password change: the old password is refused and the new one signs in.
    - Direct API boundaries:
      - Admin is refused against an Owner and Payroll Staff; nobody can grant themselves a
        role; Admin cannot grant Owner.
      - Built-in roles are immutable.
      - Reserved modules have no endpoints (`404`).
    - Deactivation: a deactivated multi-role account gets `401` everywhere. Reactivation
      restores no grants (checked in the database).

- **`organization.e2e.ts` (Batch 2.2).** Runs first among the files that create programs,
  because programs cannot be deleted:
  - the empty program list (the database is asserted to hold no programs);
  - Owner and Admin edit the display and short name; the protected fields are not in the
    form;
  - Admin has no identity controls and the API refuses `PUT /organization/identity` (`403`);
  - Owner changes the legal name through the two-step workflow; a mismatched confirmation is
    stopped in the browser and refused by the API (`400`); nothing lands in the URL or
    browser storage;
  - programs: create with validation, search, edit, deactivate and reactivate with a reason,
    status filter;
  - positions and work locations: create, edit, deactivate, reactivate;
  - program locations: two locations at once, an overlapping link refused (`409`), an ended
    link kept as history with no delete or reopen, deactivation of an in-use program or site
    refused with the API's explanation and nothing removed;
  - a stale edit shows a reload notice and keeps what was typed; nothing is overwritten;
  - Employee and Payroll Staff see no organization navigation, get the no-access page and
    `403`; a custom read-only role sees the pages without any management controls;
  - pagination (26 programs) and sorting;
  - a create whose response is lost keeps the form; the retry reuses the same
    `Idempotency-Key`, the API replays it, and exactly one record exists; a `503` list error
    is shown with Try again;
  - navigation, breadcrumbs and the mobile drawer; Phase 1 pages still work;
  - axe (WCAG 2.0–2.2 A/AA) on every organization page and dialog at desktop, tablet and
    mobile, plus 320 px reflow.

- **`workforce.e2e.ts` (Batch 2.6).** Workforce pages against the real API: navigation and
  Employee/Payroll boundaries; Add person (validation, no default age category); duplicate
  confirmation (visible candidate with token and reason; a hidden match cannot be confirmed);
  acceptance A1–A8, A12 and A20 through the UI (A7 without supervision, Batch 2.7); end, cancel
  and transfer with the API's refusals; stale edits; protected reveal (audited) and
  concealment; deactivation with the linked-account warning; assignment list filters; 503
  recovery; axe on every workforce page and main dialog at 1440, 820, 390 and 320 px with no
  horizontal overflow; keyboard dialog focus.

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

### Batch 7: authentication and shell

Captured from the real running app and API by `e2e/screenshots.capture.ts` (Batch 7) and
`e2e/admin.screenshots.capture.ts` (Batch 8). Batch 10 recaptured only the screens changed by
the accessibility fixes (darker secondary text, brand mark) with
`e2e/release.screenshots.capture.ts`, into
[`screenshots/phase-1/batch-10/`](screenshots/phase-1/batch-10/): sign in, recovery codes
(masked), dashboard, user details and audit log, desktop and mobile.

- Desktop is 1440 px wide, tablet is 768 px wide where the layout differs, and mobile is
  390 px wide. Captures are full page, at 2× pixel density.
- Data is synthetic only (`*.example.test` accounts).
- The QR code, setup key, recovery codes and one-time links are **masked** (grey blocks).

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

### Batch 8: administration

Files are in [`screenshots/phase-1/batch-8/`](screenshots/phase-1/batch-8/). Dialogs are
captured at viewport size; pages are captured full page.

| #   | Page / state                                        | Files                                                                                                                                                               |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | User directory                                      | [desktop](screenshots/phase-1/batch-8/01-users-directory-desktop.png) · [mobile](screenshots/phase-1/batch-8/01-users-directory-mobile.png)                         |
| 02  | Directory — search, status filter, sort             | [desktop](screenshots/phase-1/batch-8/02-users-filtered-desktop.png) · [mobile](screenshots/phase-1/batch-8/02-users-filtered-mobile.png)                           |
| 03  | User details                                        | [desktop](screenshots/phase-1/batch-8/03-user-details-desktop.png) · [mobile](screenshots/phase-1/batch-8/03-user-details-mobile.png)                               |
| 04  | Edit user dialog                                    | [desktop](screenshots/phase-1/batch-8/04-edit-user-dialog-desktop.png) · [mobile](screenshots/phase-1/batch-8/04-edit-user-dialog-mobile.png)                       |
| 05  | Deactivation confirmation                           | [desktop](screenshots/phase-1/batch-8/05-deactivate-confirmation-desktop.png) · [mobile](screenshots/phase-1/batch-8/05-deactivate-confirmation-mobile.png)         |
| 06  | Reactivation result (link masked)                   | [desktop](screenshots/phase-1/batch-8/06-reactivation-result-desktop.png) · [mobile](screenshots/phase-1/batch-8/06-reactivation-result-mobile.png)                 |
| 07  | Invitations (pending, expired, superseded, revoked) | [desktop](screenshots/phase-1/batch-8/07-invitations-desktop.png) · [mobile](screenshots/phase-1/batch-8/07-invitations-mobile.png)                                 |
| 08  | Create invitation                                   | [desktop](screenshots/phase-1/batch-8/08-create-invitation-desktop.png) · [mobile](screenshots/phase-1/batch-8/08-create-invitation-mobile.png)                     |
| 09  | Manual delivery result (link masked)                | [desktop](screenshots/phase-1/batch-8/09-manual-delivery-result-desktop.png) · [mobile](screenshots/phase-1/batch-8/09-manual-delivery-result-mobile.png)           |
| 10  | Roles list                                          | [desktop](screenshots/phase-1/batch-8/10-roles-desktop.png) · [mobile](screenshots/phase-1/batch-8/10-roles-mobile.png)                                             |
| 11  | Custom role                                         | [desktop](screenshots/phase-1/batch-8/11-custom-role-desktop.png) · [mobile](screenshots/phase-1/batch-8/11-custom-role-mobile.png)                                 |
| 12  | Permission editor                                   | [desktop](screenshots/phase-1/batch-8/12-permission-editor-desktop.png) · [mobile](screenshots/phase-1/batch-8/12-permission-editor-mobile.png)                     |
| 13  | Role assignment dialog                              | [desktop](screenshots/phase-1/batch-8/13-role-assignment-dialog-desktop.png) · [mobile](screenshots/phase-1/batch-8/13-role-assignment-dialog-mobile.png)           |
| 14  | Role-grant history                                  | [desktop](screenshots/phase-1/batch-8/14-role-history-desktop.png) · [mobile](screenshots/phase-1/batch-8/14-role-history-mobile.png)                               |
| 15  | Session management                                  | [desktop](screenshots/phase-1/batch-8/15-sessions-desktop.png) · [mobile](screenshots/phase-1/batch-8/15-sessions-mobile.png)                                       |
| 16  | MFA reset confirmation                              | [desktop](screenshots/phase-1/batch-8/16-mfa-reset-confirmation-desktop.png) · [mobile](screenshots/phase-1/batch-8/16-mfa-reset-confirmation-mobile.png)           |
| 17  | Unauthorized access (Employee)                      | [desktop](screenshots/phase-1/batch-8/17-unauthorized-desktop.png) · [mobile](screenshots/phase-1/batch-8/17-unauthorized-mobile.png)                               |
| 18  | Administration navigation drawer                    | [tablet](screenshots/phase-1/batch-8/18-admin-navigation-tablet.png) · [mobile](screenshots/phase-1/batch-8/18-admin-navigation-mobile.png)                         |
| 19  | Password-reset confirmation                         | [desktop](screenshots/phase-1/batch-8/19-password-reset-confirmation-desktop.png) · [mobile](screenshots/phase-1/batch-8/19-password-reset-confirmation-mobile.png) |

### Batch 9: audit log and security states

Files are in [`screenshots/phase-1/batch-9/`](screenshots/phase-1/batch-9/). Every event shown
was produced by real API calls during the capture.

| #   | Page / state                                | Files                                                                                                                                                                                           |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Audit log                                   | [desktop](screenshots/phase-1/batch-9/01-audit-log-desktop.png) · [tablet](screenshots/phase-1/batch-9/01-audit-log-tablet.png) · [mobile](screenshots/phase-1/batch-9/01-audit-log-mobile.png) |
| 02  | Filters: sign-in failures                   | [desktop](screenshots/phase-1/batch-9/02-audit-filters-desktop.png) · [mobile](screenshots/phase-1/batch-9/02-audit-filters-mobile.png)                                                         |
| 03  | Event details: privilege escalation blocked | [desktop](screenshots/phase-1/batch-9/03-audit-event-details-desktop.png) · [mobile](screenshots/phase-1/batch-9/03-audit-event-details-mobile.png)                                             |
| 04  | Event details with reason                   | [desktop](screenshots/phase-1/batch-9/04-audit-event-reason-desktop.png) · [mobile](screenshots/phase-1/batch-9/04-audit-event-reason-mobile.png)                                               |
| 05  | No matching events                          | [desktop](screenshots/phase-1/batch-9/05-audit-empty-desktop.png) · [mobile](screenshots/phase-1/batch-9/05-audit-empty-mobile.png)                                                             |
| 06  | Access denied (Admin)                       | [desktop](screenshots/phase-1/batch-9/06-audit-access-denied-desktop.png) · [mobile](screenshots/phase-1/batch-9/06-audit-access-denied-mobile.png)                                             |
| 07  | Navigation with Audit Log                   | [desktop](screenshots/phase-1/batch-9/07-navigation-desktop.png) · [mobile](screenshots/phase-1/batch-9/07-navigation-mobile.png)                                                               |
| 08  | Expired sign-in step (security notice)      | [desktop](screenshots/phase-1/batch-9/08-challenge-expired-desktop.png) · [mobile](screenshots/phase-1/batch-9/08-challenge-expired-mobile.png)                                                 |

### Phase 2, Batch 2.2: organization and programs

Files are in [`screenshots/phase-2/batch-2.2/`](screenshots/phase-2/batch-2.2/), captured by
`e2e/organization.screenshots.capture.ts` on a fresh database with synthetic records only
(`pnpm exec playwright test --project=screenshots organization`).

| Page / state                              | Files                                                                                                                                                                                                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization overview                     | [desktop](screenshots/phase-2/batch-2.2/organization-overview-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/organization-overview-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/organization-overview-mobile.png) |
| Edit organization details                 | [desktop](screenshots/phase-2/batch-2.2/organization-edit-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/organization-edit-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/organization-edit-mobile.png)             |
| Identity change (entry)                   | [desktop](screenshots/phase-2/batch-2.2/identity-change-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/identity-change-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/identity-change-mobile.png)                   |
| Identity confirmation (review)            | [desktop](screenshots/phase-2/batch-2.2/identity-confirmation-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/identity-confirmation-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/identity-confirmation-mobile.png) |
| Programs (populated)                      | [desktop](screenshots/phase-2/batch-2.2/programs-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/programs-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/programs-mobile.png)                                        |
| Programs (empty)                          | [desktop](screenshots/phase-2/batch-2.2/programs-empty-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/programs-empty-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/programs-empty-mobile.png)                      |
| Create program (date-order error)         | [desktop](screenshots/phase-2/batch-2.2/program-create-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/program-create-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/program-create-mobile.png)                      |
| Program detail                            | [desktop](screenshots/phase-2/batch-2.2/program-detail-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/program-detail-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/program-detail-mobile.png)                      |
| Associations (current, upcoming, history) | [desktop](screenshots/phase-2/batch-2.2/program-associations-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/program-associations-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/program-associations-mobile.png)    |
| Add a location                            | [desktop](screenshots/phase-2/batch-2.2/association-add-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/association-add-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/association-add-mobile.png)                   |
| End a location link                       | [desktop](screenshots/phase-2/batch-2.2/association-end-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/association-end-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/association-end-mobile.png)                   |
| Positions                                 | [desktop](screenshots/phase-2/batch-2.2/positions-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/positions-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/positions-mobile.png)                                     |
| Work locations                            | [desktop](screenshots/phase-2/batch-2.2/work-locations-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/work-locations-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/work-locations-mobile.png)                      |
| Legal employer                            | [desktop](screenshots/phase-2/batch-2.2/legal-employer-desktop.png) · [tablet](screenshots/phase-2/batch-2.2/legal-employer-tablet.png) · [mobile](screenshots/phase-2/batch-2.2/legal-employer-mobile.png)                      |
| Mobile navigation and form                | [navigation](screenshots/phase-2/batch-2.2/navigation-mobile.png) · [position form](screenshots/phase-2/batch-2.2/position-form-mobile.png)                                                                                      |

### Phase 2, Batch 2.6: workforce

Files are in [`screenshots/phase-2/batch-2.6/`](screenshots/phase-2/batch-2.6/), captured by
`e2e/workforce.screenshots.capture.ts` on a fresh database (`pnpm exec playwright test
--project=screenshots workforce`). Every person, contact and date of birth is fabricated.
Numbers 02 and 17 (the mobile directory and mobile My record) are the `-mobile` files of 01 and 16.

| No. | Page / state                                  | Files                                                                                                                                         |
| --- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Workforce directory                           | [desktop](screenshots/phase-2/batch-2.6/01-directory-desktop.png) · [mobile](screenshots/phase-2/batch-2.6/01-directory-mobile.png)           |
| 03  | Directory filtered by program                 | [desktop](screenshots/phase-2/batch-2.6/03-directory-filtered-by-program-desktop.png)                                                         |
| 04  | Add person                                    | [desktop](screenshots/phase-2/batch-2.6/04-add-person-desktop.png) · [mobile](screenshots/phase-2/batch-2.6/04-add-person-mobile.png)         |
| 05  | Duplicate confirmation                        | [desktop](screenshots/phase-2/batch-2.6/05-duplicate-confirmation-desktop.png)                                                                |
| 06  | Person profile (identity and all sections)    | [desktop](screenshots/phase-2/batch-2.6/06-person-profile-desktop.png) · [mobile](screenshots/phase-2/batch-2.6/06-person-profile-mobile.png) |
| 07  | Relationships (engagements)                   | [desktop](screenshots/phase-2/batch-2.6/07-person-engagements-desktop.png)                                                                    |
| 08  | Program assignments                           | [desktop](screenshots/phase-2/batch-2.6/08-person-assignments-desktop.png)                                                                    |
| 09  | Protected details, collapsed                  | [desktop](screenshots/phase-2/batch-2.6/09-protected-collapsed-desktop.png)                                                                   |
| 10  | Protected details, revealed (fabricated data) | [desktop](screenshots/phase-2/batch-2.6/10-protected-revealed-fabricated-desktop.png)                                                         |
| 11  | Add engagement                                | [desktop](screenshots/phase-2/batch-2.6/11-add-engagement-desktop.png)                                                                        |
| 12  | Add assignment                                | [desktop](screenshots/phase-2/batch-2.6/12-add-assignment-desktop.png)                                                                        |
| 13  | Engagements & assignments list                | [desktop](screenshots/phase-2/batch-2.6/13-engagements-and-assignments-desktop.png)                                                           |
| 14  | Account-link suggestions                      | [desktop](screenshots/phase-2/batch-2.6/14-account-link-suggestions-desktop.png)                                                              |
| 15  | Account-link confirmation                     | [desktop](screenshots/phase-2/batch-2.6/15-account-link-confirmation-desktop.png)                                                             |
| 16  | My record (linked)                            | [desktop](screenshots/phase-2/batch-2.6/16-my-record-desktop.png) · [mobile](screenshots/phase-2/batch-2.6/16-my-record-mobile.png)           |
| 18  | My record, unlinked account                   | [desktop](screenshots/phase-2/batch-2.6/18-my-record-unlinked-desktop.png)                                                                    |

## Administration (Batch 8)

The pages use the existing Batch 4–6b APIs unchanged; no endpoint, permission or schema was
added for them. **Every rule is enforced by the API.** The pages hide controls the user
clearly cannot use, and show the API's refusal in place when it decides otherwise.

### Routes

| Route          | Page guard (UX only)        | API used                                                              |
| -------------- | --------------------------- | --------------------------------------------------------------------- |
| `/users`       | `users.read` organisation   | `GET /users` (search, status, role, sort, page; 25 per page, max 100) |
| `/users/[id]`  | `users.read` (any scope)    | `GET /users/:id`, plus the actions below                              |
| `/invitations` | `users.manage` organisation | `GET /invitations?status=`, create, reissue, revoke                   |
| `/roles`       | `roles.read` organisation   | `GET /access/roles`                                                   |
| `/roles/[id]`  | `roles.read` organisation   | `GET /access/roles/:id`, `GET /access/permissions`, update, activate  |
| `/roles/new`   | `roles.manage` organisation | `POST /access/roles`                                                  |

- **Page guard.** A server component checks the user's effective permissions
  (`lib/server/guard.ts`) and renders a neutral "You don't have access to this page" state
  instead of the page. It does not reveal what the page contains.
- **Account guard.** On `/users/[id]`, a `403`/`404` from the API shows "This account is not
  available", whichever it was, so it reveals neither the account's existence nor its
  details. SELF-scoped users can open their own account only.

### What each page does

- **Users.**
  - Search by name or email (debounced), with filters by status and by role, and sorting by
    the backend fields (name, email, newest, most recent sign-in).
  - Pagination. The view is kept in the URL, so it can be bookmarked and Back works.
  - Shown as a table from 768 px, and as stacked cards below that.
  - Invite user, when the user may (`users.manage` + `roles.assign`).
- **User details.**
  - Account facts, sign-in security (two-step verification status and recovery codes
    left), current roles with their scopes and dates, effective permissions split into
    **Active now** (grouped by area) and **Reserved for later modules** (defined in the
    catalogue, no access until their module exists; shown muted with the module and phase),
    area, full role history (when the API returns `grants`), and sessions.
  - Pending-invitation information.
  - Nothing secret is ever shown: no password hash, session token, TOTP secret or existing
    recovery code. The API never returns them.
- **Editing.**
  - Only the display name can be changed (`PATCH /users/:id` with `version`). Email is shown
    read-only.
  - On `409`, the dialog says someone else changed the account and offers **Load latest
    details**, which reloads the form with the current values.
- **Deactivate and reactivate.**
  - Both require a reason and explain what happens.
  - Deactivation confirms what was ended: sessions, grants, invitations and reset links.
  - Reactivation explains that the person must set a new password, that no roles are
    restored, and that roles must be assigned again explicitly. It then shows the one-time
    reset link.
- **Roles.**
  - **Assign role** offers active roles with a usable scope. The Owner role is offered only
    to Owners.
  - The scope is limited to the role's grantable scopes that exist today (organisation or
    own records). An optional end date is available, except for Owner. An optional reason
    is recorded.
  - **Revoke** requires a reason. The API protects the last active Owner and refuses
    self-revocation.
- **Sessions.**
  - Recent sessions with a readable device, a coarsened IP address and times.
  - Sign out one session or all sessions (reason required).
- **Security.**
  - **Reset password** (reason). The dialog states the API's immediate effects: the current
    password stops working (`RESET_REQUIRED`), every session is signed out, and the person
    cannot sign in until they use the one-time link. Two-step verification is not removed (an
    enrolled person still signs in with Google Authenticator). The
    one-time link result follows.
  - **Reset two-step verification** (reason) warns that it removes the person's Google
    Authenticator setup.
  - Separation of duties: if the same administrator reset the password within 24 hours,
    the API refuses, and its message is shown.
  - There is no MFA bypass.
- **Invitations.**
  - List with a status filter, and an explanation of Pending, Expired, Superseded, Revoked
    and Accepted.
  - Invite: email, name, roles with scope, optional note. Duplicates and existing accounts
    show the API's `409` message.
  - Reissue: the old link stops working. Revoke requires a reason.
- **Roles & Permissions.**
  - Built-in roles are marked **Built-in** and offer no editing controls.
  - Owners create and edit custom roles, and activate or deactivate them (reason required).
- **Permission editor.**
  - The catalogue (`GET /access/permissions`) is grouped by area. Each permission shows
    badges for **Reserved** (defined now, no effect until its module), **Sensitive**,
    **Restricted** and **Owner only**.
  - Permissions that cannot be chosen are disabled, with the reason: non-delegable, not
    usable at the chosen scopes, or not held organisation-wide by the editor.
  - Only the organisation and own-records scopes are offered; department, program and
    assigned-people scopes arrive in Phase 2.
  - The footer counts the selection and the reserved permissions in it. `409` (stale
    version) and validation errors are explained.

### One-time links (invitations, resets, reactivation)

`OneTimeLinkResult` shows how the API reports delivery:

- **`MANUAL`.**
  - States "No email has been sent", shows the link, and offers **Copy link** (clipboard
    only).
  - Asks the administrator to share it privately, gives the expiry time, and says the link
    is not shown again.
- **`DEV_MAILBOX`.** States that the link was written to the local development mailbox; no
  link is fabricated.
- **`EMAIL`.** Claims an email was sent only if the API says it was delivered (not
  implemented yet).

The link exists only in the dialog's state from that one response. It is never put in
storage, the URL or logs, and the element carries `data-secret` so screenshots mask it.

### Mutations and state

- **Who can change things.** All mutations use `apiRequest` with the session's CSRF token
  (`SessionProvider` in the shell, from `/auth/me`).
- **No early success.** The UI reports success only after the API confirms it.
- **Refresh.** After a change, the page reloads its data and calls `router.refresh()`, so
  the shell and navigation reflect new permissions.
- **Errors.** They are shown with `ApiErrorAlert`, using the API's own safe message and a
  support reference. Field errors are mapped to their fields.

### Permission-based UI decisions

- Controls appear when the user holds the endpoint's permission organisation-wide:
  - Edit, sessions and resets need `users.manage`.
  - Deactivate needs `users.manage` + `roles.assign`.
  - Assigning and revoking roles needs `roles.assign`.
  - Role editing needs `roles.manage`.
- **Never on one's own account.** The API refuses self-administration, and the page says so.
- **Control of another account** is decided by the API. Examples: an Admin and an Owner's
  account, or an Admin and Payroll Staff. The page cannot know it in advance without
  duplicating the delegation rules, so a refusal (`403 You cannot administer this
account.`) is shown in the dialog, and the sessions card explains it.
  - A possible follow-up is a narrowly scoped "capabilities" field on `GET /users/:id`, so
    these controls can be hidden in advance. It was not added, because it is not essential.

## Audit log (Batch 9)

- **Route.** `/audit`. The page guard and the sidebar entry need `audit.read`
  organisation-wide. The API enforces the same rule on `GET /api/v1/audit/events`
  ([`AUDIT-LOG.md`](AUDIT-LOG.md)).
- **Read-only.** There are no edit, delete or export controls. The API has no such routes,
  and the table rejects UPDATE, DELETE and TRUNCATE.
- **Filters.** Area, event, outcome, date range (days, in the browser's time zone) and request
  reference. Details also offer "Show their actions", "Show events about this" and "Show
  this request". Filters live in the URL. On small screens they fold behind a **Filters**
  toggle, which starts open when a filter is set.
- **Results.** Newest first, 25 at a time, with **Load older events** (keyset cursor from the
  API). Times are Toronto time.
  - **Desktop:** a table with time, event (plain name and code), by, about, outcome and
    Details.
  - **Below 1024 px:** stacked cards.
- **Details dialog.** Outcome, event code, actor, subject, reason, source, approximate network
  (`203.0.113.x`), request reference, event ID, and the recorded details. Details were
  redacted when stored and again when read.
- **States.** Loading, empty (with or without filters), error with retry, and access denied
  (server guard, and `403` from the API).

## Organization and programs (Phase 2, Batch 2.2)

The pages use the Batch 2.1 API unchanged ([`ORGANIZATION.md`](ORGANIZATION.md)). No
endpoint, permission or schema was added. **The API is authoritative**: page guards and
hidden buttons are for usability only.

### Routes

| Route                          | Page guard (UX only)             | Main API calls                                                                                                                                                                             |
| ------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/organization`                | `organization.read` organisation | `GET /organization`, `GET /organization/legal-employers`, list totals; `PATCH`, `PUT …/identity`                                                                                           |
| `/organization/programs`       | `organization.read` organisation | `GET /organization/programs` (q, status, sort, order, page; 25 per page); `POST`                                                                                                           |
| `/organization/programs/[id]`  | `organization.read` + UUID       | `GET …/:id`, `PATCH`, deactivate/reactivate, `GET`/`POST …/:id/work-locations`, `POST /organization/program-work-locations/:linkId/end`, `GET /organization/reference?kinds=workLocations` |
| `/organization/positions`      | `organization.read` organisation | list, `POST`, `PATCH`, deactivate/reactivate                                                                                                                                               |
| `/organization/work-locations` | `organization.read` organisation | list, `POST`, `PATCH`, deactivate/reactivate                                                                                                                                               |
| `/organization/legal-employer` | `organization.read` organisation | `GET /organization/legal-employers`, `PATCH …/:id`, `PUT …/:id/identity`                                                                                                                   |

Management controls appear only with `organization.manage`; the two "Change legal name"
controls only with `organization.manage_identity` (OWNER; non-delegable).

### Components (`src/components/organization/`)

- `management-list.tsx`: the shared searchable, filterable, sortable, paginated list (URL
  state, debounced search, loading, empty, filtered-empty, error with retry; table from
  768 px, cards below).
- `record-form-dialog.tsx`: the shared create/edit dialog (field rules mirroring the
  contracts, cross-field checks, API field errors on their fields, values kept on any error,
  double-submit guard, stale-version notice).
- `record-admin-view.tsx` with `positions-view.tsx` and `work-locations-view.tsx`: list,
  create, inline edit, deactivate and reactivate for records without a detail page.
- `programs-view.tsx`, `program-detail.tsx` (details, usage, lifecycle, location links with
  add and end dialogs), `organization-overview.tsx`, `legal-employer-view.tsx`.
- `legal-identity-dialog.tsx`: the Owner-only two-step identity change (new name, the same
  name typed again, reason; then a From/To/Reason review; then a versioned `PUT`).
- Reused from Phase 1: `Dialog`, `Field`, `TextArea`, `Select`, `Button`, `Card`, `Alert`,
  `StatusBadge`, `EmptyState`, `Pagination`, `ReasonDialog`, `ApiErrorAlert`, `NoAccess`.
  No UI dependency was added.

### Behaviour

- **Nothing is assumed.** Every change is shown as done only after the API confirms it, and
  the data is then reloaded.
- **Stale versions.** Edits send the record's `version`. On `409` the dialog re-reads the
  record: if its version moved on, it says someone else changed it and offers **Load latest
  details**; otherwise it shows the API's explanation (duplicate name, record in use,
  overlapping link). The client never branches on message text.
- **Creates** (programs, positions, work locations, program–location links) send an
  `Idempotency-Key` and are never retried automatically. A user's retry after a failure
  reuses the key, so the API replays instead of duplicating.
- **Dates** are calendar dates (`YYYY-MM-DD`) shown without time-zone conversion; "today"
  for defaults is computed in America/Toronto. Program operating dates are informational.
- **Protected inputs** (legal names, reasons) live only in component state: never in the
  URL, browser storage, logs or analytics.
- **Program–location links** are listed as current and upcoming, then history. They can be
  added (location and start date) and ended (last day and reason) but never deleted or
  reopened; a successor link can be added after an end date.

## Workforce (Phase 2, Batch 2.6)

Pages for the Batch 2.3–2.5 workforce API, with no backend change. Details, workflows, the
authorization table and limitations: [`phase-2/BATCH-2.6-NOTES.md`](phase-2/BATCH-2.6-NOTES.md).

### Routes

| Route                    | Page guard (UX only)                 | Main API calls                                                                                                      |
| ------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `/workforce`             | `workforce.read` organisation        | `GET /people` (URL-synced filters, server paging)                                                                   |
| `/workforce/new`         | `workforce.manage` organisation      | `POST /people` (Idempotency-Key, duplicate confirmation)                                                            |
| `/workforce/people/[id]` | `workforce.read` organisation + UUID | person, contacts, lifecycle, age classification, protected details, engagements, assignments, account link, history |
| `/workforce/assignments` | `workforce.read` organisation        | `GET /assignments`                                                                                                  |
| `/my-record`             | `workforce.read` (any scope)         | `GET /me/person`, `/me/assignments`, `/me/person/protected-details`                                                 |

### Behaviour

- **Navigation.** A "Workforce" sidebar section (Directory, Engagements & Assignments, My
  Record). The directory items need organization-wide `workforce.read`; SELF access never opens
  them. My Record explains when no Person is linked. PROGRAM and ASSIGNED_PEOPLE scopes are not
  simulated (Batch 2.8).
- **Nothing is assumed.** Changes are reported only after the API confirms them; the record is
  then reloaded. `409 CONFLICT` keeps the dialog values and offers "Load the latest record".
- **Duplicates.** `409 POSSIBLE_DUPLICATE` is a confirmation step showing only the API's
  candidates: a token and reason for Persons; a fresh justification for overlapping engagements
  and duplicate assignments. Hidden matches cannot be confirmed.
- **Protected details** are fetched only on request (audited), kept in component memory and
  cleared when hidden or when the Person changes.
- **Dates** follow D5: calendar-date strings, no time-zone conversion, inclusive ends, with the
  America/Toronto note on every date form; phases come from the API.
- **Self-service is read-only** (decision P10 still open).
- **Dialogs** hold one task each; the shared `Dialog` now also returns focus to its opener when
  a dialog is removed while open.

## Supervision and scoped access (Phase 2, Batch 2.9)

Pages for the Batch 2.7 supervision and Batch 2.8 scoped-authorization API, with no backend
change. Details, the authorization table and limitations:
[`phase-2/BATCH-2.9-NOTES.md`](phase-2/BATCH-2.9-NOTES.md).

### Routes and sections

| Where                                   | Guard (UX only)                                | Main API calls                                                                                             |
| --------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `/team` (My Team)                       | `workforce.read` at PROGRAM or ASSIGNED_PEOPLE | `GET /people` (`q`, `programId`, `supervisedByMe`, server paging; SQL-filtered by the API)                 |
| `/workforce/people/[id]` Supervisors    | `workforce.read` at any non-SELF scope + UUID  | `GET /people/:id/supervision`; `POST /people/:id/supervision`, `/assignments/:id/supervision`, end, cancel |
| `/organization/programs/[id]` Oversight | `organization.read` organisation (the page)    | `GET/POST /organization/programs/:id/oversight`; `/oversight/:id/end`, `/cancel`                           |
| `/users/[id]` Assign a role             | `roles.assign` (the API applies delegation)    | `GET /access/roles`, `GET /organization/programs?status=ACTIVE`, `POST /access/grants`                     |
| `/roles/[id]` Edit role                 | `roles.manage` organisation                    | `PATCH /access/roles/:id` with only the changed fields                                                     |

### Behaviour

- **Lists are the API's.** Supervision, oversight and My Team show exactly what the API returns
  for the caller (scope, age protection, transfer history R1/L2, supervisor visibility R7). The
  person picker searches `GET /people`, so it offers only people the caller may see.
- **No access from relationships.** The Supervisors card and the oversight card both state that
  supervision and designations give no HRMS access; oversight shows "Holds a program grant" /
  "No program grant" only when the API provides `hasProgramGrant`.
- **Scoped grants.** The grant dialog offers the role's grantable scopes (never DEPARTMENT): an
  active-program picker for PROGRAM; "People they supervise" only when the account's linked
  Person is visible (the API derives the anchor; no Person is ever chosen). A review step shows
  the role, scope and end date before the grant is made.
- **Role editor.** All grantable scopes are shown and preserved; an edit sends only the fields
  that changed (so an unrelated edit can no longer drop PROGRAM or ASSIGNED_PEOPLE); changes to
  permissions or scopes are confirmed with the exact additions and removals.
- **Navigation.** "My Team" appears for program and supervisor grants; profiles open for any
  non-SELF `workforce.read`, and their back link and breadcrumb lead to My Team for readers
  without organisation-wide access.

## Documents, qualifications and eligibility (Phase 2, Batch 2.11)

Profile sections (Documents, Qualifications, Eligibility), My Documents, the expiring report and
the document and qualification configuration pages. Details, privacy rules and workflows:
`docs/phase-2/BATCH-2.11-NOTES.md`. Key rules: the API decides every list and action; no
document data in browser storage (downloads are in-memory object URLs, revoked after 30 seconds); upload
progress is the real transfer and success only the API's answer; a `503` from document routes
shows that document storage is not activated and hides upload/download; screenshots in
`docs/screenshots/phase-2/batch-2.11/`.

## Final acceptance (Phase 2, Batch 2.13)

No new pages. Changes and new tests:

- **Reflow (WCAG 1.4.10).**
  - `CardHeader` wraps its action below the title when both do not fit.
  - `StatusBadge` has an opt-in `wrap` for free-text labels (role names, access descriptions):
    the users directory, user detail and My Team use it.
  - Before this, `/organization/legal-employer`, `/team` and (with long custom role names)
    `/users` overflowed at 320 CSS px.
- **Owner decisions (2026-11-08).** The profile's Linked account card offers linking and
  unlinking only to holders of organization-wide `workforce.manage`, `users.manage` **and**
  `workforce.read_protected` (B13-1). The role editor warns when `workforce.manage` is chosen
  without `workforce.read` (B13-4); the API enforces both.
- **Forwarder.** `readBounded()` counts request bytes while streaming and stops at the limit,
  with or without Content-Length (security review L2).
- **Tests.**
  - `e2e/a11y-phase2.e2e.ts`: every Phase 2 page as the reader who uses it, axe at desktop and
    phone, plus 320 px reflow.
  - `e2e/workforce-lifecycle.e2e.ts`: one Person's whole Phase 2 life across readers, pages and
    navigation.
  - `e2e/perf-phase2.ops.ts`: the Phase 2 performance smoke test, results in
    `docs/perf/phase-2-batch-2.13.md`.
- **Test isolation.** No browser test depends on file order. The programs empty state empties
  the API's own response in transit. Assertions are scoped to each test's uniquely named data.
  The whole suite passes twice in a row in one database (`--repeat-each=2`).

## Known limitations

- **No real brand.** The brand mark and colours are placeholders until IOK supplies a logo
  and palette.
- **No self-service email flows.** There is no "forgot password" flow, because Phase 1 uses
  administrator-assisted reset and has no email provider. Invitation and reset links are
  delivered manually.
- **No self-service account page.** People cannot yet manage their own sessions or change
  their password in the UI (the API supports it). Administrators cannot administer their
  own account by design.
- **Audit log scope.** The viewer reads Phase 1 events only. It has no export and no total
  count, by design. Settings stays disabled.
- **Account control is not known in advance.** Actions on an account the user does not
  control are refused by the API when attempted (see above).
- **Grantor names.** Role history says "by you" for the user's own grants. Other grantors
  are not named, because the API returns only their IDs.
- **English only (Q13).** Text is kept in components and is not yet extracted for
  localization.
- **Session refresh.** Session state refreshes on navigation and when the tab becomes
  visible. There is no idle-timeout countdown in the UI, because the API's idle and
  absolute timeouts decide.
- **Organization (Batch 2.2).** There is no detail page for positions or work locations
  (their usage is reported by the API when a deactivation is refused). Program links are
  loaded up to 100 per program. Legal employers cannot be added, deactivated or deleted
  (not in scope). The identity change does not show the audit trail inline; it is in the
  audit log.
- **Workforce (Batch 2.6).** No assignment-kind filter in the directory (not in the API);
  organization filters need `organization.read`; cancelled records are not listed on the
  profile; no in-place edit of contact values; linking needs `users.read`. See the batch notes.
- **Supervision and scoped access (Batch 2.9).** Program managers cannot create or change
  assignments in the UI (organisation-wide only, as in Batch 2.6), and cannot open program pages
  (they need `organization.read`). See the batch notes.
- **Railway not verified.** The Railway topology is documented but not deployed or verified.
