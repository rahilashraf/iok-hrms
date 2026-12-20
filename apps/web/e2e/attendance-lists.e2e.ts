import AxeBuilder from '@axe-core/playwright';
import type { AttendanceDayList, AttendanceTimesheet } from '@iok/contracts';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { approvalChip } from '../src/lib/attendance-lists';
import { closeDb } from './support/fixtures';
import { buildDailyWorld, type DailyWorld } from './support/daily-world';
import { addDays, call, type Signed, today } from './support/scoped-world';
import { settled, useSession } from './support/ui';

/**
 * Phase 4.8 F6-MVP: the daily attendance list and timesheets against the real API, the
 * production web build and a disposable database. Synthetic people and accounts only
 * (daily-world.ts).
 *
 * Covers: navigation by permission; FULL rows (live status, recorded times, calculated time,
 * decision and settlement per assignment, never "absent" and never payroll-ready); CLIPPED rows
 * for a program reader (no live or open status, only covered assignments); program filters that
 * never infer membership (another program, or a supervisor's filter, is an empty list);
 * historical supervision (a supervisor sees only dates the supervision covered); age protection
 * (a minor is never listed or opened without workforce.read_minors); pending recalculation and an
 * incomplete session; keyset paging (25 per page) and program timesheets at the API's
 * 10-person limit; Person and self timesheets with week and custom periods; keyboard use; axe
 * (WCAG 2.0–2.2 A/AA) at desktop, tablet, phone and 320 CSS px with no horizontal scrolling.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
  narrow: { width: 320, height: 640 },
} as const;
const FORBIDDEN_WORDING = /absent|payroll[- ]ready|ready for payroll|payable/i;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let w: DailyWorld;

test.beforeAll(async () => {
  test.setTimeout(600_000);
  w = await buildDailyWorld();
});

test.afterAll(async () => {
  await closeDb();
});

async function as(page: Page, who: Signed) {
  await page.context().clearCookies();
  await useSession(page, who.cookieValue);
}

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

const people = (page: Page) => page.getByRole('list', { name: 'People', exact: true });
const rows = (page: Page) => people(page).locator(':scope > li');
const row = (page: Page, name: string): Locator =>
  rows(page).filter({ has: page.getByRole('heading', { name, exact: true }) });
/** A row found by its Person (the name may be withheld: then it reads "Person"). */
const rowOf = (page: Page, personId: string): Locator =>
  rows(page).filter({ has: page.locator(`h2 a[href^="/attendance/people/${personId}?"]`) });

