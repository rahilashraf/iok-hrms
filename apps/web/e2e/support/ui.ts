import { expect, type Page } from '@playwright/test';
import { WEB_ORIGIN } from '../env';
import type { Account } from './fixtures';

export async function fillLogin(page: Page, account: Pick<Account, 'email' | 'password'>) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export async function expectDashboard(page: Page, displayName: string) {
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    `Welcome, ${displayName.split(' ')[0] ?? displayName}`,
  );
}

/** Read the manual setup key shown during enrollment (test-only: to act as the phone). */
export async function setupKey(page: Page): Promise<string> {
  const text = await page.locator('[data-secret="setup-key"]').innerText();
  return text.replace(/\s+/g, '');
}

/** The app's alert (excluding Next.js's own route announcer, which also has role="alert"). */
export function appAlert(page: Page) {
  return page.locator('[role="alert"]:not(#__next-route-announcer__)');
}

/**
 * Put an existing API session (created through the real sign-in and MFA flow) into a
 * browser context, as if the person had just signed in on this device.
 */
export async function useSession(page: Page, cookieValue: string) {
  await page
    .context()
    .addCookies([
      { name: 'iok_session', value: cookieValue, url: WEB_ORIGIN, httpOnly: true, sameSite: 'Lax' },
    ]);
}
