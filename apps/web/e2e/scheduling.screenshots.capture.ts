import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { closeDb, tag } from './support/fixtures';
import { addDays, call, today } from './support/scoped-world';
import {
  asg,
  buildScheduleWorld,
  duty,
  publish,
  type ScheduleWorld,
} from './support/schedule-world';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-3/batch-3.6: the scheduling calendar, duty
 * drawer, templates, timetable, Publication Centre and person Schedule section, from the running
 * app and API on a disposable database. Every person and program is synthetic; no password,
 * token or code appears.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-3/batch-3.6',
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
/** A Monday a few weeks ahead, so the week view is full and nothing has started. */
const monday = (() => {
  const d = new Date(`${addDays(today, 21)}T00:00:00Z`);
  const iso = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  return addDays(addDays(today, 21), 1 - iso);
})();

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

test('build a synthetic school week', async () => {
  w = await buildScheduleWorld();
  const H = asg(w.people.H, 'school');
  const T = asg(w.people.T, 'school');
  const classes: [string, string, string, string][] = [
    ['08:30', '12:00', 'Grade 4 class', H],
    ['13:00', '15:30', 'Grade 6 mathematics', T],
  ];
  for (let day = 0; day < 5; day += 1) {
    for (const [start, end, label, assignment] of classes) {
      await duty(w.admin, assignment, addDays(monday, day), start, end, label);
    }
  }
  await duty(w.admin, H, addDays(monday, 2), '15:45', '16:30', 'Library duty');
  await publish(w.admin, w.programs.school.id, monday, addDays(monday, 4));
  // A pending change, a pending cancellation and new drafts, for the calendar and preview.
  const list = await call<{
    items: { id: string; version: number; label: string | null; localDate: string }[];
  }>(
    w.admin,
    'GET',
    `/schedules/occurrences?programId=${w.programs.school.id}&from=${monday}&to=${addDays(monday, 4)}`,
  );
  const tuesday = list.items.find(
    (d) => d.label === 'Grade 4 class' && d.localDate === addDays(monday, 1),
  );
  const thursday = list.items.find(
    (d) => d.label === 'Grade 6 mathematics' && d.localDate === addDays(monday, 3),
  );
  if (!tuesday || !thursday) throw new Error('fixture duties missing');
  await call(w.admin, 'PATCH', `/schedules/occurrences/${tuesday.id}`, {
    version: tuesday.version,
    localStartTime: '09:00',
    reason: 'Synthetic: assembly first',
  });
  await call(w.admin, 'POST', `/schedules/occurrences/${thursday.id}/cancel`, {
    version: thursday.version,
    reasonCategory: 'SCHEDULE_CHANGE',
    reason: 'Synthetic: field trip',
  });
  await duty(w.admin, H, addDays(monday, 4), '15:45', '16:30', 'Parent meeting');
  // Saturday: T's published Masjid duty and a draft School duty overlapping it (no approved
  // overlap), so the preview shows a blocking problem.
  const saturday = addDays(monday, 5);
  await duty(w.admin, asg(w.people.T, 'masjid'), saturday, '13:15', '13:45', 'Dhuhr');
  await publish(w.admin, w.programs.masjid.id, saturday, saturday);
  await duty(w.admin, T, saturday, '13:00', '15:00', 'Weekend revision class');
  // A Masjid timetable.
  const cells = [0, 1, 2, 3, 4, 5, 6].flatMap((day) => [
    {
      localDate: addDays(monday, day),
      seriesKey: 'salah:dhuhr',
      localStartTime: '13:15',
      localEndTime: '13:35',
      holders: [{ assignmentId: asg(day % 2 ? w.people.A : w.people.B, 'masjid') }],
    },
    {
      localDate: addDays(monday, day),
      seriesKey: 'salah:asr',
      localStartTime: '16:40',
      localEndTime: '17:00',
      holders: [{ assignmentId: asg(w.people.A, 'masjid') }],
    },
  ]);
  await call(w.admin, 'PUT', '/schedules/series/timetable', {
    programId: w.programs.masjid.id,
    from: monday,
    to: addDays(monday, 6),
    cells,
    reason: 'Synthetic Masjid timetable',
  });
  void tag;
});

test('calendar: week, month, agenda and the duty drawer', async ({ browser }) => {
  for (const viewport of ['desktop', 'tablet'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.admin.cookieValue);
    await page.goto(
      `/scheduling/calendar?view=week&date=${monday}&program=${w.programs.school.id}`,
    );
    await expect(page.getByRole('button', { name: /Grade 4 class/ }).first()).toBeVisible();
    await shot(page, 'calendar-week', viewport);
    await context.close();
  }
  const { context, page } = await pageFor(browser, 'desktop', w.admin.cookieValue);
  await page.goto(`/scheduling/calendar?view=month&date=${monday}&program=${w.programs.school.id}`);
  await expect(page.getByRole('button', { name: /Grade 4 class/ }).first()).toBeVisible();
  await shot(page, 'calendar-month', 'desktop');
  await page.goto(`/scheduling/calendar?view=week&date=${monday}&program=${w.programs.school.id}`);
  await page
    .getByRole('button', { name: /09:00–12:00/ })
    .first()
    .click();
  await expect(page.getByRole('table', { name: /Pending change/ })).toBeVisible();
  await shot(page, 'duty-drawer-pending', 'desktop', false);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'New duty' }).click();
  await shot(page, 'new-duty-dialog', 'desktop', false);
  await context.close();

  const mobile = await pageFor(browser, 'mobile', w.admin.cookieValue);
  await mobile.page.goto(`/scheduling/calendar?date=${monday}&program=${w.programs.school.id}`);
  await expect(mobile.page.getByRole('button', { name: /Grade 4 class/ }).first()).toBeVisible();
  await shot(mobile.page, 'calendar-agenda', 'mobile');
  await mobile.page
    .getByRole('button', { name: /09:00–12:00/ })
    .first()
    .click();
  await expect(mobile.page.getByRole('table', { name: /Pending change/ })).toBeVisible();
  await shot(mobile.page, 'duty-drawer-pending', 'mobile', false);
  await mobile.context.close();
});