async function daily(page: Page, query: Record<string, string>) {
  await page.goto(`/attendance/daily?${new URLSearchParams(query).toString()}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Daily attendance' })).toBeVisible();
  await expect(page.getByText('Loading daily attendance')).toHaveCount(0);
}

async function noForbiddenWording(page: Page) {
  expect(await page.getByRole('main').innerText()).not.toMatch(FORBIDDEN_WORDING);
}

test('navigation offers the daily list to attendance readers and timesheets to program readers', async ({
  page,
}) => {
  await as(page, w.owner);
  await page.goto('/attendance');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Daily attendance' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Timesheets' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Daily attendance' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Daily attendance' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Daily attendance' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-current', 'date');

  // A supervisor: the daily list, never program timesheets (the API refuses them too).
  await as(page, w.supervisor);
  await page.goto('/attendance');
  await expect(nav.getByRole('link', { name: 'Daily attendance' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Timesheets' })).toHaveCount(0);
  await expect(
    page.getByRole('main').getByRole('link', { name: 'Program timesheets' }),
  ).toHaveCount(0);
  await page.goto('/attendance/timesheets');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  await call(
    w.supervisor,
    'GET',
    `/attendance/timesheets?programId=${w.programs.b.id}&week=${mondayOf(today)}`,
    undefined,
    { expected: [403] },
  );

  // The employee (SELF only): My timesheet, not the administration lists.
  await as(page, w.employee);
  await page.goto('/attendance/daily');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  await page.goto('/my-attendance');
  await page.getByRole('link', { name: 'My timesheet' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'My timesheet' })).toBeVisible();
});

function mondayOf(date: string): string {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(date, -weekday);
}

test('a FULL row shows recorded times, calculated time, decisions and links', async ({ page }) => {
  await as(page, w.owner);
  await daily(page, { date: w.yesterday, programId: w.programs.a.id });
  const r = row(page, w.worker.name);
  await expect(r).toBeVisible();
  await expect(r.getByText('Clocked out', { exact: true })).toBeVisible();
  await expect(r).toContainText('8:55');
  await expect(r).toContainText('4:10');
  await expect(r).toContainText('Worked');
  await expect(r).toContainText('Scheduled (not time worked)');
  await expect(r.getByText('Limited view')).toHaveCount(0);

  // Each assignment's decision and settlement, exactly as the API reports them.
  const api = await call<AttendanceDayList>(
    w.owner,
    'GET',
    `/attendance/day?date=${w.yesterday}&programId=${w.programs.a.id}&limit=100`,
  );
  const item = api.items.find((i) => i.personId === w.worker.id)!;
  expect(item.assignments.length).toBe(2);
  const approvals = r.getByRole('list', { name: /^Approval by assignment/ });
  await expect(approvals.getByRole('listitem')).toHaveCount(2);
  for (const a of item.assignments) {
    await expect(approvals).toContainText(approvalChip(a).label);
  }
  expect(item.assignments.every((a) => a.approvalStatus === 'PENDING')).toBe(true);
  await expect(approvals.getByText('Awaiting decision')).toHaveCount(2);
  // An approved day: the decision and its settlement, as the API reports them.
  const approvedItem = api.items.find((i) => i.personId === w.approved.id)!;
  expect(approvedItem.assignments.map((a) => a.approvalStatus)).toEqual(['APPROVED']);
  const approvedRow = row(page, w.approved.name);
  await expect(approvedRow).toContainText(
    approvedItem.assignments[0]!.settled ? 'Approved · settled' : 'Approved · not settled',
  );
  await noForbiddenWording(page);

  // Links to the existing detail screens, for this Person and date.
  const links = r.getByRole('navigation', { name: /^Links for / });
  await expect(links.getByRole('link', { name: /^Day detail and exceptions/ })).toHaveAttribute(
    'href',
    `/attendance/people/${w.worker.id}?date=${w.yesterday}`,
  );
  await expect(links.getByRole('link', { name: /^Records/ })).toHaveAttribute(
    'href',
    `/attendance/people/${w.worker.id}/events?from=${w.yesterday}&to=${w.yesterday}`,
  );
  await expect(links.getByRole('link', { name: /^Approvals/ })).toHaveAttribute(
    'href',
    `/attendance/people/${w.worker.id}/approvals?date=${w.yesterday}`,
  );
  await links.getByRole('link', { name: /^Timesheet/ }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: `Timesheet: ${w.worker.name}` }),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`week=${mondayOf(w.yesterday)}`));
});

test('today: the open session is shown in FULL and never in a program reader’s CLIPPED row', async ({
  page,
}) => {
  await as(page, w.owner);
  await daily(page, { date: today, programId: w.programs.a.id });
  const full = row(page, w.worker.name);
  await expect(full.getByText('Clocked in', { exact: true })).toBeVisible();
  await expect(full).toContainText('Still clocked in');

  await as(page, w.programReader);
  const bodies: string[] = [];
  page.on('response', async (res) => {
    if (res.url().includes('/api/v1/attendance/day?')) bodies.push(await res.text());
  });
  await daily(page, { date: today });
  const clipped = row(page, w.worker.name);
  await expect(clipped).toBeVisible();
  await expect(clipped.getByText('Limited view')).toBeVisible();
  await expect(clipped).not.toContainText('Clocked in');
  await expect(clipped).not.toContainText('Still clocked in');
  await expect(clipped).not.toContainText('On break');
  await expect(clipped).toContainText('Clocked within your duties');
  // A CLIPPED row's times are boundaries within covered duties, never labelled as clock events.
  await expect(clipped).not.toContainText('First clock-in');
  await expect(clipped).not.toContainText('Last clock-out');
  await expect(clipped).toContainText('Earliest time within your duties');
  await expect(page.getByText('Some rows are a limited view')).toBeVisible();
  // The age-protected minor is never listed, named or sent.
  await expect(page.getByText(w.minor.name)).toHaveCount(0);
  await page.waitForLoadState('networkidle');
  expect(bodies.length).toBeGreaterThan(0);
  for (const b of bodies) {
    expect(b).not.toContain(w.minor.id);
    expect(b).not.toContain('"CLOCKED_IN"');
  }
});

test('a CLIPPED row shows only the reader’s covered assignments', async ({ page }) => {
  await as(page, w.programReader);
  await daily(page, { date: w.yesterday });
  const clipped = row(page, w.worker.name);
  await expect(clipped.getByText('Limited view')).toBeVisible();
  await expect(clipped).not.toContainText('Clocked out');
  const api = await call<AttendanceDayList>(
    w.programReader,
    'GET',
    `/attendance/day?date=${w.yesterday}&limit=100`,
  );
  const item = api.items.find((i) => i.personId === w.worker.id)!;
  expect(item.visibility).toBe('CLIPPED');
  expect(item.status).toBeNull();
  expect(item.totals).toBeNull();
  // The Program B assignment (which the reader does not hold) is never sent or shown.
  expect(item.assignments.map((a) => a.assignmentId)).toEqual([w.worker.programA]);
  await expect(
    clipped.getByRole('list', { name: /^Approval by assignment/ }).getByRole('listitem'),
  ).toHaveCount(1);
  expect(api.items.map((i) => i.personId)).not.toContain(w.minor.id);
});

test('a program filter never infers membership: another program is an empty list', async ({
  page,
}) => {
  // The Program A reader filtering by Program B (which the worker is also in).
  await as(page, w.programReader);
  await daily(page, { date: w.yesterday, programId: w.programs.b.id });
  await expect(
    page.getByText('No people to show for this date and filter with your access.'),
  ).toBeVisible();
  await expect(page.getByText(w.worker.name)).toHaveCount(0);
  await expect(page.getByText('Nothing on this page')).toBeVisible();

  // A supervisor filtering by the supervisee's program: supervision never matches a filter.
  await as(page, w.supervisor);
  await daily(page, { date: w.covered, programId: w.programs.b.id });
  await expect(
    page.getByText('No people to show for this date and filter with your access.'),
  ).toBeVisible();
  await expect(rowOf(page, w.supervisee.id)).toHaveCount(0);
});

test('historical supervision: a supervisor sees only the dates the supervision covered', async ({
  page,
}) => {
  await as(page, w.supervisor);
  await daily(page, { date: w.covered });
  const r = rowOf(page, w.supervisee.id);
  await expect(r).toBeVisible();
  await expect(r.getByText('Limited view')).toBeVisible();
  await expect(r).not.toContainText('Clocked out');
  // The supervision has ended: the Person's profile (and name) is no longer readable, so the
  // row is labelled generically; the past day's attendance is still shown.
  await expect(r.getByRole('heading', { name: 'Person', exact: true })).toBeVisible();
  await expect(page.getByText(w.supervisee.name)).toHaveCount(0);

  await daily(page, { date: w.yesterday });
  await expect(rowOf(page, w.supervisee.id)).toHaveCount(0);

  // The timesheet lists only covered dates; yesterday is neither listed nor counted.
  const from = addDays(w.covered, -1);
  await page.goto(`/attendance/people/${w.supervisee.id}/timesheet?from=${from}&to=${w.yesterday}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Timesheet: Person' })).toBeVisible();
  await expect(page.getByRole('main').getByText('Limited view', { exact: true })).toBeVisible();
  const dayList = page.getByRole('list', { name: 'Days', exact: true });
  await expect(dayList).toBeVisible();
  const sheet = await call<AttendanceTimesheet>(
    w.supervisor,
    'GET',
    `/attendance/people/${w.supervisee.id}/timesheet?from=${from}&to=${w.yesterday}`,
  );
  expect(sheet.visibility).toBe('CLIPPED');
  expect(sheet.totals).toBeNull();
  expect(sheet.days.map((d) => d.date)).toContain(w.covered);
  expect(sheet.days.every((d) => d.date <= w.supervisionEnd)).toBe(true);
  await expect(dayList.locator(':scope > li')).toHaveCount(sheet.days.length);
  await expect(page.getByText(/^Worked$/)).toHaveCount(0);

  // The organization reader sees every date, with Person totals.
  await as(page, w.owner);
  await page.goto(`/attendance/people/${w.supervisee.id}/timesheet?from=${from}&to=${w.yesterday}`);
  await expect(page.getByRole('heading', { name: 'Period summary' })).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Days', exact: true }).locator(':scope > li'),
  ).toHaveCount(7);
  await expect(page.getByRole('main').getByText('Limited view', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/not approved figures and not payroll figures/)).toBeVisible();
});

