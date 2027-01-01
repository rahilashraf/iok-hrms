import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { drainDerivation } from './support/attendance-world';
import { closeDb, db } from './support/fixtures';
import {
  buildPresenceWorld,
  type Kiosker,
  localTime,
  type PresenceWorld,
  publishDhuhrToday,
} from './support/presence-world';
import { addDays, call, today } from './support/scoped-world';
import { settled, useSession } from './support/ui';

/**
 * Imam PRESENCE exception, Stage 1 (decisions approved 2027-01-01): automatic TIMED coverage of
 * Salah duties, against the real API and the production build of the web app. Synthetic people,
 * locations and a test kiosk device only.
 *
 * One Dhuhr duty today at the hall, starting about two minutes after the fixtures are built.
 * `mixed` (teacher TIMED + Imam PRESENCE) clocks in at the hall kiosk before it starts; once the
 * start has passed, the open session covers it (provisionally, D1; same location, D3). `imam`
 * (PRESENCE only) confirms it directly at the kiosk. Tests run in order on one enrolled tablet;
 * the first waits (in real time) for the scheduled start.
 *
 * The duty lies in today's local date: the suite needs the organization's local time to be
 * between 00:05 and 23:30 (it refuses to run otherwise rather than guess).
 */
const PORTRAIT = { width: 800, height: 1280 };
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let w: PresenceWorld;
let tablet: Page;
let dhuhrStart: string;
let dhuhrStartAt: number;
const pageErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  w = await buildPresenceWorld();
  // The next whole minute at least 90 s away: time to enroll the tablet and clock in before it.
  const start = new Date(Math.ceil((Date.now() + 90_000) / 60_000) * 60_000);
  dhuhrStartAt = start.getTime();
  dhuhrStart = localTime(start);
  const end = localTime(new Date(start.getTime() + 20 * 60_000));
  if (dhuhrStart < '00:05' || end <= dhuhrStart || dhuhrStart > '23:30') {
    throw new Error(`run between 00:05 and 23:30 organization time (now ${dhuhrStart})`);
  }
  await publishDhuhrToday(w, dhuhrStart, end, [w.mixed.masjidAssignment, w.imam.masjidAssignment]);
  const context = await browser.newContext({ viewport: PORTRAIT, hasTouch: true });
  tablet = await context.newPage();
  tablet.on('pageerror', (error) => pageErrors.push(error.message));
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  await tablet?.context().close();
  await closeDb();
});

async function axe(page: Page, label: string) {
  await page.waitForLoadState('networkidle');
  const result = await new AxeBuilder({ page: await settled(page) }).withTags(TAGS).analyze();
  expect(result.violations.map((v) => `${label}: ${v.id} (${v.nodes.length})`)).toEqual([]);
}

async function tap(label: string | RegExp) {
  await tablet.getByRole('button', { name: label, exact: typeof label === 'string' }).click();
}

