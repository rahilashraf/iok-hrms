import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { trivialPinReason } from '@iok/contracts';
import { expect, type Page, test } from '@playwright/test';
import {
  type AttendanceWorld,
  buildAttendanceWorld,
  drainDerivation,
  manualEvent,
} from './support/attendance-world';
import { closeDb, db } from './support/fixtures';
import { today } from './support/scoped-world';
import { appAlert, settled, useSession } from './support/ui';
import { localInstant } from '../src/lib/attendance';

/**
 * Phase 4.8 F1: attendance foundation and day views against the real API, the production web
 * build and a disposable database. Synthetic people and accounts only (attendance-world.ts).
 *
 * Covers: My Attendance (today and a past day), the Person-day view as an ORGANIZATION reader
 * (FULL) and as a PROGRAM reader (CLIPPED: no other program's duties, totals or names), the
 * age-protected Person (indistinguishable from missing for the program reader), the correction
 * request and kiosk PIN forms, the recompute-pending state, navigation, keyboard use, axe
 * (WCAG 2.0–2.2 A/AA) at desktop, tablet, phone and 320 CSS px, and no horizontal scrolling.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
  narrow: { width: 320, height: 640 },
} as const;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let w: AttendanceWorld;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  w = await buildAttendanceWorld();
});

test.afterAll(async () => {
  await closeDb();
});

async function axe(page: Page, label: string): Promise<string[]> {
  await page.waitForLoadState('networkidle');
  const result = await new AxeBuilder({ page: await settled(page) }).withTags(TAGS).analyze();
  return result.violations.map(
    (v) =>
      `${label}: ${v.id} (${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(' | ')})`,
  );
}

async function noHorizontalScroll(page: Page, label: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `${label} scrolls horizontally`).toBeLessThanOrEqual(0);
}

const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-CA', {
    timeZone: 'America/Toronto',
    hour: 'numeric',
    minute: '2-digit',
  });

test('an employee sees their own day today, with the open session and the navigation', async ({
  page,
}) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance');
  await expect(page.getByRole('heading', { level: 1, name: 'My Attendance' })).toBeVisible();
  await expect(page.getByTestId('current-status')).toContainText('Clocked in since');
  // The open session is shown as open, never closed by the client.
  await expect(page.getByTestId('timeline-list')).toContainText('not clocked out');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'My Attendance' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // SELF only: no attendance administration.
  await expect(nav.getByRole('link', { name: 'Attendance', exact: true })).toHaveCount(0);
  await page.goto('/attendance');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

test('an employee sees a past day: worked and scheduled separately, duties and breaks', async ({
  page,
}) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto(`/my-attendance?date=${w.yesterday}`);
  const list = page.getByTestId('timeline-list');
  await expect(list).toContainText('Morning class');
  await expect(list).toContainText('Afternoon caretaking');
  await expect(list).toContainText(timeOf(localIso(w.yesterday, '08:55')));
  await expect(list).toContainText(`Break ${timeOf(localIso(w.yesterday, '12:00'))}`);
  const totals = page.getByLabel('Day totals');
  await expect(totals.getByText('Worked', { exact: true })).toBeVisible();
  await expect(totals.getByText('Scheduled', { exact: true })).toBeVisible();
  await expect(totals).toContainText('Scheduled time, not time worked');
  // 08:55–16:10 with a 30-minute unpaid break: 6 h 45 min net, as derived by the API.
  await expect(totals).toContainText('6 h 45 min');
  await expect(page.getByText('Partial view')).toHaveCount(0);
  await expect(page.getByTestId('current-status')).toHaveCount(0);
});

test('an employee sends a correction request once, with validation first', async ({ page }) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto(`/my-attendance?date=${w.yesterday}`);
  await page.getByRole('button', { name: "Something's wrong" }).click();
  const dialog = page.getByRole('dialog', { name: 'Report a problem with this day' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Send request' }).click();
  await expect(dialog.getByText('Choose which punch is missing.')).toBeVisible();
  await expect(dialog.getByText('Enter the time of the missing punch.')).toBeVisible();
  await dialog.getByLabel('Missing punch').selectOption('BREAK_START');
  await dialog.getByLabel('Time').fill('14:30');
  await dialog.getByLabel('Details').fill('Second break was not recorded at the kiosk');
  await dialog.getByRole('button', { name: 'Send request' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Your request was sent')).toBeVisible();
  const rows = await db().query<{ kind: string; proposed: { occurredAt: string } }>(
    `SELECT kind, proposed FROM attendance_correction_requests WHERE person_id = $1`,
    [w.worker.id],
  );
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0]?.kind).toBe('MISSING_PUNCH');
  expect(Date.parse(rows.rows[0]?.proposed.occurredAt ?? '')).toBe(
    Date.parse(localIso(w.yesterday, '14:30')),
  );
});

test('an employee sets a kiosk PIN with password and authenticator code', async ({ page }) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance');
  await page.getByRole('link', { name: 'Kiosk PIN' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Kiosk PIN' })).toBeVisible();
  // A trivial PIN is refused before anything is sent.
  await page.getByLabel('Current password').fill(w.employee.account.password);
  await page.getByLabel('Authenticator code').fill('000000');
  await page.getByLabel('New PIN', { exact: true }).fill('123456');
  await page.getByLabel('Confirm new PIN').fill('123456');
  await page.getByRole('button', { name: 'Save PIN' }).click();
  await expect(page.getByText('The PIN must not be a run of consecutive digits.')).toBeVisible();

  // The PIN fields are masked text, never password fields a browser would save as the password.
  const newPin = page.getByLabel('New PIN', { exact: true });
  await expect(newPin).toHaveAttribute('type', 'text');
  expect(
    await newPin.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-text-security')),
  ).toBe('disc');

  const pin = nonTrivialPin(w.attendanceNumber);
  await page.getByLabel('Authenticator code').fill(await w.employee.phone!.code());
  await page.getByLabel('New PIN', { exact: true }).fill(pin);
  await page.getByLabel('Confirm new PIN').fill(pin);
  await page.getByRole('button', { name: 'Save PIN' }).click();
  await expect(page.getByText('Your kiosk PIN was changed')).toBeVisible();
  await expect(page.getByText(`attendance number ${w.attendanceNumber}`)).toBeVisible();
  // Nothing secret is kept in the form or in browser storage.
  await expect(page.getByLabel('New PIN', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Current password')).toHaveValue('');
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(stored).not.toContain(pin);
  expect(stored).not.toContain(w.worker.id);
});

test('an organization reader sees the FULL day with both programs', async ({ page }) => {
  await useSession(page, w.owner.cookieValue);
  await page.goto(`/workforce/people/${w.worker.id}`);
  await page.getByRole('link', { name: 'View attendance' }).click();
  await expect(page).toHaveURL(new RegExp(`/attendance/people/${w.worker.id}`));
  await page.getByLabel('Go to date').fill(w.yesterday);
  await expect(page.getByText('Partial view')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(w.worker.name);
  const table = page.getByRole('table', { name: 'Time by assignment' });
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table).toContainText(w.programs.a.name);
  await expect(table).toContainText(w.programs.b.name);
  await expect(page.getByTestId('timeline-list')).toContainText('Afternoon caretaking');
  await expect(page.getByLabel('Day totals')).toContainText('6 h 45 min');
});

test('a program reader sees only the CLIPPED part of the day, nothing of the other program', async ({
  page,
}) => {
  await useSession(page, w.programReader.cookieValue);
  await page.goto('/attendance');
  await expect(page.getByRole('heading', { level: 1, name: 'Attendance' })).toBeVisible();
  await expect(
    page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Attendance', exact: true }),
  ).toBeVisible();
  await page.goto(`/attendance/people/${w.worker.id}?date=${w.yesterday}`);
  await expect(page.getByText('Partial view')).toBeVisible();
  const table = page.getByRole('table', { name: 'Time by assignment' });
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table).toContainText(w.programs.a.name);
  const main = page.getByRole('main');
  await expect(page.getByTestId('timeline-list')).toContainText('Morning class');
  await expect(main).not.toContainText('Afternoon caretaking');
  await expect(main).not.toContainText(w.programs.b.name);
  // No Person-level totals: only the clipped figure the API sent.
  await expect(page.getByLabel('Day totals')).toHaveCount(0);
  await expect(main).toContainText('Clocked time within duties you can see');
  await expect(main).not.toContainText('Unscheduled time');
});

test('the age-protected Person is not available to the program reader, but is to the owner', async ({
  page,
}) => {
  await useSession(page, w.programReader.cookieValue);
  await page.goto(`/attendance/people/${w.minor.id}?date=${w.yesterday}`);
  await expect(page.getByText('This attendance is not available')).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText('Minortest');
  // Same as a Person that does not exist.
  await page.goto(`/attendance/people/00000000-0000-4000-8000-000000000000?date=${w.yesterday}`);
  await expect(page.getByText('This attendance is not available')).toBeVisible();

  await page.context().clearCookies();
  await useSession(page, w.owner.cookieValue);
  await page.goto(`/attendance/people/${w.minor.id}?date=${w.yesterday}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Minortest');
  await expect(page.getByText('No attendance has been recorded for this day.')).toBeVisible();
});

test('a pending recalculation is shown, then cleared after derivation', async ({ page }) => {
  // New evidence (a break on today's open session) queues a recalculation; the job is not run yet.
  await manualEvent(
    w.owner,
    w.worker.id,
    'BREAK_START',
    new Date(Date.now() - 5_000).toISOString(),
  );
  await useSession(page, w.owner.cookieValue);
  await page.goto(`/attendance/people/${w.worker.id}`);
  await expect(page.getByText('Recalculating', { exact: true })).toBeVisible();
  await drainDerivation();
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('Recalculating', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('timeline-list')).toContainText('not ended');

  // The employee's own view now reports the break.
  await page.context().clearCookies();
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance');
  await expect(page.getByTestId('current-status')).toContainText('On break since');
});

test('keyboard: day navigation and the correction dialog work without a mouse', async ({
  page,
}) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto(`/my-attendance?date=${w.yesterday}`);
  await page.getByRole('button', { name: 'Next day' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`date=${today}`));
  await expect(page.getByTestId('current-status')).toBeVisible();
  await page.getByRole('button', { name: 'Previous day' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`date=${w.yesterday}`));
  await expect(page.getByTestId('timeline-list')).toContainText('Morning class');
  await expect(page.getByTestId('current-status')).toHaveCount(0);
  const report = page.getByRole('button', { name: "Something's wrong" });
  await report.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Report a problem with this day' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(report).toBeFocused();
});

test('accessibility and reflow at desktop, tablet, phone and 320 px', async ({ page }) => {
  test.setTimeout(300_000);
  const failures: string[] = [];
  for (const [name, size] of Object.entries(VIEWPORTS)) {
    await page.setViewportSize(size);
    await page.context().clearCookies();
    await useSession(page, w.employee.cookieValue);
    for (const path of [
      `/my-attendance?date=${w.yesterday}`,
      '/my-attendance',
      '/my-attendance/pin',
    ]) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      failures.push(...(await axe(page, `${name} employee ${path}`)));
      await noHorizontalScroll(page, `${name} ${path}`);
    }
    await page.goto(`/my-attendance?date=${w.yesterday}`);
    await page.getByRole('button', { name: "Something's wrong" }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    failures.push(...(await axe(page, `${name} correction dialog`)));
    await page.keyboard.press('Escape');

    await page.context().clearCookies();
    await useSession(page, w.programReader.cookieValue);
    for (const path of [`/attendance/people/${w.worker.id}?date=${w.yesterday}`, '/attendance']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      failures.push(...(await axe(page, `${name} program ${path}`)));
      await noHorizontalScroll(page, `${name} ${path}`);
    }
    await page.context().clearCookies();
    await useSession(page, w.owner.cookieValue);
    await page.goto(`/attendance/people/${w.worker.id}?date=${w.yesterday}`);
    await expect(page.getByLabel('Day totals')).toBeVisible();
    failures.push(...(await axe(page, `${name} owner person day`)));
    await noHorizontalScroll(page, `${name} owner person day`);
    // The graphic timeline is a wide-screen aid only; the text lists are always present.
    await expect(page.getByTestId('timeline-list')).toBeVisible();
    await expect(page.getByTestId('timeline-graphic')).toBeVisible({
      visible: size.width >= 768,
    });
  }
  expect(failures).toEqual([]);
  expect(await appAlert(page).count()).toBe(0);
});

function localIso(date: string, time: string): string {
  const r = localInstant(date, time);
  if (!r.ok) throw new Error(`no such local time ${date} ${time}`);
  return r.iso;
}

/** A random PIN that passes the published rules (never a fixed PIN in source). */
function nonTrivialPin(attendanceNumber: string): string {
  for (;;) {
    const candidate = String(randomInt(0, 1_000_000)).padStart(6, '0');
    if (!trivialPinReason(candidate, attendanceNumber)) return candidate;
  }
}