test('age protection: a minor is never listed or opened without workforce.read_minors', async ({
  page,
}) => {
  await as(page, w.programReader);
  await page.goto(
    `/attendance/timesheets?programId=${w.programs.a.id}&week=${mondayOf(w.yesterday)}`,
  );
  await expect(page.getByRole('heading', { level: 1, name: 'Program timesheets' })).toBeVisible();
  const sheets = page.getByRole('list', { name: 'Timesheets' });
  await expect(sheets.getByRole('heading', { name: w.worker.name })).toBeVisible();
  await expect(sheets.getByText('Limited view').first()).toBeVisible();
  await expect(page.getByText(w.minor.name)).toHaveCount(0);

  await page.goto(`/attendance/people/${w.minor.id}/timesheet`);
  await expect(page.getByText('This is not available')).toBeVisible();
  await expect(page.getByText(w.minor.name)).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Timesheet: Person');
});

test('pending recalculation and an incomplete session are flagged, not guessed', async ({
  page,
}) => {
  await as(page, w.owner);
  await daily(page, { date: w.threeDaysAgo, programId: w.programs.b.id });
  await expect(row(page, w.pending.name)).toContainText('Recalculation pending');

  await daily(page, { date: w.twoDaysAgo, programId: w.programs.b.id });
  const open = row(page, w.open.name);
  await expect(open).toBeVisible();
  await expect(open).toContainText(/Still clocked in|Unresolved/);
  await expect(open).not.toContainText('Clocked out');
  // Program B people with no record that day: "No clock-in recorded", never "absent".
  await expect(row(page, w.supervisee.name)).toContainText('No clock-in recorded');
  await noForbiddenWording(page);
});

