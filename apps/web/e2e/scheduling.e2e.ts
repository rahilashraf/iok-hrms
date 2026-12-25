import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { closeDb, db, tag } from './support/fixtures';
import { addDays, call, type Signed, today } from './support/scoped-world';
import {
  asg,
  buildScheduleWorld,
  duty,
  previewToken,
  publish,
  type ScheduleWorld,
} from './support/schedule-world';
import { useSession, settled } from './support/ui';

/**
 * Phase 3, Batch 3.6: the administrative scheduling frontend (calendar, duty drawer, templates,
 * timetable, Publication Centre, person Schedule section) against the real API (Batches
 * 3.1A–3.5) on a disposable database. Every refusal and every filtered list comes from the API.
 * Scenario numbers refer to the Batch 3.6 brief (BATCH-3.6-NOTES §8).
 */

let w: ScheduleWorld;
let offset = 30;
/**
 * Fixture isolation (Batch 4.1A review). Per-test dates come from `nextDate()`; the dates below
 * are reserved for one test each and lie beyond every per-test date:
 * - `SELF_PUBLICATION`: test 22–23 needs a date with no other duty of its program;
 * - `TEMPLATE_WINDOW_START`: the template test materializes recurring duties from this date (up
 *   to the server's 26-week limit, until it ends the template three weeks later); its 8-week
 *   preview stays within that limit.
 */
const RESERVED = { SELF_PUBLICATION: 100, TEMPLATE_WINDOW_START: 120 } as const;
/**
 * A fresh future date per test, so tests never share duties. Refuses to reach the reserved
 * dates (regression guard for the 2026-11-20 collision, independent of worker restarts).
 */
const advance = (days: number) => {
  offset += days;
  if (offset >= RESERVED.SELF_PUBLICATION) {
    throw new Error('Per-test dates reached the reserved dates; move RESERVED further out.');
  }
};
const nextDate = () => {
  advance(2);
  return addDays(today, offset);
};

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildScheduleWorld();
});

test.afterAll(async () => {
  await closeDb();
});

async function open(page: Page, who: Signed, path: string) {
  await page.context().clearCookies();
  await useSession(page, who.cookieValue);
  await page.goto(path);
}

async function axe(page: Page) {
  const results = await new AxeBuilder({ page: await settled(page) })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const viewButton = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Calendar view' }).getByRole('button', { name, exact: true });
const card = (page: Page, text: string | RegExp) =>
  page.getByRole('button', { name: text }).first();
const dialogNamed = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name });

async function choose(select: Locator, text: string | RegExp) {
  const value = await select
    .locator('option')
    .filter({ hasText: text })
    .first()
    .getAttribute('value');
  await select.selectOption(value ?? '');
}

// ---------------------------------------------------------------------------------------
test('1–3: the calendar opens in week view, switches views and uses the agenda on phones', async ({
  page,
  browser,
}) => {
  const date = nextDate();
  const label = `Assembly ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '08:30', '09:15', label);
  await open(page, w.admin, `/scheduling/calendar?date=${date}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible();
  await expect(viewButton(page, 'Week')).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, new RegExp(label))).toBeVisible();
  await axe(page);
  for (const view of ['Day', 'Month', 'Agenda', 'Week']) {
    await viewButton(page, view).click();
    await expect(viewButton(page, view)).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(new RegExp(`view=${view.toLowerCase()}`));
    if (view !== 'Month') await expect(card(page, new RegExp(label))).toBeVisible();
  }
  // The view and date survive a reload (state in the URL, P36-2).
  await page.reload();
  await expect(viewButton(page, 'Week')).toHaveAttribute('aria-pressed', 'true');

  // Below 768 px the agenda is the default, with no horizontal page scrolling (320 px reflow).
  const phone = await browser.newContext({ viewport: { width: 320, height: 720 } });
  const mobile = await phone.newPage();
  await useSession(mobile, w.admin.cookieValue);
  await mobile.goto(`/scheduling/calendar?date=${date}`);
  await expect(viewButton(mobile, 'Agenda')).toHaveAttribute('aria-pressed', 'true');
  await expect(card(mobile, new RegExp(label))).toBeVisible();
  await noHorizontalScroll(mobile);
  await axe(mobile);
  await phone.close();
});

