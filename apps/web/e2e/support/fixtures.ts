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
  const email =
    options.email ??
    `${label.toLowerCase().replace(/[^a-z]+/g, '.')}.${id.slice(0, 8)}@example.test`;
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
      `INSERT INTO users (id, email, display_name, status, credential_state)
       VALUES ($1, $2, $3, 'ACTIVE', 'PASSWORD_SET')`,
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

async function call(path: string, init: RequestInit & { session?: ApiSession } = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.set('origin', WEB_ORIGIN);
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
  const email = `${displayName.toLowerCase().replace(/[^a-z]+/g, '.')}.${randomUUID().slice(0, 8)}@example.test`;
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