async function signIn(who: Kiosker) {
  await expect(tablet.getByText('Enter your employee ID')).toBeVisible({ timeout: 15_000 });
  for (const d of who.attendanceNumber) await tap(`digit ${d}`);
  await tap('Next');
  await expect(tablet.getByText('Enter your PIN')).toBeVisible();
  for (const d of who.pin) await tap(`digit ${d}`);
  await tap('Confirm');
  await expect(tablet.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
  await tap("Yes, it's me");
  await expect(tablet.getByRole('heading', { name: who.displayName })).toBeVisible();
}

test('kiosk: a Salah duty covered by the clock-in shows "Already covered"; an Imam-only Person confirms directly', async () => {
  test.setTimeout(360_000);
  await tablet.goto('/kiosk');
  await tablet.getByLabel('Enrollment code').fill(w.device.code);
  await tablet.getByRole('button', { name: 'Set up', exact: true }).click();

  // The mixed Person clocks in at the hall before the Dhuhr start, inside its window: offered,
  // not covered yet (D1: coverage is judged at the scheduled start).
  expect(Date.now()).toBeLessThan(dhuhrStartAt);
  await signIn(w.mixed);
  await expect(tablet.getByRole('button', { name: /^Dhuhr/ })).toBeVisible();
  await expect(tablet.getByTestId('presence-already-covered')).toHaveCount(0);
  await tap('Clock in');
  await expect(
    tablet.getByRole('status').filter({ hasText: /^Clocked in at \d\d:\d\d/ }),
  ).toBeVisible();
  await tap('Done');

  // Once the scheduled start has passed, the open session at the hall kiosk covers it.
  await expect
    .poll(() => Date.now() >= dhuhrStartAt + 2_000, { timeout: 240_000, intervals: [5_000] })
    .toBe(true);
  await signIn(w.mixed);
  await expect(tablet.getByTestId('presence-already-covered')).toHaveText(
    'Already covered by your clock-in. No need to confirm.',
  );
  await expect(tablet.getByText(/^You're clocked in since \d\d:\d\d\.$/)).toBeVisible();
  await axe(tablet, 'kiosk: already covered');
  await tap('Not me / Cancel');

  // The Imam-only Person has no covering session: no indicator; confirms Dhuhr directly.
  await signIn(w.imam);
  await expect(tablet.getByTestId('presence-already-covered')).toHaveCount(0);
  await tablet.getByRole('button', { name: new RegExp(`^Dhuhr`) }).click();
  await expect(
    tablet.getByRole('status').filter({ hasText: /^Dhuhr confirmed at \d\d:\d\d/ }),
  ).toBeVisible();
  await tap('Done');

  // Coverage wrote nothing: no presence confirmation for the mixed Person, one for the Imam.
  const confirmations = await db().query<{ person_id: string }>(
    `SELECT person_id FROM presence_confirmations WHERE person_id = ANY($1::uuid[])`,
    [[w.mixed.id, w.imam.id]],
  );
  expect(confirmations.rows.map((r) => r.person_id)).toEqual([w.imam.id]);
});

test('admin day view: "Covered by timed session" (with the covering session) is distinct from "Confirmed at kiosk"', async ({
  page,
}) => {
  await drainDerivation();
  await useSession(page, w.owner.cookieValue);

  await page.goto(`/attendance/people/${w.mixed.id}?date=${today}`);
  const covered = page.getByTestId('presence-coverage');
  await expect(covered).toHaveCount(1);
  await expect(covered).toContainText('Covered by timed session (clocked in');
  await expect(covered).toContainText('Provisional until the session is closed');
  await expect(covered).not.toContainText('Also confirmed at kiosk');
  await expect(page.getByText('Confirmed at kiosk', { exact: true })).toHaveCount(0);
  await axe(page, 'day view: covered');

  await page.goto(`/attendance/people/${w.imam.id}?date=${today}`);
  await expect(page.getByText('Confirmed at kiosk', { exact: true })).toBeVisible();
  await expect(page.getByTestId('presence-coverage')).toHaveCount(0);
  await axe(page, 'day view: confirmed');
});

test('kiosk Edit dialog: a kiosk that has recorded attendance cannot be moved to another location', async ({
  page,
}) => {
  await useSession(page, w.owner.cookieValue);
  await page.goto(`/attendance/kiosks/${w.device.id}`);
  await expect(page.getByRole('heading', { name: w.device.name })).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit this device' });
  await expect(
    edit.getByText('A kiosk that has recorded attendance keeps its work location'),
  ).toBeVisible();
  await edit.getByLabel('Work location').selectOption({ label: w.campus.name });
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(
    edit.getByText(
      'This kiosk has recorded attendance, so its work location cannot be changed. To move it, register a new kiosk at the new location and revoke this one.',
    ),
  ).toBeVisible();
  await axe(page, 'kiosk edit: relocation refused');
  const row = await db().query<{ work_location_id: string }>(
    'SELECT work_location_id FROM kiosk_devices WHERE id = $1',
    [w.device.id],
  );
  expect(row.rows[0]?.work_location_id).toBe(w.hall.id);
});

test('timetable: "Work location for new slots" is sent for new cells only; an existing slot keeps its location', async ({
  page,
}) => {
  const from = addDays(today, 40);
  const to = addDays(from, 6);
  await useSession(page, w.owner.cookieValue);
  await page.goto('/scheduling/timetables');
  await page.getByLabel('Program').selectOption(w.masjid.id);
  await page.getByLabel('From', { exact: true }).fill(from);
  await page.getByLabel('To', { exact: true }).fill(to);
  for (const name of ['Fajr', 'Maghrib', 'Isha']) {
    await page.getByRole('checkbox', { name, exact: true }).uncheck();
  }
  await page.getByRole('button', { name: 'Load timetable' }).click();
  await expect(page.getByRole('table', { name: /Timetable/ })).toBeVisible();

  async function paste(text: string) {
    await page.getByRole('button', { name: 'Paste' }).click();
    const dialog = page.getByRole('dialog', { name: 'Paste a timetable' });
    await dialog.getByLabel('Timetable text').fill(text);
    await dialog.getByLabel('Length for new slots (minutes)').fill('20');
    await dialog.getByRole('button', { name: 'Fill cells' }).click();
    await expect(dialog).toHaveCount(0);
  }
  type Cell = { seriesKey: string; workLocationId?: string | null };
  async function save(count: number, location: string | null): Promise<Cell[]> {
    await page.getByRole('button', { name: 'Review and save' }).click();
    const review = page.getByRole('dialog', {
      name: `Review ${count} change${count === 1 ? '' : 's'}`,
    });
    const select = review.getByLabel('Work location for new slots');
    await expect(select).toBeVisible();
    if (location) {
      await select.selectOption({ label: location });
      await expect(review.getByRole('cell', { name: new RegExp(location) })).toHaveCount(1);
    }
    await axe(page, 'timetable review');
    await review.getByLabel('Reason').fill('Synthetic Salah timetable');
    const response = page.waitForResponse(
      (r) => r.request().method() === 'PUT' && r.url().includes('/schedules/series/timetable'),
    );
    await review.getByRole('button', { name: /^Save \d+ cells?$/ }).click();
    const saved = await response;
    expect([200, 201]).toContain(saved.status());
    const body = saved.request().postDataJSON() as { cells: Cell[] };
    await expect(page.getByText('Timetable saved as drafts')).toBeVisible();
    await expect(page.getByText('No unsaved changes.')).toBeVisible();
    return body.cells;
  }

  // 1. A new Dhuhr slot saved with no location.
  await paste(`Date\tDhuhr\n${from}\t13:15`);
  const first = await save(1, null);
  expect(first).toHaveLength(1);
  expect(first[0]).not.toHaveProperty('workLocationId');

  // 2. The Dhuhr time changes and a new Asr slot is added, with the hall chosen: only the new
  // Asr cell carries the location; the existing Dhuhr slot is not reinterpreted.
  await paste(`Date\tDhuhr\tAsr\n${from}\t13:20\t16:40`);
  const second = await save(2, w.hall.name);
  const byKey = new Map(second.map((c) => [c.seriesKey, c]));
  expect(byKey.get('salah:dhuhr')).not.toHaveProperty('workLocationId');
  expect(byKey.get('salah:asr')?.workLocationId).toBe(w.hall.id);

  const saved = await call<{ slots: { seriesKey: string; workLocationId: string | null }[] }>(
    w.owner,
    'GET',
    `/schedules/series/timetable?programId=${w.masjid.id}&from=${from}&to=${to}&seriesKeys=salah:dhuhr,salah:asr`,
  );
  expect(Object.fromEntries(saved.slots.map((s) => [s.seriesKey, s.workLocationId]))).toEqual({
    'salah:dhuhr': null,
    'salah:asr': w.hall.id,
  });
});