test('the daily list pages with the API cursor, 25 people per page', async ({ page }) => {
  await as(page, w.owner);
  await daily(page, { date: w.yesterday, programId: w.programC.id });
  await expect(rows(page)).toHaveCount(25);
  const pager = page.getByRole('navigation', { name: 'Pages', exact: true });
  await expect(pager).toContainText('25 on this page');
  await expect(pager.getByRole('button', { name: 'Previous' })).toBeDisabled();
  await pager.getByRole('button', { name: 'Next' }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(pager.getByRole('button', { name: 'Next' })).toBeDisabled();
  await pager.getByRole('button', { name: 'Previous' }).click();
  await expect(rows(page)).toHaveCount(25);
  await expect(rows(page).first()).toContainText('No clock-in recorded');
  await noForbiddenWording(page);

  // Changing the date restarts at the first page.
  await pager.getByRole('button', { name: 'Next' }).click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole('button', { name: 'Previous day' }).click();
  await expect(page).toHaveURL(new RegExp(`date=${addDays(w.yesterday, -1)}`));
  await expect(rows(page)).toHaveCount(25);
});

test('program timesheets list at most 10 people per page', async ({ page }) => {
  await as(page, w.owner);
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/attendance/timesheets?')) requests.push(req.url());
  });
  await page.goto(`/attendance/timesheets?week=${mondayOf(w.yesterday)}`);
  await expect(
    page.getByText('Program timesheets are listed one program at a time.'),
  ).toBeVisible();
  await page.getByLabel('Program').selectOption(w.programC.id);
  const sheets = page.getByRole('list', { name: 'Timesheets' });
  await expect(sheets.locator(':scope > li')).toHaveCount(10);
  const pager = page.getByRole('navigation', { name: 'Pages', exact: true });
  await pager.getByRole('button', { name: 'Next' }).click();
  await expect(sheets.locator(':scope > li')).toHaveCount(10);
  await pager.getByRole('button', { name: 'Next' }).click();
  await expect(sheets.locator(':scope > li')).toHaveCount(7);
  await expect(pager.getByRole('button', { name: 'Next' })).toBeDisabled();
  for (const url of requests) expect(new URL(url).searchParams.get('limit')).toBe('10');
  await expect(
    page.getByText(/not approved figures and not payroll figures/).first(),
  ).toBeVisible();
  await noForbiddenWording(page);

  // A Program A reader asking for Program B: an empty list, never a hint of who is in it.
  await as(page, w.programReader);
  await page.goto(`/attendance/timesheets?programId=${w.programs.b.id}`);
  await expect(
    page.getByText('No timesheets to show for this program and period with your access.'),
  ).toBeVisible();
});

