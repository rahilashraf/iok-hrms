import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { closeDb } from './support/fixtures';
import { buildKioskWorld, newKioskDevice } from './support/kiosk-world';

/**
 * Screenshot evidence for the kiosk employee ID entry hotfix, in
 * docs/screenshots/hotfix/kiosk-id-entry/after (before/ was taken with this script on main
 * e4e81f1, before the fix): the ID step (empty, partial, ten digits with leading zeros), the
 * generic refusal, and the PIN step (incomplete and complete), on Samsung Galaxy Tab A class
 * tablets in CSS pixels, portrait 800×1280 and landscape 1280×800. A synthetic test device and
 * synthetic digits only: the typed IDs are not issued to anyone and PIN digits are masked.
 */
const OUT =
  process.env.KIOSK_SHOT_DIR ??
  join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../docs/screenshots/hotfix/kiosk-id-entry/after',
  );
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  portrait: { width: 800, height: 1280 },
  landscape: { width: 1280, height: 800 },
} as const;

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);

test.afterAll(async () => {
  await closeDb();
});

async function shot(page: Page, name: string, viewport: keyof typeof VIEWPORTS) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
}

async function typeDigits(page: Page, digits: string) {
  for (const d of digits) await page.getByRole('button', { name: `digit ${d}` }).click();
}

test('kiosk ID entry screenshots', async ({ browser }) => {
  const world = await buildKioskWorld();
  const device = await newKioskDevice(world);
  const context = await browser.newContext({
    viewport: VIEWPORTS.portrait,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto('/kiosk');
  await page.getByLabel('Enrollment code').fill(device.code);
  await page.getByRole('button', { name: 'Set up' }).click();
  const heading = page.getByText('Enter your employee ID');
  await expect(heading).toBeVisible();

  for (const viewport of ['portrait', 'landscape'] as const) {
    await page.setViewportSize(VIEWPORTS[viewport]);
    await shot(page, '1-id-empty', viewport);
    await typeDigits(page, '0012');
    await shot(page, '2-id-partial', viewport);
    await typeDigits(page, '345678');
    await shot(page, '3-id-ten-digits', viewport);
    for (let i = 0; i < 10; i++) {
      await page.getByRole('button', { name: 'Delete last digit' }).click();
    }
    // An all-zero ID: refused on the pad with the generic message.
    await typeDigits(page, '00000');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await shot(page, '4-id-refused', viewport);
    await typeDigits(page, world.attendanceNumber);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Enter your PIN')).toBeVisible();
    await typeDigits(page, '000');
    await shot(page, '5-pin-incomplete', viewport);
    await typeDigits(page, '000');
    await shot(page, '6-pin-complete', viewport);
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(heading).toBeVisible();
  }
  await context.close();
});
