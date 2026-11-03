import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  enrollViaApi,
  invitationLink,
  NEW_PASSWORD,
  ownerSession,
  resetLink,
  TestAuthenticator,
  totp,
} from './support/fixtures';
import { fillLogin, setupKey } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-1/batch-7 (mandatory UI rule). Captured
 * from the running app and API with synthetic accounts only. Every element carrying
 * one-time secrets ([data-secret]: QR code, setup key, recovery codes) is masked, links'
 * tokens never appear (they are removed from the address bar), and no real data exists.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-1/batch-7',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

async function newPage(browser: Browser, viewport: ViewportName): Promise<Page> {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], deviceScaleFactor: 2 });
  return context.newPage();
}

async function shot(page: Page, name: string, viewport: ViewportName) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
    mask: [page.locator('[data-secret]')],
    maskColor: '#c9ced6',
  });
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);

test.afterAll(async () => {
  await closeDb();
});

for (const viewport of ['desktop', 'mobile'] as const) {
  test(`authentication screens (${viewport})`, async ({ browser }) => {
    const page = await newPage(browser, viewport);

    // Sign in: empty, validation, wrong credentials.
    await page.goto('/login');
    await shot(page, '01-login', viewport);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await shot(page, '02-login-validation', viewport);
    const employee = await createAccount(['EMPLOYEE'], {
      displayName: 'Amina Rahman',
      email: `amina.rahman.${viewport}@example.test`,
    });
    await fillLogin(page, { email: employee.email, password: 'Not-The-Password-1' });
    await expect(page.getByText('Sign-in failed')).toBeVisible();
    await shot(page, '03-login-invalid', viewport);

    // First sign-in of a privileged account: enrollment.
    const admin = await createAccount(['ADMIN'], {
      displayName: 'Bilal Khan',
      email: `bilal.khan.${viewport}@example.test`,
    });
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/enroll$/);
    await shot(page, '04-mfa-enroll-intro', viewport);
    await page.getByRole('button', { name: 'Set up Google Authenticator' }).click();
    await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
    await shot(page, '05-mfa-enroll-setup', viewport);
    const key = await setupKey(page);
    await page.getByLabel('6-digit code').fill(totp(key));
    await page.getByRole('button', { name: 'Confirm and continue' }).click();
    await expect(page).toHaveURL(/\/login\/recovery-codes$/);
    await page.getByLabel(/I have stored my recovery codes/).check();
    await shot(page, '06-recovery-codes', viewport);
    await page.getByRole('button', { name: 'Continue to IOK HRMS' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.context().clearCookies();

    // Verification and recovery-code sign-in.
    const owner = await createAccount(['OWNER'], {
      displayName: 'Olivia Hassan',
      email: `olivia.hassan.${viewport}@example.test`,
    });
    await enrollViaApi(owner);
    await fillLogin(page, owner);
    await expect(page).toHaveURL(/\/login\/verify$/);
    await shot(page, '07-mfa-verify', viewport);
    await page.getByLabel('Authentication code').fill('000000');
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(page.getByText('Attempts remaining')).toBeVisible();
    await shot(page, '08-mfa-verify-error', viewport);
    await page.getByRole('link', { name: 'Use a recovery code' }).click();
    await shot(page, '09-recovery-code-login', viewport);

    // Activation and password reset (real links; the token is gone from the address bar).
    const fixtureOwner = await ownerSession();
    const invitation = await invitationLink(fixtureOwner, 'Nadia Siddiqui');
    await page.goto(invitation.url.replace('http://localhost:3100', ''));
    await expect(page.getByRole('button', { name: 'Activate account' })).toBeVisible();
    await shot(page, '10-activation', viewport);
    await page.getByLabel('New password', { exact: true }).fill('password1234');
    await page.getByLabel('Confirm new password').fill('password1234');
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByLabel('New password', { exact: true })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    await shot(page, '11-activation-policy-error', viewport);
    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Confirm new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByText('Your account is active')).toBeVisible();
    await shot(page, '12-activation-success', viewport);
    await page.goto('/login');
    await page.goto(invitation.url.replace('http://localhost:3100', ''));
    await expect(page.getByText('This invitation link cannot be used')).toBeVisible();
    await shot(page, '13-link-invalid', viewport);

    const resetUser = await createAccount(['EMPLOYEE'], {
      displayName: 'Rita Ahmed',
      email: `rita.ahmed.${viewport}@example.test`,
    });
    await page.goto(
      (await resetLink(fixtureOwner, resetUser.id)).replace('http://localhost:3100', ''),
    );
    await expect(page.getByRole('button', { name: 'Set new password' })).toBeVisible();
    await shot(page, '14-password-reset', viewport);
    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Confirm new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Set new password' }).click();
    await expect(page.getByText('Your password was changed')).toBeVisible();
    await shot(page, '15-password-reset-success', viewport);
    await page.context().close();
  });
}

test('application shell and dashboard', async ({ browser }) => {
  const employee = await createAccount(['EMPLOYEE'], {
    displayName: 'Amina Rahman',
    email: 'amina.rahman.shell@example.test',
  });
  const admin = await createAccount(['ADMIN'], {
    displayName: 'Bilal Khan',
    email: 'bilal.khan.shell@example.test',
  });
  const phone = new TestAuthenticator((await enrollViaApi(admin)).secret);

  for (const viewport of ['desktop', 'tablet', 'mobile'] as const) {
    const page = await newPage(browser, viewport);
    await fillLogin(page, employee);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome, Amina');
    await shot(page, '20-dashboard-employee', viewport);
    if (viewport === 'desktop') {
      await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      await shot(page, '21-dashboard-sidebar-collapsed', viewport);
      await page.getByRole('button', { name: 'Expand sidebar' }).click();
      await page.getByRole('button', { name: /Amina Rahman/ }).click();
      await shot(page, '22-account-menu', viewport);
    } else {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
      await page.screenshot({
        path: join(OUT, `23-navigation-drawer-${viewport}.png`),
        animations: 'disabled',
      });
    }
    await page.context().close();
  }

  // A privileged account: more navigation, MFA on (signed in through verification).
  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await newPage(browser, viewport);
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/verify$/);
    await page.getByLabel('Authentication code').fill(await phone.code());
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome, Bilal');
    await shot(page, '24-dashboard-admin', viewport);
    await page.context().close();
  }
});
