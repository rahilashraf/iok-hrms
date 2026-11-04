import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  db,
  enrollViaApi,
  loginViaApi,
  NEW_PASSWORD,
  PASSWORD,
  roleId,
  signedInAccount,
  tag,
} from './support/fixtures';
import { appAlert, expectDashboard, fillLogin, useSession } from './support/ui';

/**
 * Batch 9: the audit-log viewer and Phase 1 integration/security checks, against the real
 * API and a disposable database. Each test checks the backend outcome (database rows,
 * API status codes), not only what the page shows.
 */
test.afterAll(async () => {
  await closeDb();
});

async function open(page: Page, cookieValue: string, path: string) {
  await useSession(page, cookieValue);
  await page.goto(path);
}

/** Insert synthetic audit rows (inserting is allowed; the table forbids UPDATE/DELETE). */
async function seedEvents(subjectId: string, count: number, action = 'identity.user.updated') {
  for (let i = 0; i < count; i += 1) {
    await db().query(
      `INSERT INTO audit_events (id, occurred_at, actor_type, actor_label, action, outcome, source,
         subject_type, subject_id, correlation_id)
       VALUES ($1, now() - ($2 || ' seconds')::interval, 'SYSTEM', 'e2e-seed', $3, 'SUCCESS', 'SYSTEM',
         'user', $4, $5)`,
      [randomUUID(), String(i), action, subjectId, `e2e-seed-${subjectId.slice(0, 8)}`],
    );
  }
}

test.describe('audit log', () => {
  test('Owner sees a real action they just took, with details and filters', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Audit Viewer Owner' });
    const employee = await createAccount(['EMPLOYEE'], { displayName: `Renamed ${tag()}` });
    // A real audited change through the API.
    const current = (await (await apiAs(owner.session, 'GET', `/users/${employee.id}`)).json()) as {
      version: number;
    };
    const patched = await apiAs(owner.session, 'PATCH', `/users/${employee.id}`, {
      version: current.version,
      displayName: 'Renamed Person',
      reason: 'Preferred name (synthetic)',
    });
    expect(patched.status).toBe(200);
    const correlationId = patched.headers.get('x-correlation-id') ?? '';
    expect(correlationId).not.toBe('');

    await open(page, owner.cookieValue, '/audit');
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
    await page.getByLabel('Area').selectOption('identity');
    await page.getByLabel('Event', { exact: true }).selectOption('identity.user.updated');
    await expect(page).toHaveURL(/action=identity\.user\.updated/);
    const row = page.locator('tr').filter({ hasText: 'Renamed Person' }).first();
    await expect(row.getByText('Audit Viewer Owner')).toBeVisible();
    await row.getByRole('button', { name: /^Details/ }).click();

    const details = page.getByRole('dialog', { name: 'Account details changed' });
    await expect(details.getByText('Preferred name (synthetic)')).toBeVisible();
    await expect(details.getByText(correlationId)).toBeVisible();
    // Read-only: no edit, delete or export anywhere.
    await expect(page.getByRole('button', { name: /delete|edit|export|download/i })).toHaveCount(0);

    // Filter by this request: exactly the events of that one API call.
    await details.getByRole('button', { name: 'Show this request' }).click();
    await expect(page).toHaveURL(new RegExp(`correlationId=${correlationId}`));
    await expect(page.getByRole('button', { name: /Remove filter: Request/ })).toBeVisible();
    const api = (await (
      await apiAs(owner.session, 'GET', `/audit/events?correlationId=${correlationId}`)
    ).json()) as { events: { action: string }[] };
    await expect(page.locator('tbody tr')).toHaveCount(api.events.length);
  });

  test('pages through older events without gaps', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Paging Owner' });
    const subjectId = randomUUID();
    await seedEvents(subjectId, 30);
    await open(page, owner.cookieValue, `/audit?subjectType=user&subjectId=${subjectId}`);
    await expect(page.getByText('25 events shown')).toBeVisible();
    await page.getByRole('button', { name: 'Load older events' }).click();
    await expect(
      page.getByText(/30 events shown — the oldest matching event is shown/),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load older events' })).toHaveCount(0);
    await expect(page.locator('tbody tr')).toHaveCount(30);
  });

  test('audit.read is its own permission: Admins and Employees are refused by the API', async ({
    page,
  }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Granting Owner' });
    const admin = await signedInAccount(['ADMIN'], { displayName: 'Plain Admin' });
    await open(page, admin.cookieValue, '/');
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Users' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Audit Log' })).toHaveCount(0);
    await page.goto('/audit');
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
    expect((await apiAs(admin.session, 'GET', '/audit/events')).status).toBe(403);

    const employee = await createAccount(['EMPLOYEE'], { displayName: 'Plain Employee' });
    expect((await apiAs(await loginViaApi(employee), 'GET', '/audit/events')).status).toBe(403);

    // An Owner grants a custom "Auditor" role: now the same Admin may read, through the API too.
    const role = (await (
      await apiAs(owner.session, 'POST', '/access/roles', {
        name: `Auditor ${tag()}`,
        permissionKeys: ['audit.read'],
        grantableScopes: ['ORGANIZATION'],
      })
    ).json()) as { id: string };
    const grant = await apiAs(owner.session, 'POST', '/access/grants', {
      userId: admin.account.id,
      roleId: role.id,
      scopeType: 'ORGANIZATION',
      reason: 'Quarterly review (synthetic)',
    });
    expect(grant.status).toBe(201);
    const grantId = ((await grant.json()) as { id: string }).id;
    expect((await apiAs(admin.session, 'GET', '/audit/events?pageSize=1')).status).toBe(200);
    await page.goto('/audit');
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Audit Log' })).toBeVisible();

    // Revoked: refused again on the next request.
    await apiAs(owner.session, 'POST', `/access/grants/${grantId}/revoke`, { reason: 'Done' });
    expect((await apiAs(admin.session, 'GET', '/audit/events')).status).toBe(403);
    await page.goto('/audit');
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
  });
});

