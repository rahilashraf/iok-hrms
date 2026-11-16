import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { closeDb, createAccount, loginViaApi, tag } from './support/fixtures';
import { addDays, call, link, type Signed, today } from './support/scoped-world';
import {
  asg,
  buildScheduleWorld,
  duty,
  publish,
  type ScheduleWorld,
} from './support/schedule-world';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-3/batch-3.7: Coverage Board, candidate picker,
 * Overlaps, workforce-impact resolution, awaiting queue, My Schedule and notifications, from the
 * running app and API on a disposable database. Every person and program is synthetic; no
 * password, token or code appears.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-3/batch-3.7',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

test.describe.configure({ mode: 'serial' });
test.setTimeout(420_000);
test.afterAll(async () => {
  await closeDb();
});

let w: ScheduleWorld;
let huda: Signed;
const day = addDays(today, 24);

async function pageFor(browser: Browser, viewport: ViewportName, cookie: string) {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], deviceScaleFactor: 2 });
  const page = await context.newPage();
  await useSession(page, cookie);
  return { context, page };
}

async function shot(page: Page, name: string, viewport: ViewportName, full = true) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    animations: 'disabled',
    caret: 'hide',
    fullPage: full,
  });
}

test('build a synthetic coverage day', async () => {
  w = await buildScheduleWorld();
  const school = w.programs.school.id;
  const T = asg(w.people.T, 'school');
  const H = asg(w.people.H, 'school');
  // T teaches, Huda covers the first hour; another duty explores cover.
  const a = await duty(w.admin, T, day, '08:30', '12:00', 'Grade 4 class');
  const b = await duty(w.admin, H, day, '13:00', '15:30', 'Grade 6 mathematics');
  await duty(w.admin, asg(w.people.T, 'masjid'), day, '12:30', '13:30', 'Dhuhr');
  await publish(w.owner, school, day, day);
  await publish(w.owner, w.programs.masjid.id, day, day);
  const released = await call<{ id: string }>(
    w.owner,
    'POST',
    `/schedules/occurrences/${a.id}/coverage-requirements`,
    { reasonCategory: 'TRAINING', releaseState: 'RELEASED' },
    { key: true },
  );
  await call(
    w.owner,
    'POST',
    `/schedules/coverage-requirements/${released.id}/assignments`,
    {
      substituteAssignmentId: H,
      localStartTime: '08:30',
      localEndTime: '10:00',
      payArrangement: 'UNPAID_VOLUNTEER',
    },
    { key: true },
  );
  await publish(w.owner, school, day, day);
  await call(
    w.owner,
    'POST',
    `/schedules/occurrences/${b.id}/coverage-requirements`,
    { reasonCategory: 'LEAVE', releaseState: 'EXPLORING' },
    { key: true },
  );
  // A self-prepared change waiting for another publisher.
  await duty(w.selfManager, T, addDays(day, 1), '09:00', '10:00', 'Staff meeting');
  // An overlap in two programs (T: School 12:00 and Masjid 12:30).
  await duty(w.admin, T, day, '12:00', '13:00', 'Lunch supervision');
  const account = await createAccount(['EMPLOYEE'], { displayName: `Huda ${tag()}` });
  await link(account.id, w.people.H.id);
  const session = await loginViaApi(account);
  huda = { account, session, cookieValue: session.cookie.replace(/^iok_session=/, '') };
  expect(w.programs.school.id).toBeTruthy();
});

test('Coverage Board and candidate picker', async ({ browser }) => {
  const url = `/scheduling/coverage?program=${w.programs.school.id}&from=${day}&to=${day}`;
  for (const viewport of ['desktop', 'tablet', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.owner.cookieValue);
    await page.goto(url);
    await expect(page.locator('li').getByText('Exploring cover').first()).toBeVisible();
    await shot(page, 'coverage-board', viewport);
    if (viewport !== 'tablet') {
      await page.getByRole('button', { name: 'Propose a substitute' }).first().click();
      await expect(
        page.getByRole('dialog', { name: 'Propose a substitute' }).getByText('Eligible').first(),
      ).toBeVisible();
      await shot(page, 'candidate-picker', viewport, false);
    }
    await context.close();
  }
});

test('Overlaps and workforce impact', async ({ browser }) => {
  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.owner.cookieValue);
    await page.goto(`/scheduling/overlaps?person=${w.people.T.id}&from=${day}&to=${day}`);
    await expect(page.getByText(/Not approved/).first()).toBeVisible();
    await shot(page, 'overlaps', viewport);
    await context.close();
  }
  const { context, page } = await pageFor(browser, 'desktop', w.owner.cookieValue);
  await page.goto(`/workforce/people/${w.people.H.id}`);
  await page.getByRole('button', { name: new RegExp(`^End .*${w.programs.school.name}`) }).click();
  const dialog = page.getByRole('dialog', { name: 'End assignment' });
  await dialog.getByLabel('Last day (required)').fill(today);
  await dialog.getByLabel('Why it ends (required)').selectOption({ index: 1 });
  await dialog.getByLabel('Reason (required)').fill('Synthetic end');
  await dialog.getByRole('button', { name: 'End' }).click();
  await expect(
    dialog.getByRole('heading', { name: 'This change affects scheduled duties' }),
  ).toBeVisible();
  await shot(page, 'impact-resolution', 'desktop', false);
  await context.close();
});

test('Publication Centre awaiting queue', async ({ browser }) => {
  const { context, page } = await pageFor(browser, 'desktop', w.schoolManager.cookieValue);
  await page.goto('/scheduling/publication');
  await expect(page.getByText(/Waiting for a different publisher/)).toBeVisible();
  await shot(page, 'awaiting-queue', 'desktop');
  await context.close();
});

test('My Schedule and notifications', async ({ browser }) => {
  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, huda.cookieValue);
    await page.goto(`/my-schedule?from=${day}&to=${addDays(day, 6)}`);
    await expect(page.getByText(/Covering for/).first()).toBeVisible();
    await shot(page, 'my-schedule', viewport);
    await page.getByRole('button', { name: /^Notifications/ }).click();
    await expect(page.getByRole('region', { name: 'Recent notifications' })).toBeVisible();
    await shot(page, 'notification-bell', viewport, false);
    await page.goto('/notifications');
    await expect(page.getByText(/unread/).first()).toBeVisible();
    await shot(page, 'notifications', viewport);
    await context.close();
  }
  const { context, page } = await pageFor(browser, 'desktop', huda.cookieValue);
  await page.goto(`/my-schedule?view=week&date=${day}`);
  await expect(page.getByText(/Covering for/).first()).toBeVisible();
  await shot(page, 'my-schedule-week', 'desktop');
  await context.close();
});
