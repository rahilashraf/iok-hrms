import { expect, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  invitationLink,
  NEW_PASSWORD,
  ownerSession,
  resetLink,
} from './support/fixtures';
import { appAlert, expectDashboard, fillLogin } from './support/ui';

test.afterAll(async () => {
  await closeDb();
});

test.describe('one-time links', () => {
  test('activation: masked account, fragment removed, policy errors, success, then normal sign-in', async ({
    page,
  }) => {
    const owner = await ownerSession();
    const { email, url } = await invitationLink(owner, 'Nadia Newcomer');
    await page.goto(url.replace('http://localhost:3100', ''));
    await expect(page.getByText('n••••@example.test')).toBeVisible();
    // The token never stays in the address bar or history.
    expect(page.url()).not.toContain('#');
    expect(page.url()).not.toContain('token');

    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Confirm new password').fill(`${NEW_PASSWORD}x`);
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByText('The passwords do not match.')).toBeVisible();

    // Rejected by the API's password policy (common password).
    await page.getByLabel('New password', { exact: true }).fill('password1234');
    await page.getByLabel('Confirm new password').fill('password1234');
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByLabel('New password', { exact: true })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    await expect(page.locator('p[id$="-error"]').first()).toContainText(/password/i);

    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Confirm new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Activate account' }).click();
    await expect(page.getByText('Your account is active')).toBeVisible();
    // Activation does not sign anyone in.
    await page.getByRole('link', { name: 'Continue to sign in' }).click();
    await expect(
      page.getByText('Your account is active. Sign in with your new password.'),
    ).toBeVisible();
    await fillLogin(page, { email, password: NEW_PASSWORD });
    await expectDashboard(page, 'Nadia Newcomer');

    // The link is single use.
    await page.goto(url.replace('http://localhost:3100', ''));
    await expect(page.getByText('This invitation link cannot be used')).toBeVisible();
  });

  test('invalid and missing links show a clear error', async ({ page }) => {
    await page.goto(`/activate#token=${'A'.repeat(43)}`);
    await expect(page.getByText('This invitation link cannot be used')).toBeVisible();
    await page.goto('/reset-password');
    await expect(page.getByText('This reset link cannot be used')).toBeVisible();
  });

  test('administrator reset: new password works, the old one does not', async ({ page }) => {
    const owner = await ownerSession();
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Rita Reset' });
    const url = await resetLink(owner, user.id);
    await page.goto(url.replace('http://localhost:3100', ''));
    await expect(page.getByText(/r••••@example\.test/)).toBeVisible();
    expect(page.url()).not.toContain('#');
    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Confirm new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Set new password' }).click();
    await expect(page.getByText('Your password was changed')).toBeVisible();

    await fillLogin(page, user);
    await expect(appAlert(page)).toContainText('Sign-in failed');
    await fillLogin(page, { email: user.email, password: NEW_PASSWORD });
    await expectDashboard(page, 'Rita Reset');
  });
});