test('timesheet periods: weeks, custom ranges up to 31 days, and invalid requests', async ({
  page,
}) => {
  await as(page, w.owner);
  await page.goto(`/attendance/people/${w.worker.id}/timesheet`);
  await expect(
    page.getByRole('heading', { level: 1, name: `Timesheet: ${w.worker.name}` }),
  ).toBeVisible();
  await expect(page.getByText(/^Week of /)).toBeVisible();
  await page.getByRole('button', { name: 'Next week' }).click();
  await expect(page).toHaveURL(new RegExp(`week=${addDays(mondayOf(today), 7)}`));
  await page.getByRole('button', { name: 'This week' }).click();
  await expect(page).toHaveURL(new RegExp(`week=${mondayOf(today)}`));

  await page.getByLabel('Period', { exact: true }).selectOption('CUSTOM');
  await page.getByLabel('From', { exact: true }).fill(addDays(today, -31));
  await page.getByLabel('To', { exact: true }).fill(today);
  await page.getByRole('button', { name: 'Show timesheet' }).click();
  await expect(page.getByText('Choose at most 31 days.')).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill(addDays(today, -30));
  await page.getByRole('button', { name: 'Show timesheet' }).click();
  await expect(page).toHaveURL(new RegExp(`from=${addDays(today, -30)}&to=${today}`));
  await expect(
    page.getByRole('list', { name: 'Days', exact: true }).locator(':scope > li'),
  ).toHaveCount(31);

  await page.goto(
    `/attendance/people/${w.worker.id}/timesheet?from=${today}&to=${addDays(today, 40)}`,
  );
  await expect(
    page.getByText(/Choose at most 31 days\. Showing the current week instead\./),
  ).toBeVisible();

  // Yesterday's day links to the Person-day view.
  await page.goto(`/attendance/people/${w.worker.id}/timesheet?week=${mondayOf(w.yesterday)}`);
  const days = page.getByRole('list', { name: 'Days', exact: true });
  await expect(days.locator(':scope > li')).toHaveCount(7);
  await expect(days.getByRole('link').first()).toHaveAttribute(
    'href',
    new RegExp(`^/attendance/people/${w.worker.id}\\?date=`),
  );
});

test('my timesheet shows my own days, with the same caveats', async ({ page }) => {
  await as(page, w.employee);
  await page.goto(`/my-attendance/timesheet?week=${mondayOf(w.yesterday)}`);
  await expect(page.getByRole('heading', { level: 1, name: 'My timesheet' })).toBeVisible();
  const days = page.getByRole('list', { name: 'Days', exact: true });
  await expect(days.locator(':scope > li')).toHaveCount(7);
  await expect(days.getByRole('link').first()).toHaveAttribute('href', /^\/my-attendance\?date=/);
  await expect(page.getByRole('main').getByText('Limited view', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/not approved figures and not payroll figures/)).toBeVisible();
  await noForbiddenWording(page);
  const sheet = await call<AttendanceTimesheet>(
    w.employee,
    'GET',
    `/me/attendance/timesheet?week=${mondayOf(w.yesterday)}`,
  );
  expect(sheet.personId).toBe(w.worker.id);
  expect(sheet.visibility).toBe('FULL');
});

test('keyboard: filters, paging and links work without a pointer', async ({ page }) => {
  await as(page, w.owner);
  await daily(page, { date: w.yesterday, programId: w.programC.id });
  await expect(rows(page)).toHaveCount(25);
  const next = page
    .getByRole('navigation', { name: 'Pages', exact: true })
    .getByRole('button', { name: 'Next' });
  await page.getByLabel('Program').focus();
  for (let i = 0; i < 400; i += 1) {
    if (await next.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(next).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(2);

  // From a row, Tab reaches its links in order and Enter follows them.
  const link = rows(page)
    .first()
    .getByRole('link', { name: /^Timesheet/ });
  await rows(page)
    .first()
    .getByRole('link', { name: /^Day detail and exceptions/ })
    .focus();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: /^Timesheet: / })).toBeVisible();
});

test('daily list and timesheets pass axe and do not scroll horizontally at every width', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const screens: [Signed, string, string][] = [
    [w.owner, 'daily', `/attendance/daily?date=${w.yesterday}&programId=${w.programs.a.id}`],
    [w.programReader, 'daily-clipped', `/attendance/daily?date=${today}`],
    [
      w.owner,
      'person-timesheet',
      `/attendance/people/${w.worker.id}/timesheet?week=${mondayOf(w.yesterday)}`,
    ],
    [
      w.owner,
      'program-timesheets',
      `/attendance/timesheets?programId=${w.programs.a.id}&week=${mondayOf(w.yesterday)}`,
    ],
    [w.employee, 'my-timesheet', `/my-attendance/timesheet?week=${mondayOf(w.yesterday)}`],
  ];
  const violations: string[] = [];
  for (const [who, label, url] of screens) {
    await as(page, who);
    for (const [size, viewport] of Object.entries(VIEWPORTS)) {
      await page.setViewportSize(viewport);
      await page.goto(url);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByText(/^Loading/)).toHaveCount(0);
      if (label === 'program-timesheets') {
        await page.getByRole('group').first().locator('summary').click();
      }
      violations.push(...(await axe(page, `${label}@${size}`)));
      await noHorizontalScroll(page, `${label}@${size}`);
    }
  }
  expect(violations).toEqual([]);
});
