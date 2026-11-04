import { expect, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  enrollViaApi,
  grantRole,
  revokeSessions,
  TestAuthenticator,
  totp,
} from './support/fixtures';
import { appAlert, expectDashboard, fillLogin, setupKey } from './support/ui';

/**
 * Full-stack sign-in flows: real browser → this app's same-origin proxy → real API →
 * disposable PostgreSQL database. Nothing is mocked.
 */
test.afterAll(async () => {
  await closeDb();
});

test.describe('sign-in', () => {
  test('protected pages send signed-out visitors to sign in', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });

  test('validates the form before calling the API', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Enter your email address.')).toBeVisible();
    await expect(page.getByText('Enter your password.')).toBeVisible();
    await expect(page.getByLabel('Email address')).toHaveAttribute('aria-invalid', 'true');
    await page.getByLabel('Email address').fill('not-an-email');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Enter a valid email address.')).toBeVisible();
  });

  test('wrong credentials: one generic message, password cleared, no session', async ({
    page,
    context,
  }) => {
    const user = await createAccount(['EMPLOYEE']);
    await fillLogin(page, { email: user.email, password: `${user.password}x` });
    await expect(appAlert(page)).toContainText('Sign-in failed');
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    expect((await context.cookies()).some((c) => c.name === 'iok_session')).toBe(false);
    // Unknown accounts look exactly the same.
    await fillLogin(page, { email: 'nobody@example.test', password: user.password });
    await expect(appAlert(page)).toContainText('Sign-in failed');
  });

  test('keyboard only: tab order and Enter submit; show/hide password toggle', async ({ page }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Keyboard User' });
    await page.goto('/login');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Email address')).toBeFocused();
    await page.keyboard.type(user.email);
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
    await page.keyboard.type(user.password);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Show password' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text');
    await page.getByLabel('Password', { exact: true }).press('Enter');
    await expectDashboard(page, 'Keyboard User');
  });

  test('Employee without MFA signs in with a password, sees only their modules, and signs out', async ({
    page,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Amina Employee' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Amina Employee');
    await expect(page.getByText('Off (optional)')).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(nav.getByText(/^Leave/)).toBeVisible();
    // Not exposed to an Employee.
    await expect(nav.getByRole('link', { name: 'Users' })).toHaveCount(0);
    await expect(nav.getByText('Administration')).toHaveCount(0);
    await expect(nav.getByText('Compensation & Payroll')).toHaveCount(0);
    // Later-phase modules are not links.
    await expect(nav.getByRole('link', { name: /Leave/ })).toHaveCount(0);

    // Already signed in: /login goes straight back to the app.
    await page.goto('/login');
    await expectDashboard(page, 'Amina Employee');

    await page.getByRole('button', { name: /Amina Employee/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login\?reason=signed-out/);
    await expect(page.getByText('You have been signed out.')).toBeVisible();
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
  });
});