test.describe('trust boundary and sessions', () => {
  test('a forged X-Forwarded-For never reaches the API as the client address', async ({
    request,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Forwarding Probe' });
    const res = await request.post('/api/v1/auth/login', {
      headers: { 'x-forwarded-for': '6.6.6.6', origin: 'http://localhost:3100' },
      data: { email: user.email, password: user.password },
    });
    expect(res.status()).toBe(200);
    const rows = await db().query<{ ip: string | null }>(
      `SELECT host(ip_address) AS ip FROM audit_events
       WHERE action = 'auth.login.succeeded' AND actor_user_id = $1`,
      [user.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.ip).not.toBe('6.6.6.6');
    expect(['127.0.0.1', '::1']).toContain(rows.rows[0]?.ip);
  });

  test('a pending MFA challenge grants nothing; an expired one sends the user back', async ({
    page,
    context,
  }) => {
    const admin = await createAccount(['ADMIN'], { displayName: 'Expiring Challenge' });
    await enrollViaApi(admin);
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/verify$/);
    expect((await context.cookies()).some((c) => c.name === 'iok_session')).toBe(false);
    // The browser has no session: the API refuses everything except the MFA step.
    const probe = await page.evaluate(async () => (await fetch('/api/v1/users')).status);
    expect(probe).toBe(401);
    await page.goto('/users').catch(() => undefined);
    await expect(page).toHaveURL(/\/login/);

    // The challenge expires in the database (as time would).
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/verify$/);
    const expired = await db().query(
      `UPDATE mfa_challenges SET created_at = now() - interval '10 minutes',
         expires_at = now() - interval '1 minute'
       WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
      [admin.id],
    );
    expect(expired.rowCount).toBeGreaterThan(0);
    await page.getByLabel('Authentication code').fill('123456');
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(page).toHaveURL(/\/login\?reason=challenge-expired/);
    await expect(page.getByText('That sign-in step expired')).toBeVisible();
    expect((await context.cookies()).some((c) => c.name === 'iok_session')).toBe(false);
  });

  test('an idle-expired session is refused by the API and the app returns to sign in', async ({
    page,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Idle Person' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Idle Person');
    await db().query(
      `UPDATE sessions SET created_at = now() - interval '3 hours',
         last_seen_at = now() - interval '2 hours', idle_expires_at = now() - interval '1 hour'
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [user.id],
    );
    const status = await page.evaluate(async () => (await fetch('/api/v1/auth/me')).status);
    expect(status).toBe(401);
    await page.reload();
    await expect(page).toHaveURL(/\/login/);
  });

  test('password change: the old password stops working, the new one signs in', async ({
    page,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Changing Person' });
    const session = await loginViaApi(user);
    const changed = await apiAs(session, 'POST', '/auth/password/change', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.status).toBe(200);
    await fillLogin(page, user);
    await expect(appAlert(page)).toContainText('email or password is incorrect');
    await fillLogin(page, { email: user.email, password: NEW_PASSWORD });
    await expectDashboard(page, 'Changing Person');
  });
});

test.describe('authorization boundaries (direct API calls)', () => {
  test('refusals hold regardless of the frontend', async () => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Boundary Owner' });
    const otherOwner = await signedInAccount(['OWNER'], { displayName: 'Other Owner' });
    const admin = await signedInAccount(['ADMIN'], { displayName: 'Boundary Admin' });
    const payroll = await createAccount(['PAYROLL_STAFF'], { displayName: 'Boundary Payroll' });

    // Admin cannot administer an Owner or Payroll Staff.
    const ownerDetail = (await (
      await apiAs(owner.session, 'GET', `/users/${otherOwner.account.id}`)
    ).json()) as { version: number };
    expect(
      (
        await apiAs(admin.session, 'PATCH', `/users/${otherOwner.account.id}`, {
          version: ownerDetail.version,
          displayName: 'Hijacked',
        })
      ).status,
    ).toBe(403);
    expect(
      (await apiAs(admin.session, 'POST', '/password-resets', { userId: payroll.id, reason: 'x' }))
        .status,
    ).toBe(403);

    // Nobody grants themselves anything; Admins never grant Owner.
    for (const [actor, self, role] of [
      [admin.session, admin.account.id, 'EMPLOYEE'],
      [owner.session, owner.account.id, 'ADMIN'],
      [admin.session, payroll.id, 'OWNER'],
    ] as const) {
      const res = await apiAs(actor, 'POST', '/access/grants', {
        userId: self,
        roleId: await roleId(role),
        scopeType: role === 'EMPLOYEE' ? 'SELF' : 'ORGANIZATION',
      });
      expect(res.status, `${role}`).toBe(403);
    }

    // Built-in roles are immutable, even for an Owner.
    const builtIn = await apiAs(owner.session, 'PATCH', `/access/roles/${await roleId('ADMIN')}`, {
      version: 1,
      name: 'Super Admin',
    });
    expect([403, 409]).toContain(builtIn.status);

    // Reserved permissions open nothing: their modules have no endpoints at all.
    for (const path of [
      '/workforce',
      '/schedules',
      '/attendance',
      '/payroll',
      '/leave',
      '/reports',
      '/settings',
    ]) {
      expect((await apiAs(owner.session, 'GET', path)).status, path).toBe(404);
    }
  });

  test('a deactivated account is refused immediately; reactivation restores no roles', async () => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Lifecycle Owner' });
    const user = await createAccount(['ADMIN', 'EMPLOYEE'], { displayName: 'Multi Role' });
    const enrolled = await enrollViaApi(user);
    expect((await apiAs(enrolled.session, 'GET', '/users?pageSize=1')).status).toBe(200);

    expect(
      (await apiAs(owner.session, 'POST', `/users/${user.id}/deactivate`, { reason: 'Left' }))
        .status,
    ).toBe(200);
    expect((await apiAs(enrolled.session, 'GET', '/auth/me')).status).toBe(401);
    expect((await apiAs(enrolled.session, 'GET', '/users')).status).toBe(401);

    const reactivated = await apiAs(owner.session, 'POST', `/users/${user.id}/reactivate`, {
      reason: 'Back',
    });
    expect(reactivated.status).toBe(200);
    const body = (await reactivated.json()) as {
      user: { roles: unknown[]; credentialState: string; effectivePermissions: unknown[] };
    };
    expect(body.user.roles).toEqual([]);
    expect(body.user.effectivePermissions).toEqual([]);
    expect(body.user.credentialState).toBe('RESET_REQUIRED');
    const grants = await db().query(
      `SELECT count(*)::int AS n FROM user_role_grants WHERE user_id = $1 AND revoked_at IS NULL`,
      [user.id],
    );
    expect(grants.rows[0]).toEqual({ n: 0 });
  });
});