// ---------------------------------------------------------------------------------------
test('4, 27: a program manager sees only their program and never an age-protected Person', async ({
  page,
}) => {
  const date = nextDate();
  const school = `School only ${tag()}`;
  const masjid = `Masjid only ${tag()}`;
  const minor = `Minor duty ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '10:00', school);
  await duty(w.admin, asg(w.people.T, 'masjid'), date, '13:00', '14:00', masjid);
  await duty(w.owner, asg(w.people.M, 'school'), date, '11:00', '12:00', minor);

  await open(page, w.schoolManager, `/scheduling/calendar?date=${date}`);
  await expect(card(page, new RegExp(school))).toBeVisible();
  await expect(page.getByText(masjid)).toHaveCount(0);
  await expect(page.getByText(minor)).toHaveCount(0);
  // The program filter offers only the manager's own program (their grant), never others.
  const programs = page.getByLabel('Program');
  await expect(programs.locator('option', { hasText: w.programs.school.name })).toHaveCount(1);
  await expect(programs.locator('option', { hasText: w.programs.masjid.name })).toHaveCount(0);
  // The age-protected Person's profile is "not available", exactly like an unknown id.
  await open(page, w.schoolManager, `/workforce/people/${w.people.M.id}`);
  await expect(page.getByText('This person is not available')).toBeVisible();

  // Control: the Owner sees all three.
  await open(page, w.owner, `/scheduling/calendar?date=${date}`);
  for (const text of [school, masjid, minor])
    await expect(card(page, new RegExp(text))).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('5–6: a manager creates a one-off duty, which stays a draft that readers cannot see', async ({
  page,
}) => {
  const date = nextDate();
  const label = `Library duty ${tag()}`;
  await open(page, w.schoolManager, `/scheduling/calendar?date=${date}`);
  await page.getByRole('button', { name: 'New duty' }).click();
  const dialog = dialogNamed(page, 'New one-off duty');
  await choose(dialog.getByLabel('Program'), w.programs.school.name);
  await choose(dialog.getByLabel('Person and position'), w.people.H.name);
  await dialog.getByLabel('Date').fill(date);
  await dialog.getByLabel('Start time').fill('14:00');
  await dialog.getByLabel('End time').fill('15:30');
  await dialog.getByLabel('Label (optional)').fill(label);
  await axe(page);
  // A missing reason is caught before anything is sent.
  await dialog.getByRole('button', { name: 'Save draft duty' }).click();
  await expect(dialog.getByText('Give a reason (it is recorded in the history).')).toBeVisible();
  await dialog.getByLabel('Reason', { exact: true }).fill('Synthetic library cover');
  await dialog.getByRole('button', { name: 'Save draft duty' }).click();

  const drawer = dialogNamed(page, label);
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText('Draft', { exact: true })).toBeVisible();
  await expect(drawer.getByText('Not published yet. Employees do not see it.')).toBeVisible();
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(card(page, new RegExp(label))).toContainText('Draft');

  // A published-only reader of the same program does not see the draft.
  await open(page, w.schoolReader, `/scheduling/calendar?date=${date}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------
test('7–9, 24: editing a published duty shows working and published values and the history', async ({
  page,
}) => {
  const date = nextDate();
  const label = `Reading club ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '12:00', label);
  await publish(w.admin, w.programs.school.id, date, date);

  await open(page, w.schoolManager, `/scheduling/calendar?date=${date}`);
  await card(page, new RegExp(label)).click();
  const drawer = dialogNamed(page, label);
  await expect(drawer.getByText('Published', { exact: true }).first()).toBeVisible();
  await drawer.getByRole('button', { name: 'Edit' }).click();
  const edit = dialogNamed(page, 'Edit duty');
  await expect(
    edit.getByText('Employees keep seeing the published version until it is published.'),
  ).toBeVisible();
  await edit.getByLabel('Start time').fill('10:00');
  await edit.getByLabel('Reason for the change').fill('Synthetic later start');
  await edit.getByRole('button', { name: 'Save pending change' }).click();
  await expect(edit).toHaveCount(0);

  await expect(drawer.getByText('Pending change', { exact: true }).first()).toBeVisible();
  const table = drawer.getByRole('table', { name: /Pending change/ });
  await expect(table).toBeVisible();
  const timeRow = table.getByRole('row', { name: /Time/ });
  await expect(timeRow.getByRole('cell').nth(0)).toHaveText('09:00–12:00');
  await expect(timeRow.getByRole('cell').nth(1)).toContainText('10:00–12:00');
  // Revision history: created, published, edited (newest first).
  const history = drawer.getByRole('list').filter({ hasText: 'Version 1' });
  await expect(history.getByRole('listitem')).toHaveCount(3);
  await expect(history.getByRole('listitem').first()).toContainText('Version 3');
  await expect(history.getByRole('listitem').first()).toContainText('Edited');
  await axe(page);

  // A published-only reader still sees the published version.
  await open(page, w.schoolReader, `/scheduling/calendar?date=${date}`);
  await card(page, new RegExp(label)).click();
  const readerDrawer = dialogNamed(page, label);
  await expect(readerDrawer.getByText('You are viewing the published version.')).toBeVisible();
  await expect(readerDrawer.getByText('09:00–12:00').first()).toBeVisible();
  await expect(readerDrawer.getByRole('button', { name: 'Edit' })).toHaveCount(0);

  // 24: publishing in the Publication Centre updates the calendar (working = published again).
  await open(page, w.admin, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await expect(page.getByRole('heading', { name: 'Changed (1)' })).toBeVisible();
  await page.getByRole('button', { name: 'Show the published values' }).click();
  await expect(page.getByText(/Published now: .* 09:00–12:00/)).toBeVisible();
  const ack = page.getByRole('checkbox', { name: /Some people cannot see the notice/ });
  await ack.check();
  await page.getByRole('button', { name: /^Publish 1 change/ }).click();
  await expect(page.getByText(/1 change was published/)).toBeVisible();
  await open(page, w.schoolReader, `/scheduling/calendar?date=${date}`);
  await card(page, new RegExp(label)).click();
  await expect(dialogNamed(page, label).getByText('10:00–12:00').first()).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('25: a concurrent edit is refused with a clear conflict and never retried', async ({
  page,
}) => {
  const date = nextDate();
  const label = `Exam supervision ${tag()}`;
  const created = await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '11:00', label);
  await open(page, w.schoolManager, `/scheduling/calendar?date=${date}`);
  await card(page, new RegExp(label)).click();
  const drawer = dialogNamed(page, label);
  await drawer.getByRole('button', { name: 'Edit' }).click();
  const edit = dialogNamed(page, 'Edit duty');
  await edit.getByLabel('End time').fill('11:30');
  await edit.getByLabel('Reason for the change').fill('Synthetic extension');
  // Someone else changes the duty first (same version).
  await call(w.admin, 'PATCH', `/schedules/occurrences/${created.id}`, {
    version: created.version,
    localEndTime: '10:30',
    reason: 'Synthetic concurrent change',
  });
  await edit.getByRole('button', { name: 'Save pending change' }).click();
  await expect(edit.getByText('This change was not saved')).toBeVisible();
  // The warning Alert with its footer (support reference) meets WCAG AA contrast.
  await expect(edit.getByText(/^Reference: /)).toBeVisible();
  await axe(page);
  await edit.getByRole('button', { name: 'Load the latest record' }).click();
  await expect(edit).toHaveCount(0);
  await expect(drawer.getByText('09:00–10:30').first()).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('10–11, 13–14: templates are previewed by the server, activated, extended, ended and cancelled', async ({
  page,
}) => {
  const start = addDays(today, RESERVED.TEMPLATE_WINDOW_START);
  const label = `Hifdh circle ${tag()}`;
  await open(page, w.schoolManager, '/scheduling/templates');
  await expect(page.getByRole('heading', { level: 1, name: 'Schedule templates' })).toBeVisible();
  await page.getByRole('button', { name: 'New template' }).click();
  const form = dialogNamed(page, 'New recurring template');
  await choose(form.getByLabel('Program'), w.programs.school.name);
  await choose(form.getByLabel('Person and position'), w.people.H.name);
  await form.getByRole('checkbox', { name: 'Monday' }).check();
  await form.getByRole('checkbox', { name: 'Wednesday' }).check();
  await form.getByLabel('First date').fill(start);
  await form.getByLabel('Start time').fill('16:00');
  await form.getByLabel('End time').fill('17:30');
  await form.getByLabel('Label (optional)').fill(label);
  await axe(page);
  await form.getByRole('button', { name: 'Save draft and preview' }).click();

  const preview = dialogNamed(page, 'Check the dates, then activate');
  await expect(preview.getByText('No duties exist yet.')).toBeVisible();
  const rows = preview
    .getByRole('table', { name: 'Dates the template will generate' })
    .getByRole('row');
  await expect(rows).toHaveCount(17); // header + 2 days × 8 weeks
  await axe(page);
  await preview.getByRole('button', { name: 'Activate template' }).click();
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: /draft duties created/ })
      .first(),
  ).toBeAttached();

  const drawer = dialogNamed(page, label);
  await expect(drawer.getByText('Active', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Extend schedule' }).click();
  const extend = dialogNamed(page, 'Extend the schedule');
  // The server's limit is 26 weeks from today, stated in the dialog; activation already reached
  // it, so extending to the limit creates nothing more (idempotent per template and date).
  await expect(extend.getByText(/26 weeks from today/)).toBeVisible();
  await extend.getByLabel('Create duties through').fill(addDays(today, 182));
  await extend.getByRole('button', { name: 'Extend' }).click();
  await expect(drawer.getByText(/^0 draft duties created/)).toBeVisible();

  await drawer.getByRole('button', { name: 'End template' }).click();
  const end = dialogNamed(page, 'End template');
  await end.getByLabel('Last date').fill(addDays(start, 21));
  await end.getByLabel('Reason').fill('Synthetic term end');
  await end.getByRole('button', { name: 'End template' }).click();
  await expect(drawer.getByText(/Template ended/)).toBeVisible();
  await expect(drawer.getByText('Ended', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // A second template, cancelled while still a draft (never published, nothing worked).
  await page.getByRole('button', { name: 'New template' }).click();
  const second = dialogNamed(page, 'New recurring template');
  await choose(second.getByLabel('Program'), w.programs.school.name);
  await choose(second.getByLabel('Person and position'), w.people.H.name);
  await second.getByRole('checkbox', { name: 'Friday' }).check();
  await second.getByLabel('First date').fill(start);
  await second.getByLabel('Label (optional)').fill(`Cancelled ${label}`);
  await second.getByRole('button', { name: 'Save draft and preview' }).click();
  const secondPreview = dialogNamed(page, 'Check the dates, then activate');
  await secondPreview.getByRole('button', { name: 'Cancel draft' }).click();
  await secondPreview.getByLabel('Why cancel this draft?').fill('Synthetic: entered in error');
  await secondPreview.getByRole('button', { name: 'Cancel draft template' }).click();
  await expect(
    page.getByText('The draft template was cancelled. No duties were created.').first(),
  ).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('12: a nonexistent daylight-saving time is flagged in the server preview', async ({
  page,
}) => {
  // 2027-03-14 02:30 does not exist in America/Toronto (spring forward).
  await open(page, w.schoolManager, '/scheduling/templates');
  await page.getByRole('button', { name: 'New template' }).click();
  const form = dialogNamed(page, 'New recurring template');
  await choose(form.getByLabel('Program'), w.programs.school.name);
  await choose(form.getByLabel('Person and position'), w.people.H.name);
  await form.getByRole('checkbox', { name: 'Sunday' }).check();
  await form.getByLabel('First date').fill('2027-03-07');
  await form.getByLabel('Last date (optional)').fill('2027-03-21');
  await form.getByLabel('Start time').fill('02:30');
  await form.getByLabel('End time').fill('04:00');
  await form.getByLabel('Label (optional)').fill(`Night check ${tag()}`);
  await form.getByRole('button', { name: 'Save draft and preview' }).click();
  const preview = dialogNamed(page, 'Check the dates, then activate');
  const dstRow = preview.getByRole('row', { name: /March 14, 2027/ });
  await expect(dstRow).toContainText('daylight-saving');
  await expect(preview.getByText(/affected by daylight-saving time/)).toBeVisible();
  // The other Sundays are ordinary.
  await expect(preview.getByRole('row', { name: /March 7, 2027/ })).not.toContainText(
    'daylight-saving',
  );
  await preview.getByRole('button', { name: 'Cancel draft' }).click();
  await preview.getByLabel('Why cancel this draft?').fill('Synthetic DST check');
  await preview.getByRole('button', { name: 'Cancel draft template' }).click();
});

// ---------------------------------------------------------------------------------------
test('15–18: the timetable grid: paste, malformed paste, edit, diff preview and idempotent save', async ({
  page,
}) => {
  const from = nextDate();
  advance(6); // the week this test's timetable spans
  const to = addDays(from, 6);
  await open(page, w.admin, '/scheduling/timetables');
  await page.getByLabel('Program').selectOption(w.programs.masjid.id);
  await page.getByLabel('From', { exact: true }).fill(from);
  await page.getByLabel('To', { exact: true }).fill(to);
  for (const name of ['Fajr', 'Maghrib', 'Isha']) {
    await page.getByRole('checkbox', { name, exact: true }).uncheck();
  }
  await expect(page.getByRole('checkbox', { name: 'Dhuhr', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Load timetable' }).click();
  await expect(page.getByRole('table', { name: /Timetable/ })).toBeVisible();
  await axe(page);

  // 16: a malformed paste is rejected as a whole, with the line and column.
  await page.getByRole('button', { name: 'Paste' }).click();
  const paste = dialogNamed(page, 'Paste a timetable');
  await paste
    .getByLabel('Timetable text')
    .fill(`${from}\t13:15\t25:00\n${addDays(from, 1)}\t13:16\t16:40`);
  await paste.getByRole('button', { name: 'Fill cells' }).click();
  await expect(paste.getByText('Nothing was filled')).toBeVisible();
  await expect(paste.getByText(/Line 1, column 3: “25:00” is not a 24-hour time/)).toBeVisible();
  await axe(page);
  await paste
    .getByLabel('Timetable text')
    .fill(`Date\tDhuhr\tAsr\n${from}\t13:15\t16:40\n${addDays(from, 1)}\t13:16\t16:41`);
  await paste.getByLabel('Length for new slots (minutes)').fill('20');
  await paste.getByRole('button', { name: 'Fill cells' }).click();
  await expect(paste).toHaveCount(0);
  await expect(page.getByText('4 unsaved cells.')).toBeVisible();

  // 15: assign Amir to the first Dhuhr cell.
  await page
    .getByRole('button', { name: new RegExp(`^Dhuhr, .*13:15–13:35`) })
    .first()
    .click();
  const cell = page.getByRole('dialog').filter({ hasText: 'Responsible person' });
  await cell.getByRole('radio', { name: new RegExp(w.people.A.name) }).check();
  await cell.getByRole('button', { name: 'Apply' }).click();

  // 17: the diff preview matches the edits.
  await page.getByRole('button', { name: 'Review and save' }).click();
  const review = dialogNamed(page, 'Review 4 changes');
  const reviewRows = review.getByRole('table', { name: 'Changes to save' }).getByRole('row');
  await expect(reviewRows).toHaveCount(5);
  await expect(review.getByRole('cell', { name: 'New slot' })).toHaveCount(4);
  await expect(
    review.getByRole('cell', { name: new RegExp(`13:15–13:35 · ${w.people.A.name}`) }),
  ).toBeVisible();
  await axe(page);
  await review.getByLabel('Reason').fill('Synthetic Dhuhr and Asr times');
  // 18: a double click sends one request (the button is busy while saving).
  await review.getByRole('button', { name: 'Save 4 cells' }).dblclick();
  await expect(page.getByText('Timetable saved as drafts')).toBeVisible();
  await expect(page.getByText(/4 slots created/)).toBeVisible();
  await expect(page.getByText('No unsaved changes.')).toBeVisible();

  // 18: re-submitting the same timetable writes nothing (server idempotency).
  const timetable = await call<{
    slots: {
      localDate: string;
      seriesKey: string;
      localStartTime: string;
      localEndTime: string;
      holders: { assignmentId: string }[];
    }[];
  }>(
    w.admin,
    'GET',
    `/schedules/series/timetable?programId=${w.programs.masjid.id}&from=${from}&to=${to}&seriesKeys=salah:dhuhr,salah:asr`,
  );
  expect(timetable.slots).toHaveLength(4);
  const again = await call<{ summary: { unchanged: number; slotsCreated: number } }>(
    w.admin,
    'PUT',
    '/schedules/series/timetable',
    {
      programId: w.programs.masjid.id,
      from,
      to,
      reason: 'Synthetic resubmission',
      cells: timetable.slots.map((s) => ({
        localDate: s.localDate,
        seriesKey: s.seriesKey,
        localStartTime: s.localStartTime,
        localEndTime: s.localEndTime,
        holders: s.holders.map((h) => ({ assignmentId: h.assignmentId })),
      })),
    },
  );
  expect(again.summary).toMatchObject({ unchanged: 4, slotsCreated: 0 });

  // Reassignment (R13.3): Amir → Bilal is explained, and the diff says who changes.
  await page
    .getByRole('button', { name: new RegExp(`^Dhuhr, .*${w.people.A.name}`) })
    .first()
    .click();
  const reassign = page.getByRole('dialog').filter({ hasText: 'Responsible person' });
  await reassign.getByRole('radio', { name: new RegExp(w.people.B.name) }).check();
  await expect(reassign.getByText('This is a reassignment')).toBeVisible();
  await reassign.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  await expect(
    dialogNamed(page, 'Review 1 change').getByRole('cell', { name: 'Responsible person changed' }),
  ).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('19–21: the Publication Centre separates blocking problems from warnings', async ({
  page,
}) => {
  const date = nextDate();
  // T holds a School duty and an overlapping Masjid duty with no approved overlap.
  await duty(
    w.admin,
    asg(w.people.T, 'school'),
    date,
    '09:00',
    '12:00',
    `Overlapping class ${tag()}`,
  );
  await duty(
    w.admin,
    asg(w.people.T, 'masjid'),
    date,
    '10:00',
    '11:00',
    `Overlapping prayer ${tag()}`,
  );
  // The Masjid duty is published; publishing the School duty would create the overlap.
  await publish(w.admin, w.programs.masjid.id, date, date);
  await open(page, w.admin, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await expect(page.getByRole('heading', { name: 'Added (1)' })).toBeVisible();
  const blocked = page.getByRole('alert').filter({ hasText: 'Publishing is blocked' });
  await expect(blocked).toContainText('Overlap not authorized');
  await expect(blocked).toContainText('cannot be acknowledged or overridden');
  await expect(blocked.getByRole('checkbox')).toHaveCount(0);
  // The affected row says it is blocked (UX review M2).
  await expect(page.getByText('Blocked: Overlap not authorized').first()).toBeVisible();
  // A block cannot be acknowledged: publishing stays disabled whatever is ticked.
  await expect(page.getByRole('button', { name: /^Publish 1 change/ })).toBeDisabled();
  await axe(page);

  // 21: a program with only warnings publishes once each is acknowledged.
  const date2 = nextDate();
  await duty(w.admin, asg(w.people.H, 'school'), date2, '09:00', '10:00', `Warn only ${tag()}`);
  await page.getByLabel('From', { exact: true }).fill(date2);
  await page.getByLabel('To', { exact: true }).fill(date2);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  // The warning is listed separately from blocks, with its own acknowledgement.
  await expect(page.getByText('Publishing is blocked')).toHaveCount(0);
  const publishButton = page.getByRole('button', { name: /^Publish 1 change/ });
  await expect(publishButton).toBeDisabled();
  await page.getByRole('checkbox', { name: /Some people cannot see the notice/ }).check();
  await expect(publishButton).toBeEnabled();

  // G7: changing the program or dates without previewing again disables publishing.
  await page.getByLabel('To', { exact: true }).fill(addDays(date2, 1));
  await expect(publishButton).toBeDisabled();
  await expect(
    page.getByText('The program or dates changed. Preview the changes again before publishing.'),
  ).toBeVisible();
  await page.getByLabel('To', { exact: true }).fill(date2);
  await expect(publishButton).toBeEnabled();

  // G7 (security review M1): someone adds a duty after the review. The server recomputes the
  // preview under its publication locks and refuses the reviewed token (409
  // PUBLICATION_PREVIEW_STALE): nothing is published, and nothing is resent automatically.
  await duty(w.admin, asg(w.people.H, 'school'), date2, '11:00', '12:00', `Added later ${tag()}`);
  const refusal = page.waitForResponse(
    (r) => r.url().endsWith('/schedules/publications') && r.request().method() === 'POST',
  );
  await publishButton.click();
  expect((await refusal).status()).toBe(409);
  const stale = page.getByText('The pending changes changed since you reviewed them');
  await expect(stale).toBeVisible();
  // Focus moves to the explanation; publishing stays disabled for this preview.
  await expect(page.locator(':focus')).toContainText('Nothing was published');
  await expect(publishButton).toBeDisabled();
  const pending = await call<{ added: unknown[] }>(
    w.admin,
    'GET',
    `/schedules/publications/preview?programId=${w.programs.school.id}&from=${date2}&to=${date2}`,
  );
  expect(pending.added).toHaveLength(2);
  const history = await call<{ items: unknown[] }>(
    w.admin,
    'GET',
    `/schedules/publications?programId=${w.programs.school.id}`,
  );
  // Reviewing again shows both changes; the acknowledgement must be given again and nothing
  // is published until the administrator publishes.
  await page.getByRole('button', { name: 'Review the updated changes' }).click();
  await expect(page.getByRole('heading', { name: 'Added (2)' })).toBeVisible();
  const again = page.getByRole('button', { name: /^Publish 2 changes/ });
  await expect(again).toBeDisabled();
  await expect(
    page.getByRole('checkbox', { name: /Some people cannot see the notice/ }),
  ).not.toBeChecked();
  expect(
    (
      await call<{ items: unknown[] }>(
        w.admin,
        'GET',
        `/schedules/publications?programId=${w.programs.school.id}`,
      )
    ).items,
  ).toHaveLength(history.items.length);
  await page.getByRole('checkbox', { name: /Some people cannot see the notice/ }).check();
  await again.click();
  await expect(page.getByRole('status').filter({ hasText: 'Published 2 changes.' })).toHaveCount(1);
  await axe(page);
});

// ---------------------------------------------------------------------------------------
test('22–23: self-prepared changes need a different publisher; self-publication is refused', async ({
  page,
}) => {
  // A reserved date: no other test's duty, and outside the template test's window.
  const date = addDays(today, RESERVED.SELF_PUBLICATION);
  const label = `Own duty ${tag()}`;
  // The self manager (linked to T) prepares a duty for their own School assignment.
  await duty(w.selfManager, asg(w.people.T, 'school'), date, '15:00', '16:00', label);

  await open(page, w.selfManager, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await expect(page.getByText('Some changes involve you')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Publish 1 change/ })).toBeDisabled();
  // The API refuses it as a whole, whatever the browser does (422 SELF_INVOLVED).
  const refused = await call<{ code: string; publicationProblems: { code: string }[] }>(
    w.selfManager,
    'POST',
    '/schedules/publications',
    {
      programId: w.programs.school.id,
      from: date,
      to: date,
      acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS', 'SELF_PREPARED'],
      previewToken: await previewToken(w.selfManager, w.programs.school.id, date, date),
    },
    { key: true, expected: [422] },
  );
  expect(refused.code).toBe('PUBLICATION_BLOCKED');
  expect(refused.publicationProblems.map((p) => p.code)).toContain('SELF_INVOLVED');

  // A different authorized publisher confirms it, acknowledging SELF_PREPARED.
  await open(page, w.admin, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await page.getByRole('checkbox', { name: /Prepared by the person it concerns/ }).check();
  // T is linked to an account that can sign in: nobody is undeliverable, so no such warning.
  await expect(
    page.getByRole('checkbox', { name: /Some people cannot see the notice/ }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: /^Publish 1 change/ }).click();
  await expect(page.getByText(/1 change was published/)).toBeVisible();
  await expect(
    page.getByText(/acknowledged: .*Prepared by the person it concerns/).first(),
  ).toBeVisible();
  await open(page, w.schoolReader, `/scheduling/calendar?date=${date}`);
  await expect(card(page, new RegExp(label))).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('P38C-L2: a rate-limited publication preview says how long to wait and offers Try again once the wait is over', async ({
  page,
}) => {
  const date = nextDate();
  await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '10:00', `Limit ${tag()}`);
  await open(page, w.admin, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await settled(page);
  // A real 429 from the API: another preview of the same user is still in progress there. It is
  // held by a table lock on the first table the preview reads (nothing before the limiter reads
  // it), so the browser's preview is refused by the one-in-progress cap (Retry-After: 1). The
  // e2e environment's limits are not changed.
  const hold = await db().connect();
  let held: Promise<unknown> | undefined;
  let previewsAfterRefusal = 0;
  try {
    await hold.query('BEGIN');
    await hold.query('LOCK TABLE responsibility_slots IN ACCESS EXCLUSIVE MODE');
    held = call(
      w.admin,
      'GET',
      `/schedules/publications/preview?programId=${w.programs.school.id}&from=${date}&to=${date}`,
    );
    await expect
      .poll(
        async () =>
          (
            await db().query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_locks
               WHERE locktype = 'relation' AND NOT granted AND database = (
                 SELECT oid FROM pg_database WHERE datname = current_database())`,
            )
          ).rows[0]?.n ?? 0,
      )
      .toBeGreaterThan(0);
    const refused = page.waitForResponse((r) =>
      r.url().includes('/schedules/publications/preview'),
    );
    await page.getByRole('button', { name: 'Preview changes' }).click();
    const response = await refused;
    expect(response.status()).toBe(429);
    expect(response.headers()['retry-after']).toBe('1');
    page.on('request', (r) => {
      if (r.url().includes('/schedules/publications/preview')) previewsAfterRefusal += 1;
    });
    const notice = page.getByRole('status').filter({ hasText: 'Too many previews' });
    await expect(notice).toContainText('Too many previews in a short time. Try again in 1 second.');
    // Not the generic error (which showed the API's detail), and "Try again" is off while the
    // wait lasts.
    await expect(page.getByText('A preview is already running')).toHaveCount(0);
    await expect(notice.getByRole('button', { name: 'Try again' })).toBeDisabled();
  } finally {
    await hold.query('ROLLBACK');
    hold.release();
  }
  await held;
  const notice = page.getByRole('status').filter({ hasText: 'Too many previews' });
  const retry = notice.getByRole('button', { name: 'Try again' });
  // Once the wait is over the button is on again; nothing was retried automatically.
  await expect(notice).toContainText('You can try again now.');
  await expect(retry).toBeEnabled();
  expect(previewsAfterRefusal).toBe(0);
  await axe(page);
  await retry.click();
  await expect(page.getByRole('heading', { name: 'Added (1)' })).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(previewsAfterRefusal).toBe(1);
});

