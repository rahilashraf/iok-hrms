import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { closeDb, createAccount, signedInAccount, totp } from './support/fixtures';
import { fillLogin, setupKey, useSession } from './support/ui';

/**
 * Batch 10 evidence (docs/screenshots/phase-1/batch-10): the screens changed by the final
 * accessibility fixes (darker `ink-subtle` text for WCAG AA contrast; brand mark semantics
 * are not visible). Running app and API, synthetic accounts; secrets masked.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-1/batch-10',
);
mkdirSync(OUT, { recursive: true });
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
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

async function shot(page: Page, name: string, viewport: ViewportName) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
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
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

test('release screenshots', async ({ browser }) => {
  const owner = await signedInAccount(['OWNER'], {
    displayName: 'Mariam Siddiqui',
    email: 'mariam.siddiqui.b10@example.test',
  });
  const amina = await createAccount(['EMPLOYEE'], {
    displayName: 'Amina Rahman',
    email: 'amina.rahman.b10@example.test',
  });

  for (const viewport of ['desktop', 'mobile'] as const) {
    const page = await open(browser, viewport);
    await page.goto('/login');
    await shot(page, '01-login', viewport);
    const admin = await createAccount(['ADMIN'], {
      displayName: `Bilal Khan`,
      email: `bilal.khan.b10.${viewport}@example.test`,
    });
    await fillLogin(page, admin);
    await page.getByRole('button', { name: 'Set up Google Authenticator' }).click();
    await page.getByLabel('6-digit code').fill(totp(await setupKey(page)));
    await page.getByRole('button', { name: 'Confirm and continue' }).click();
    await expect(page).toHaveURL(/\/login\/recovery-codes$/);
    await shot(page, '02-recovery-codes', viewport);
    await page.close();

    const app = await open(browser, viewport, owner.cookieValue);
    await app.goto('/');
    await expect(app.getByRole('heading', { name: 'Coming in later phases' })).toBeVisible();
    await shot(app, '03-dashboard', viewport);
    await app.goto(`/users/${amina.id}`);
    await expect(app.getByText('Reserved for later modules')).toBeVisible();
    await shot(app, '04-user-details', viewport);
    await app.goto('/audit');
    await expect(app.getByText(/events? shown/)).toBeVisible();
    await shot(app, '05-audit-log', viewport);
    await app.close();
  }
});