test('templates: list and server preview', async ({ browser }) => {
  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.schoolManager.cookieValue);
    await page.goto('/scheduling/templates');
    await page.getByRole('button', { name: 'New template' }).click();
    const form = page.getByRole('dialog', { name: 'New recurring template' });
    const program = form.getByLabel('Program');
    await program.selectOption({ label: w.programs.school.name });
    const person = form.getByLabel('Person and position');
    const value = await person
      .locator('option', { hasText: w.people.H.name })
      .first()
      .getAttribute('value');
    await person.selectOption(value ?? '');
    await form.getByRole('checkbox', { name: 'Monday' }).check();
    await form.getByRole('checkbox', { name: 'Thursday' }).check();
    await form.getByLabel('First date').fill(addDays(monday, 7));
    await form.getByLabel('Start time').fill('16:00');
    await form.getByLabel('End time').fill('17:30');
    await form.getByLabel('Label (optional)').fill(`Hifdh circle ${viewport}`);
    await shot(page, 'template-form', viewport, false);
    await form.getByRole('button', { name: 'Save draft and preview' }).click();
    await expect(
      page.getByRole('dialog', { name: 'Check the dates, then activate' }),
    ).toBeVisible();
    await shot(page, 'template-preview', viewport, false);
    await page.getByRole('button', { name: 'Keep as draft' }).click();
    await page.keyboard.press('Escape');
    await shot(page, 'templates-list', viewport);
    await context.close();
  }
});

test('timetable grid and review', async ({ browser }) => {
  for (const viewport of ['desktop', 'tablet'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.admin.cookieValue);
    await page.goto('/scheduling/timetables');
    await page.getByLabel('Program').selectOption(w.programs.masjid.id);
    await page.getByLabel('From').fill(monday);
    await page.getByLabel('To').fill(addDays(monday, 6));
    for (const name of ['Maghrib', 'Isha']) {
      await page.getByRole('checkbox', { name, exact: true }).uncheck();
    }
    await page.getByRole('button', { name: 'Load timetable' }).click();
    await expect(page.getByRole('table', { name: /Timetable/ })).toBeVisible();
    await shot(page, 'timetable', viewport);
    if (viewport === 'desktop') {
      await page.getByRole('button', { name: 'Paste' }).click();
      const paste = page.getByRole('dialog', { name: 'Paste a timetable' });
      await paste
        .getByLabel('Timetable text')
        .fill(
          `Date\tFajr\tDhuhr\tAsr\n${monday}\t5:50\t13:15\t16:40\n${addDays(monday, 1)}\t5:51\t13:15\t16:39`,
        );
      await paste.getByRole('button', { name: 'Fill cells' }).click();
      await page.getByRole('button', { name: 'Review and save' }).click();
      await expect(page.getByRole('dialog', { name: /Review \d+ change/ })).toBeVisible();
      await shot(page, 'timetable-review', viewport, false);
    }
    await context.close();
  }
});

test('Publication Centre: blocks, warnings and the result', async ({ browser }) => {
  for (const viewport of ['desktop', 'tablet', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.admin.cookieValue);
    await page.goto('/scheduling/publication');
    await page.getByLabel('Program').selectOption(w.programs.school.id);
    await page.getByLabel('From').fill(monday);
    await page.getByLabel('To').fill(addDays(monday, 5));
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await expect(page.getByRole('heading', { name: /pending change/ })).toBeVisible();
    await shot(page, 'publication-preview', viewport);
    await context.close();
  }
  // A publishable range: the result and history.
  const { context, page } = await pageFor(browser, 'desktop', w.admin.cookieValue);
  await page.goto('/scheduling/publication');
  await page.getByLabel('Program').selectOption(w.programs.school.id);
  await page.getByLabel('From').fill(addDays(monday, 4));
  await page.getByLabel('To').fill(addDays(monday, 4));
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await page.getByRole('checkbox', { name: /Some people cannot see the notice/ }).check();
  await page.getByRole('button', { name: /^Publish \d+ change/ }).click();
  await expect(page.getByText(/was published|were published/)).toBeVisible();
  await shot(page, 'publication-result', 'desktop');
  await context.close();
});

test('person profile Schedule section', async ({ browser }) => {
  await duty(
    w.admin,
    asg(w.people.H, 'school'),
    addDays(today, 3),
    '08:30',
    '12:00',
    'Grade 4 class',
  );
  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.schoolManager.cookieValue);
    await page.goto(`/workforce/people/${w.people.H.id}`);
    const section = page.getByRole('region', { name: 'Schedule' });
    await expect(section.getByText('Grade 4 class').first()).toBeVisible();
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(OUT, `person-schedule-${viewport}.png`),
      animations: 'disabled',
      caret: 'hide',
    });
    await context.close();
  }
});