// ---------------------------------------------------------------------------------------
test('26: the person profile shows the authorized next 14 days and links to the calendar', async ({
  page,
}) => {
  const date = addDays(today, 5);
  const label = `Profile duty ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '07:15', '08:00', label);
  await open(page, w.schoolManager, `/workforce/people/${w.people.H.id}`);
  const section = page.getByRole('region', { name: 'Schedule' });
  await expect(section.getByText(label)).toBeVisible();
  await expect(section.getByText('Draft', { exact: true }).first()).toBeVisible();
  await axe(page);
  await section.getByRole('link', { name: 'Open in calendar' }).click();
  await expect(page).toHaveURL(new RegExp(`person=${w.people.H.id}`));
  await expect(page.getByRole('list', { name: 'Active filters' })).toContainText('Person:');
  await expect(card(page, new RegExp(label))).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('28: users without management rights get no management actions', async ({ page }) => {
  const date = nextDate();
  const label = `Read only ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '10:00', label);
  await publish(w.admin, w.programs.school.id, date, date);

  await open(page, w.schoolReader, `/scheduling/calendar?date=${date}`);
  await expect(nav(page).getByRole('link', { name: 'Calendar' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Schedule Templates' })).toHaveCount(0);
  await expect(nav(page).getByRole('link', { name: 'Publication Centre' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New duty' })).toHaveCount(0);
  await card(page, new RegExp(label)).click();
  const drawer = dialogNamed(page, label);
  await expect(drawer.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: 'Cancel duty' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.goto('/scheduling/templates');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  await page.goto('/scheduling/publication');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  // The API refuses a write regardless of the browser.
  await call(
    w.schoolReader,
    'POST',
    '/schedules/occurrences',
    {
      assignmentId: asg(w.people.H, 'school'),
      localDate: date,
      localStartTime: '18:00',
      localEndTime: '19:00',
      reason: 'Synthetic refused write',
    },
    { key: true, expected: [403] },
  );

  // An Employee (SELF schedules.read only) has no administrative scheduling at all.
  await open(page, w.employee, '/');
  await expect(nav(page).getByRole('link', { name: 'Calendar' })).toHaveCount(0);
  await page.goto('/scheduling/calendar');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('29–30: keyboard operation, focus return and accessible dialogs', async ({ page }) => {
  const date = nextDate();
  const label = `Keyboard duty ${tag()}`;
  await duty(w.admin, asg(w.people.H, 'school'), date, '09:00', '10:00', label);
  await open(page, w.admin, `/scheduling/calendar?date=${date}&view=agenda`);
  const target = card(page, new RegExp(label));
  await target.focus();
  await page.keyboard.press('Enter');
  const drawer = dialogNamed(page, label);
  await expect(drawer).toBeVisible();
  await expect(drawer.locator(':focus')).toHaveCount(1);
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(target).toBeFocused();
  // The view switcher is reachable and operable by keyboard.
  await viewButton(page, 'Day').focus();
  await page.keyboard.press('Enter');
  await expect(viewButton(page, 'Day')).toHaveAttribute('aria-pressed', 'true');

  // Cancel and discard dialogs pass axe too.
  await card(page, new RegExp(label)).click();
  await drawer.getByRole('button', { name: 'Cancel duty' }).click();
  const cancel = dialogNamed(page, 'Cancel duty');
  await expect(cancel.getByLabel('Why is it cancelled?')).toBeVisible();
  // The dismiss button never reads "Cancel" beside "Cancel duty" (UX review).
  await expect(cancel.getByRole('button', { name: 'Keep duty' })).toBeVisible();
  await axe(page);
  await cancel.getByLabel('Why is it cancelled?').selectOption('ENTERED_IN_ERROR');
  await cancel.getByLabel('Explanation').fill('Synthetic cancellation');
  await cancel.getByRole('button', { name: 'Cancel duty' }).click();
  await expect(drawer.getByText('Cancelled', { exact: true }).first()).toBeVisible();

  // 320 px reflow on the templates, timetable and Publication Centre pages.
  await page.setViewportSize({ width: 320, height: 720 });
  for (const path of [
    '/scheduling/templates',
    '/scheduling/timetables',
    '/scheduling/publication',
  ]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await noHorizontalScroll(page);
    await axe(page);
  }
});