test.describe('multi-factor authentication', () => {
  test('a privileged account must enrol at first sign-in, then sees recovery codes once', async ({
    page,
    context,
  }) => {
    const admin = await createAccount(['ADMIN'], { displayName: 'Bilal Admin' });
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/enroll$/);
    await expect(
      page.getByText('Two-step verification is required for your account'),
    ).toBeVisible();
    // Google Authenticator is the official app; no other app is recommended.
    await expect(page.getByText(/IOK HRMS uses Google Authenticator/)).toBeVisible();
    await expect(page.locator('main')).not.toContainText(/Microsoft|1Password/);
    // No session yet: the app is not reachable.
    expect((await context.cookies()).some((c) => c.name === 'iok_session')).toBe(false);

    await page.getByRole('button', { name: 'Set up Google Authenticator' }).click();
    await expect(
      page.getByRole('heading', { name: '1. Scan this QR code with Google Authenticator' }),
    ).toBeVisible();
    await expect(page.getByText(/choose Scan a QR code/)).toBeVisible();
    await expect(page.getByText(/Enter a setup key/)).toBeVisible();
    await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
    const key = await setupKey(page);
    expect(key).toMatch(/^[A-Z2-7]{32}$/);

    await page.getByLabel('6-digit code').fill('000000');
    await page.getByRole('button', { name: 'Confirm and continue' }).click();
    await expect(appAlert(page)).toContainText('Attempts remaining');

    await page.getByLabel('6-digit code').fill(totp(key));
    await page.getByRole('button', { name: 'Confirm and continue' }).click();
    await expect(page).toHaveURL(/\/login\/recovery-codes$/);
    const codes = page.locator('[data-secret="recovery-codes"] li');
    await expect(codes).toHaveCount(10);
    const continueButton = page.getByRole('button', { name: 'Continue to IOK HRMS' });
    await expect(continueButton).toBeDisabled();
    await page.getByLabel(/I have stored my recovery codes/).check();
    await continueButton.click();
    await expectDashboard(page, 'Bilal Admin');
    await expect(page.getByText('On', { exact: true })).toBeVisible();
    await expect(page.getByText('10 of 10')).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Users' }),
    ).toBeVisible();

    // Codes are not kept anywhere: going back to the page shows nothing.
    await page.goto('/login/recovery-codes');
    await expect(page).toHaveURL(/\/$/);
    const storage = await page.evaluate(
      () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
    );
    expect(storage).not.toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}/);
  });

  test('verification: wrong code shows attempts remaining; right code signs in', async ({
    page,
  }) => {
    const owner = await createAccount(['OWNER'], { displayName: 'Olivia Owner' });
    const phone = new TestAuthenticator((await enrollViaApi(owner)).secret);
    await fillLogin(page, owner);
    await expect(page).toHaveURL(/\/login\/verify$/);
    await expect(page.getByText('Sign-in not complete')).toBeVisible();
    // A challenge is not a session.
    await page.goto('/');
    await expect(page).toHaveURL(/\/login/);

    await fillLogin(page, owner);
    await page.getByLabel('Authentication code').fill('000000');
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(appAlert(page)).toContainText('Attempts remaining for this sign-in: 4');
    // A step after the one used for enrollment (the API rejects replays).
    await page.getByLabel('Authentication code').fill(await phone.code());
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expectDashboard(page, 'Olivia Owner');
  });

  test('recovery-code sign-in works once', async ({ page }) => {
    const payroll = await createAccount(['PAYROLL_STAFF'], { displayName: 'Carla Payroll' });
    const { recoveryCodes } = await enrollViaApi(payroll);
    await fillLogin(page, payroll);
    await page.getByRole('link', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(recoveryCodes[0] ?? '');
    await page.getByRole('button', { name: 'Sign in with recovery code' }).click();
    await expectDashboard(page, 'Carla Payroll');
    await expect(page.getByText('9 of 10')).toBeVisible();

    await page.getByRole('button', { name: /Carla Payroll/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    // Wait for sign-out to finish: navigating away first can cancel the logout request,
    // and /login sends a still-signed-in user back to the dashboard.
    await expect(page).toHaveURL(/\/login\?reason=signed-out/);
    await fillLogin(page, payroll);
    await page.getByRole('link', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(recoveryCodes[0] ?? '');
    await page.getByRole('button', { name: 'Sign in with recovery code' }).click();
    await expect(appAlert(page)).toContainText('Recovery code not accepted');
  });

  test('a challenge lives only in memory: reloading the step returns to sign in', async ({
    page,
  }) => {
    const owner = await createAccount(['OWNER']);
    await enrollViaApi(owner);
    await fillLogin(page, owner);
    await expect(page).toHaveURL(/\/login\/verify$/);
    await page.reload();
    await expect(page).toHaveURL(/\/login\?reason=challenge-expired/);
    await expect(page.getByText('That sign-in step expired')).toBeVisible();
    const storage = await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    );
    expect(storage).toBe('{}');
  });

  test('a password-only session that becomes privileged cannot use the app until MFA', async ({
    page,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Rising Employee' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Rising Employee');
    await grantRole(user.id, 'ADMIN');
    await page.reload();
    await expect(page).toHaveURL(/\/login\?reason=mfa/);
    await expect(page.getByText('requires additional verification')).toBeVisible();
    await fillLogin(page, user);
    await expect(page).toHaveURL(/\/login\/enroll$/);
  });
});

test.describe('sessions', () => {
  test('a revoked or expired session sends the user back to sign in', async ({ page }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Session User' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Session User');
    await revokeSessions(user.id);
    // Returning to the tab re-checks the session.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page).toHaveURL(/\/login\?reason=expired/);
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
  });
});
