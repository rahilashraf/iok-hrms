import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  db,
  loginViaApi,
  PHONE_AGENT,
  roleId,
  signedInAccount,
} from './support/fixtures';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-1/batch-8: the administration pages, from
 * the running app and API with synthetic people only. One-time links ([data-secret]) are
 * masked; no password, token or code appears.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-1/batch-8',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

async function shot(
  page: Page,
  name: string,
  viewport: ViewportName,
  options: { full?: boolean; element?: Locator } = {},
) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  const common = {
    path: join(OUT, `${name}-${viewport}.png`),
    animations: 'disabled' as const,
    caret: 'hide' as const,
    mask: [page.locator('[data-secret]')],
    maskColor: '#c9ced6',
  };
  if (options.element) {
    await options.element.screenshot(common);
    return;
  }
  const fullPage = options.full ?? true;
  // A full-page capture starts from the top, so the sticky header sits where it belongs.
  if (fullPage) await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ ...common, fullPage });
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

test('administration screenshots', async ({ browser }) => {
  // ---- Synthetic organisation -----------------------------------------------------------
  const owner = await signedInAccount(['OWNER'], {
    displayName: 'Mariam Siddiqui',
    email: 'mariam.siddiqui@example.test',
  });
  const bilal = await signedInAccount(['ADMIN'], {
    displayName: 'Bilal Khan',
    email: 'bilal.khan@example.test',
  });
  const amina = await createAccount(['EMPLOYEE'], {
    displayName: 'Amina Rahman',
    email: 'amina.rahman@example.test',
  });
  await createAccount(['PAYROLL_STAFF'], {
    displayName: 'Fatima Noor',
    email: 'fatima.noor@example.test',
  });
  const zainab = await createAccount(['EMPLOYEE'], {
    displayName: 'Zainab Hussain',
    email: 'zainab.hussain@example.test',
  });
  const yusuf = await createAccount(['EMPLOYEE'], {
    displayName: 'Yusuf Ali',
    email: 'yusuf.ali@example.test',
  });
  const ibrahim = await createAccount(['EMPLOYEE'], {
    displayName: 'Ibrahim Malik',
    email: 'ibrahim.malik@example.test',
  });
  await loginViaApi(amina, PHONE_AGENT);
  await loginViaApi(zainab);
  await loginViaApi(zainab, PHONE_AGENT);

  const frontDesk = (await (
    await apiAs(owner.session, 'POST', '/access/roles', {
      name: 'Front Desk Coordinator',
      description: 'Looks up accounts and their roles to help people sign in.',
      permissionKeys: ['users.read', 'grants.read', 'roles.read'],
      grantableScopes: ['ORGANIZATION'],
    })
  ).json()) as { id: string };
  await apiAs(owner.session, 'POST', '/access/grants', {
    userId: zainab.id,
    roleId: frontDesk.id,
    scopeType: 'ORGANIZATION',
    reason: 'Reception cover',
  });
  const temp = (await (
    await apiAs(owner.session, 'POST', '/access/grants', {
      userId: bilal.account.id,
      roleId: frontDesk.id,
      scopeType: 'ORGANIZATION',
    })
  ).json()) as { id: string };
  await apiAs(owner.session, 'POST', `/access/grants/${temp.id}/revoke`, {
    reason: 'Cover ended',
  });
  await apiAs(owner.session, 'POST', `/users/${yusuf.id}/deactivate`, {
    reason: 'Left the organisation',
  });

  const employeeRole = await roleId('EMPLOYEE');
  const invite = (name: string, email: string) =>
    apiAs(owner.session, 'POST', '/invitations', {
      email,
      displayName: name,
      roles: [{ roleId: employeeRole, scopeType: 'SELF' }],
    }).then((r) => r.json() as Promise<{ invitation: { id: string } }>);
  await invite('Omar Farooq', 'omar.farooq@example.test');
  const sana = await invite('Sana Qureshi', 'sana.qureshi@example.test');
  await db().query(
    `UPDATE invitations SET created_at = now() - interval '4 days', expires_at = now() - interval '1 day' WHERE id = $1`,
    [sana.invitation.id],
  );
  const hamza = await invite('Hamza Sheikh', 'hamza.sheikh@example.test');
  await apiAs(owner.session, 'POST', `/invitations/${hamza.invitation.id}/reissue`);
  const layla = await invite('Layla Ahmed', 'layla.ahmed@example.test');
  await apiAs(owner.session, 'POST', `/invitations/${layla.invitation.id}/revoke`, {
    reason: 'Duplicate invitation',
  });
  void ibrahim;

  // ---- Captures per viewport -------------------------------------------------------------
  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);

    await page.goto('/users');
    await expect(page.getByText('Showing 1–', { exact: false })).toBeVisible();
    await shot(page, '01-users-directory', viewport);

    await page.goto('/users?status=ACTIVE&q=a&sort=lastLoginAt%3Adesc');
    await expect(page.getByText('Showing 1–', { exact: false })).toBeVisible();
    await shot(page, '02-users-filtered', viewport);

    await page.goto(`/users/${bilal.account.id}`);
    await expect(page.getByText('Role history')).toBeVisible();
    await expect(page.getByText('Signed in', { exact: false }).first()).toBeVisible();
    await shot(page, '03-user-details', viewport);
    await shot(page, '14-role-history', viewport, {
      element: page.locator('section').filter({ hasText: 'Every grant, newest first' }),
    });
    await shot(page, '15-sessions', viewport, {
      element: page.locator('section').filter({ hasText: 'Session secrets are never shown' }),
    });

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Edit user' })
      .getByLabel('Display name')
      .fill('Bilal A. Khan');
    await shot(page, '04-edit-user-dialog', viewport, { full: false });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Reset password' }).click();
    await page
      .getByRole('dialog', { name: /^Reset the password/ })
      .getByLabel('Reason')
      .fill('Forgot password; identity confirmed by phone');
    await shot(page, '19-password-reset-confirmation', viewport, { full: false });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Reset two-step verification' }).click();
    await page
      .getByRole('dialog', { name: /^Reset two-step/ })
      .getByLabel('Reason')
      .fill('Lost phone; identity confirmed in person');
    await shot(page, '16-mfa-reset-confirmation', viewport, { full: false });
    await page.keyboard.press('Escape');

    await page.goto(`/users/${amina.id}`);
    await page.getByRole('button', { name: 'Assign role' }).click();
    const grant = page.getByRole('dialog', { name: 'Assign a role' });
    await grant.getByLabel('Role').selectOption({ label: 'Front Desk Coordinator' });
    await grant.getByLabel('Reason (optional)').fill('Covering reception on Fridays');
    await shot(page, '13-role-assignment-dialog', viewport, { full: false });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Deactivate', exact: true }).click();
    await page
      .getByRole('dialog', { name: /^Deactivate/ })
      .getByLabel('Reason')
      .fill('Contract ended');
    await shot(page, '05-deactivate-confirmation', viewport, { full: false });
    await page.keyboard.press('Escape');

    await page.close();
  }

  // Reactivation and invitation results create real one-time links (masked).
  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);
    const leaver = await createAccount([], {
      displayName: viewport === 'desktop' ? 'Khalid Rashid' : 'Noor Jahan',
      email: viewport === 'desktop' ? 'khalid.rashid@example.test' : 'noor.jahan@example.test',
    });
    await apiAs(owner.session, 'POST', `/users/${leaver.id}/deactivate`, {
      reason: 'Seasonal role ended',
    });
    await page.goto(`/users/${leaver.id}`);
    await page.getByRole('button', { name: 'Reactivate' }).click();
    const reactivate = page.getByRole('dialog', { name: /^Reactivate/ });
    await reactivate.getByLabel('Reason').fill('Returning for the new term');
    await reactivate.getByRole('button', { name: 'Reactivate account' }).click();
    await expect(page.getByRole('dialog', { name: 'Account reactivated' })).toBeVisible();
    await shot(page, '06-reactivation-result', viewport, { full: false });
    await page.getByRole('button', { name: 'Done' }).click();

    await page.goto('/invitations');
    await expect(page.getByText('Omar Farooq')).toBeVisible();
    await shot(page, '07-invitations', viewport);

    await page.getByRole('button', { name: 'Invite user' }).click();
    const dialog = page.getByRole('dialog', { name: 'Invite a user' });
    const who =
      viewport === 'desktop' ? ['Aisha Karim', 'aisha.karim'] : ['Tariq Aziz', 'tariq.aziz'];
    await dialog.getByLabel('Email address').fill(`${who[1]}@example.test`);
    await dialog.getByLabel('Name').fill(who[0] ?? '');
    await dialog.getByLabel(/^Employee/).check();
    await shot(page, '08-create-invitation', viewport, { full: false });
    await dialog.getByRole('button', { name: 'Create invitation' }).click();
    await expect(page.getByRole('dialog', { name: 'Invitation created' })).toBeVisible();
    await shot(page, '09-manual-delivery-result', viewport, { full: false });
    await page.getByRole('button', { name: 'Done' }).click();

    await page.goto('/roles');
    await expect(page.getByText('Front Desk Coordinator')).toBeVisible();
    await shot(page, '10-roles', viewport);

    await page.goto(`/roles/${frontDesk.id}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Front Desk Coordinator');
    await shot(page, '11-custom-role', viewport);
    await page.getByRole('button', { name: 'Edit role' }).click();
    await page.getByLabel('View the audit log').check();
    await shot(page, '12-permission-editor', viewport);
    await page.close();
  }

  // An Employee opening the directory, and the mobile/tablet navigation.
  const employee = await loginViaApi(ibrahim);
  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport, employee.cookie.replace('iok_session=', ''));
    await page.goto('/users');
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
    await shot(page, '17-unauthorized', viewport);
    await page.close();
  }
  for (const viewport of ['mobile', 'tablet'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);
    await page.goto('/users');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
    await shot(page, '18-admin-navigation', viewport, { full: false });
    await page.close();
  }
});

async function open(browser: Browser, viewport: ViewportName, cookieValue: string) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewport],
    deviceScaleFactor: 2,
    locale: 'en-CA',
  });
  const page = await context.newPage();
  await useSession(page, cookieValue);
  return page;
}
