import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  enrollViaApi,
  roleId,
  signedInAccount,
} from './support/fixtures';
import { fillLogin, useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-1/batch-9 (audit viewer and security
 * states), from the running app and API. Every event shown was produced by real API calls
 * with synthetic accounts; one-time links and secrets never appear.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-1/batch-9',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

async function open(browser: Browser, viewport: ViewportName, cookieValue?: string) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewport],
    deviceScaleFactor: 2,
    locale: 'en-CA',
  });
  const page = await context.newPage();
  if (cookieValue) await useSession(page, cookieValue);
  return page;
}

async function shot(page: Page, name: string, viewport: ViewportName, full = true) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  if (full) await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    fullPage: full,
    animations: 'disabled',
    caret: 'hide',
    mask: [page.locator('[data-secret]')],
    maskColor: '#c9ced6',
  });
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

test('audit log screenshots', async ({ browser }) => {
  const owner = await signedInAccount(['OWNER'], {
    displayName: 'Mariam Siddiqui',
    email: 'mariam.siddiqui@example.test',
  });
  const admin = await signedInAccount(['ADMIN'], {
    displayName: 'Bilal Khan',
    email: 'bilal.khan@example.test',
  });
  const amina = await createAccount(['EMPLOYEE'], {
    displayName: 'Amina Rahman',
    email: 'amina.rahman@example.test',
  });
  const yusuf = await createAccount(['EMPLOYEE'], {
    displayName: 'Yusuf Ali',
    email: 'yusuf.ali@example.test',
  });

  // Real audited activity.
  await apiAs(owner.session, 'POST', '/invitations', {
    email: 'omar.farooq@example.test',
    displayName: 'Omar Farooq',
    roles: [{ roleId: await roleId('EMPLOYEE'), scopeType: 'SELF' }],
    reason: 'New Weekend School teacher',
  });
  await apiAs(owner.session, 'POST', '/access/grants', {
    userId: amina.id,
    roleId: await roleId('ADMIN'),
    scopeType: 'ORGANIZATION',
    reason: 'Office cover during term',
  });
  await apiAs(owner.session, 'POST', `/users/${yusuf.id}/deactivate`, {
    reason: 'Left the organisation',
  });
  for (let i = 0; i < 2; i += 1) {
    await fetch('http://127.0.0.1:3101/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3100' },
      body: JSON.stringify({ email: 'amina.rahman@example.test', password: 'not-the-password' }),
    });
  }
  // An Admin trying to grant Owner: refused and audited.
  await apiAs(admin.session, 'POST', '/access/grants', {
    userId: amina.id,
    roleId: await roleId('OWNER'),
    scopeType: 'ORGANIZATION',
  });

  for (const viewport of ['desktop', 'tablet', 'mobile'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);
    await page.goto('/audit');
    await expect(page.getByText(/events? shown/)).toBeVisible();
    await shot(page, '01-audit-log', viewport);
    await page.close();
  }

  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);
    await page.goto('/audit?category=auth&outcome=FAILURE');
    await expect(page.getByText(/events? shown/)).toBeVisible();
    await shot(page, '02-audit-filters', viewport);

    await page.goto('/audit?category=access');
    await expect(page.getByText(/events? shown/)).toBeVisible();
    const target =
      viewport === 'desktop'
        ? page
            .locator('tr')
            .filter({ hasText: 'Privilege escalation blocked' })
            .getByRole('button', { name: /^Details/ })
        : page.locator('li button').filter({ hasText: 'Privilege escalation blocked' });
    await target.first().click();
    await expect(page.getByRole('dialog', { name: 'Privilege escalation blocked' })).toBeVisible();
    await shot(page, '03-audit-event-details', viewport, false);
    await page.keyboard.press('Escape');

    await page.goto('/audit?category=identity');
    const grantRow =
      viewport === 'desktop'
        ? page
            .locator('tr')
            .filter({ hasText: 'Account deactivated' })
            .getByRole('button', { name: /^Details/ })
        : page.locator('li button').filter({ hasText: 'Account deactivated' });
    await grantRow.first().click();
    await expect(page.getByRole('dialog', { name: 'Account deactivated' })).toBeVisible();
    await shot(page, '04-audit-event-reason', viewport, false);
    await page.keyboard.press('Escape');

    await page.goto('/audit?action=identity.user.updated&from=2020-01-01&to=2020-01-31');
    await expect(page.getByText('No events match these filters')).toBeVisible();
    await shot(page, '05-audit-empty', viewport);
    await page.close();

    const adminPage = await open(browser, viewport, admin.cookieValue);
    await adminPage.goto('/audit');
    await expect(adminPage.getByText("You don't have access to this page")).toBeVisible();
    await shot(adminPage, '06-audit-access-denied', viewport);
    await adminPage.close();
  }

  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport, owner.cookieValue);
    await page.goto('/');
    if (viewport === 'mobile') {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
      await shot(page, '07-navigation', viewport, false);
    } else {
      await shot(page, '07-navigation', viewport);
    }
    await page.close();
  }

  // Security state: an MFA step that expired while the person waited.
  const waiting = await createAccount(['ADMIN'], {
    displayName: 'Hamza Sheikh',
    email: 'hamza.sheikh@example.test',
  });
  await enrollViaApi(waiting);
  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport);
    await page.goto('/login?reason=challenge-expired');
    await expect(page.getByText('That sign-in step expired')).toBeVisible();
    await shot(page, '08-challenge-expired', viewport);
    await page.close();
  }
  void fillLogin;
});
