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

/**
 * Batch 3.8 (test reliability): waits until every running CSS animation and transition on the
 * page has finished, then returns the page, so an accessibility scan sees the settled state.
 * Buttons animate their colours (`transition-colors`); a scan taken in the ~150 ms after a
 * button becomes enabled measured its colour mid-transition (2.93:1) — the cause of the
 * intermittent Batch 3.6 Publication Centre axe failure. Nothing is skipped: axe still checks
 * every element, in its final state.
 */
export async function settled(page: Page): Promise<Page> {
  await page.evaluate(async () => {
    await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)));
  });
  return page;
}
