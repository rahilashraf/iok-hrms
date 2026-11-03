import { expect, test } from '@playwright/test';
import { closeDb, createAccount } from './support/fixtures';
import { expectDashboard, fillLogin } from './support/ui';

test.afterAll(async () => {
  await closeDb();
});

test.describe('application shell', () => {
  test('desktop: the sidebar collapses to icons and remembers it', async ({ page }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Desk User' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Desk User');
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    await expect(sidebar).toHaveCSS('width', '256px');
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(sidebar).toHaveCSS('width', '72px');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
    await page.getByRole('button', { name: 'Expand sidebar' }).click();
    await expect(sidebar).toHaveCSS('width', '256px');
  });

  test('mobile: drawer navigation with focus management and no horizontal overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Mobile User' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Mobile User');
    await expect(page.getByRole('complementary', { name: 'Sidebar' })).toBeHidden();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    const opener = page.getByRole('button', { name: 'Open navigation' });
    await opener.click();
    const drawer = page.getByRole('dialog', { name: 'Navigation' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Close navigation' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(opener).toBeFocused();

    await opener.click();
    await drawer.getByRole('link', { name: 'Dashboard' }).click();
    await expect(drawer).toBeHidden();
  });

  test('account menu is keyboard accessible', async ({ page }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Menu User' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Menu User');
    const button = page.getByRole('button', { name: /Menu User/ });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeFocused();
    await expect(page.getByRole('menu')).toContainText(user.email);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(button).toBeFocused();
  });
});
