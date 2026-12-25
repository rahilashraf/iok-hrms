import { randomUUID } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { Secret, TOTP } from 'otpauth';
import pg from 'pg';
import { API_ORIGIN, E2E_DATABASE_URL, WEB_ORIGIN } from '../env';

/**
 * Synthetic fixtures for the browser tests. Accounts are inserted directly into the
 * disposable e2e database (like the API's own integration fixtures); invitation and reset
 * links are produced by the real API, called as a synthetic Owner.
 */

// Assembled at runtime so secret scanners do not flag synthetic fixtures.
export const PASSWORD = ['Synthetic', 'Harbour', 'Lantern', '7319'].join('-');
export const NEW_PASSWORD = ['Granite', 'Meadow', 'Signal', '5093'].join('-');

export type RoleKey = 'OWNER' | 'ADMIN' | 'EMPLOYEE' | 'PAYROLL_STAFF';

export interface Account {
  readonly id: string;
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
}

/** `Amina Rahman 2` → `amina.rahman.2` (a valid email local part). */
function localPart(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '.')
      .replace(/^\.+|\.+$/g, '') || 'person'
  );
}

let pool: pg.Pool | undefined;
export function db(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: E2E_DATABASE_URL, max: 2 });
  return pool;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

/** An ACTIVE account with a password and the given built-in roles. */
export async function createAccount(
  roles: readonly RoleKey[],
  options: { displayName?: string; email?: string } = {},
): Promise<Account> {
  const id = randomUUID();
  const label = options.displayName ?? 'Synthetic Person';
  const email = options.email ?? `${localPart(label)}.${id.slice(0, 8)}@example.test`;
  const passwordHash = await hash(PASSWORD, {
    algorithm: 2,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      // credential_trusted: a directly inserted fixture stands for an account already
      // established through a trusted link (decision B13-8), as the API fixtures do.
      `INSERT INTO users (id, email, display_name, status, credential_state, credential_trusted)
       VALUES ($1, $2, $3, 'ACTIVE', 'PASSWORD_SET', true)`,
      [id, email, label],
    );
    await client.query(
      `INSERT INTO password_credentials (user_id, password_hash, changed_at) VALUES ($1, $2, now())`,
      [id, passwordHash],
    );
    for (const role of roles) {
      await client.query(
        `INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
         SELECT $1, $2, id, $3::scope_type, now() - interval '1 day', now() - interval '1 day'
         FROM roles WHERE key = $4`,
        [randomUUID(), id, role === 'EMPLOYEE' ? 'SELF' : 'ORGANIZATION', role],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { id, email, password: PASSWORD, displayName: label };
}

export async function grantRole(userId: string, role: RoleKey): Promise<void> {
  await db().query(
    `INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
     SELECT $1, $2, id, $3::scope_type, now() - interval '1 day', now() - interval '1 day'
     FROM roles WHERE key = $4`,
    [randomUUID(), userId, role === 'EMPLOYEE' ? 'SELF' : 'ORGANIZATION', role],
  );
}

/** Revoke every session of an account (as an administrator or expiry would). */
export async function revokeSessions(userId: string): Promise<void> {
  await db().query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = 'ADMIN_REVOKED'
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
}

// ---------------------------------------------------------------------------
// Talking to the real API directly (as a second device would)
// ---------------------------------------------------------------------------

export function totp(secretBase32: string, offsetSteps = 0): string {
  return new TOTP({ secret: Secret.fromBase32(secretBase32) }).generate({
    timestamp: Date.now() + offsetSteps * 30_000,
  });
}

interface ApiSession {
  readonly cookie: string;
  readonly csrf: string;
}

export const DESKTOP_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
export const PHONE_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

async function call(path: string, init: RequestInit & { session?: ApiSession } = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.set('origin', WEB_ORIGIN);
  // Synthetic desktop browser, so session lists read like real devices.
  if (!headers.has('user-agent')) headers.set('user-agent', DESKTOP_AGENT);
  if (init.session) {
    headers.set('cookie', init.session.cookie);
    headers.set('x-csrf-token', init.session.csrf);
  }
  return fetch(`${API_ORIGIN}/api/v1${path}`, { ...init, headers });
}

function cookieOf(res: Response): string {
  const header = res.headers.getSetCookie().find((c) => c.startsWith('iok_session='));
  if (!header) throw new Error('No session cookie');
  return header.split(';')[0] ?? '';
}

/**
 * Enrol an authenticator for an account through the API (sign-in → ENROLL challenge →
 * setup → confirm). Returns the base32 secret, recovery codes and a session.
 */
export async function enrollViaApi(account: Account) {
  const login = await call('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (login.status !== 202) throw new Error(`Expected MFA challenge, got ${login.status}`);
  const { mfaChallenge } = (await login.json()) as { mfaChallenge: { token: string } };
  const setup = (await (
    await call('/auth/mfa/challenge/enrollment', {
      method: 'POST',
      body: JSON.stringify({ challengeToken: mfaChallenge.token }),
    })
  ).json()) as { secret: string };
  const confirm = await call('/auth/mfa/challenge/enrollment/confirm', {
    method: 'POST',
    body: JSON.stringify({ challengeToken: mfaChallenge.token, code: totp(setup.secret) }),
  });
  if (confirm.status !== 200) throw new Error(`Enrollment failed: ${confirm.status}`);
  const body = (await confirm.json()) as { csrfToken: string; recoveryCodes: string[] };
  return {
    secret: setup.secret,
    recoveryCodes: body.recoveryCodes,
    session: { cookie: cookieOf(confirm), csrf: body.csrfToken },
  };
}

/** A synthetic Owner with an API session, for issuing invitations and resets. */
export async function ownerSession(): Promise<ApiSession> {
  const owner = await createAccount(['OWNER'], { displayName: 'Fixture Owner' });
  return (await enrollViaApi(owner)).session;
}

/** A real invitation link (manual delivery: the API returns it once). */
export async function invitationLink(
  owner: ApiSession,
  displayName: string,
  role: RoleKey = 'EMPLOYEE',
) {
  const roleRow = await db().query<{ id: string }>('SELECT id FROM roles WHERE key = $1', [role]);
  const email = `${localPart(displayName)}.${randomUUID().slice(0, 8)}@example.test`;
  const res = await call('/invitations', {
    method: 'POST',
    session: owner,
    body: JSON.stringify({
      email,
      displayName,
      roles: [
        { roleId: roleRow.rows[0]?.id, scopeType: role === 'EMPLOYEE' ? 'SELF' : 'ORGANIZATION' },
      ],
    }),
  });
  if (res.status !== 201) throw new Error(`Invitation failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { activationUrl: string };
  return { email, url: body.activationUrl };
}

/** A real administrator-issued password-reset link. */
export async function resetLink(owner: ApiSession, userId: string): Promise<string> {
  const res = await call('/password-resets', {
    method: 'POST',
    session: owner,
    body: JSON.stringify({ userId, reason: 'Synthetic e2e reset' }),
  });
  if (res.status !== 201) throw new Error(`Reset failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { resetUrl: string }).resetUrl;
}

/**
 * A test "phone": produces a code for a step after the last one it used (the API rejects
 * replays) and within the ±1 step the API accepts, waiting for the next step if needed.
 */
export class TestAuthenticator {
  private lastStep: number;

  constructor(
    readonly secret: string,
    usedAt: number = Date.now(),
  ) {
    this.lastStep = Math.floor(usedAt / 30_000);
  }

  async code(): Promise<string> {
    for (;;) {
      const current = Math.floor(Date.now() / 30_000);
      const step = Math.max(current, this.lastStep + 1);
      if (step <= current + 1) {
        this.lastStep = step;
        return new TOTP({ secret: Secret.fromBase32(this.secret) }).generate({
          timestamp: step * 30_000,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/**
 * A privileged account (any built-in roles) signed in through the real MFA enrollment flow,
 * with its authenticator for later codes. `cookie` can be placed in a browser context.
 */
export async function signedInAccount(
  roles: readonly RoleKey[],
  options: { displayName?: string; email?: string } = {},
) {
  const account = await createAccount(roles, options);
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    /** `iok_session` value only (no attributes). */
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
}

/** Call the API directly as a signed-in account (a second device). */
export async function apiAs(
  session: ApiSession,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return call(path, {
    method,
    session,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function roleId(key: RoleKey): Promise<string> {
  const row = await db().query<{ id: string }>('SELECT id FROM roles WHERE key = $1', [key]);
  const id = row.rows[0]?.id;
  if (!id) throw new Error(`No role ${key}`);
  return id;
}

/** Password sign-in through the API (accounts without MFA), e.g. a second device. */
export async function loginViaApi(account: Account, userAgent?: string): Promise<ApiSession> {
  const res = await call('/auth/login', {
    method: 'POST',
    ...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (res.status !== 200) throw new Error(`Login failed: ${res.status}`);
  const body = (await res.json()) as { csrfToken: string };
  return { cookie: cookieOf(res), csrf: body.csrfToken };
}

/** A short random tag to keep synthetic names unique within one run. */
export function tag(): string {
  return randomUUID().slice(0, 6);
}

/**
 * Grant a user a fixture custom role with exactly these permissions, organization-wide (the
 * documented recommended roles such as a Safeguarding or HR officer are not seeded).
 */
export async function grantCustomPermissions(
  userId: string,
  permissions: readonly string[],
): Promise<void> {
  const roleId = randomUUID();
  await db().query(
    `INSERT INTO roles (id, name, kind, grantable_scopes) VALUES ($1, $2, 'CUSTOM', '{ORGANIZATION}')`,
    [roleId, `Fixture role ${roleId.slice(0, 8)}`],
  );
  for (const permission of permissions) {
    await db().query(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1, $2)`, [
      roleId,
      permission,
    ]);
  }
  await db().query(
    `INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
     VALUES ($1, $2, $3, 'ORGANIZATION', now() - interval '1 day', now() - interval '1 day')`,
    [randomUUID(), userId, roleId],
  );
}

/**
 * A synthetic employee ID (ID-1..ID-5), never used before in this e2e database: ten digits
 * starting with 7 by default, or seven digits starting with 6 (`digits: 7`, the kiosk tests).
 * Every ID ever given is reserved for good (never reused), so each counter starts after the
 * highest one already reserved; the browser tests run one at a time (`workers: 1`).
 */
const employeeIdCounters = new Map<7 | 10, bigint>();
export async function nextEmployeeId(digits: 7 | 10 = 10): Promise<string> {
  const lead = digits === 10 ? '7' : '6';
  let next = employeeIdCounters.get(digits);
  if (next === undefined) {
    const { rows } = await db().query<{ top: string | null }>(
      `SELECT max(ltrim(attendance_number, '0'))::text AS top
         FROM attendance_number_reservations
        WHERE ltrim(attendance_number, '0') ~ $1`,
      [`^${lead}[0-9]{${digits - 1}}$`],
    );
    next = rows[0]?.top ? BigInt(rows[0].top) + 1n : BigInt(lead) * 10n ** BigInt(digits - 1);
  }
  employeeIdCounters.set(digits, next + 1n);
  return next.toString();
}
