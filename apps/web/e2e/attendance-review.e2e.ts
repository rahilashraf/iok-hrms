import AxeBuilder from '@axe-core/playwright';
import type { AttendanceDayView, AttendanceExceptionItem } from '@iok/contracts';
import { expect, type Page, test } from '@playwright/test';
import { manualEvent } from './support/attendance-world';
import { closeDb, db } from './support/fixtures';
import {
  at,
  buildReviewWorld,
  drainDerivation,
  exceptionsFor,
  type ReviewWorld,
  workerEvents,
} from './support/review-world';
import { call, type Signed } from './support/scoped-world';
import { allocationCandidates } from '../src/lib/attendance-review';
import { settled, useSession } from './support/ui';

/**
 * Phase 4.8 F2: attendance review and evidence screens against the real API, the production web
 * build and a disposable database. Synthetic people and accounts only (review-world.ts).
 *
 * Covers: the exception queue and detail (FULL for the organization; SCOPED for a program
 * reader, who must choose a program and never sees Person-level, other-program or age-protected
 * items), resolve, reopen, dismiss on a stale version (refresh, never retried), bulk dismissal of
 * INFO items with per-item results, self-review refusal, correction-request accept and reject
 * (reject-only kinds explained), attendance records with manual entry, correction, undo and a
 * stale chain head, organization-only allocation decisions with a stale derivation, keyboard
 * use, axe (WCAG 2.0–2.2 A/AA) at desktop, tablet, phone and 320 CSS px, and no horizontal
 * scrolling.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
  narrow: { width: 320, height: 640 },
} as const;

const LABEL = {
  late: 'Started after the scheduled time',
  early: 'Finished before the scheduled time',
  unscheduled: 'Time outside scheduled duties',
  ambiguous: 'Time could match more than one assignment',
};

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let w: ReviewWorld;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildReviewWorld();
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

async function exceptionRow(id: string) {
  const r = await db().query<{ status: string; resolution_reason: string | null }>(
    `SELECT status::text AS status, resolution_reason FROM attendance_exceptions WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

async function ownerItems(): Promise<AttendanceExceptionItem[]> {
  return (await exceptionsFor(w.owner, w.yesterday)).items;
}

function first(items: AttendanceExceptionItem[], personId: string, type: string) {
  const found = items.find((i) => i.personId === personId && i.type === type);
  if (!found) throw new Error(`fixture: no ${type} for ${personId}`);
  return found;
}

const exceptionList = (page: Page) => page.getByRole('list', { name: 'Exceptions' });

test('navigation offers the review screens by permission', async ({ page }) => {
  await as(page, w.owner);
  await page.goto('/attendance');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Exceptions' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Correction requests' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Exceptions' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Attendance exceptions' }),
  ).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Exceptions' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(nav.getByRole('link', { name: 'Attendance', exact: true })).not.toHaveAttribute(
    'aria-current',
    'page',
  );

  // A read-only program reader: exceptions, but no correction-request review.
  await as(page, w.programReader);
  await page.goto('/attendance');
  await expect(nav.getByRole('link', { name: 'Exceptions' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Correction requests' })).toHaveCount(0);
  await page.goto('/attendance/correction-requests');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();

  // The employee (SELF only): none of it.
  await as(page, w.employee);
  await page.goto('/attendance/exceptions');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

test('the organization queue lists every open exception with names (FULL)', async ({ page }) => {
  const items = await ownerItems();
  await as(page, w.owner);
  await page.goto('/attendance/exceptions');
  const list = exceptionList(page);
  await expect(list.getByRole('listitem')).toHaveCount(items.length);
  await expect(list).toContainText(w.kid.name);
  await expect(list).toContainText(w.late.name);
  await expect(list).toContainText(LABEL.ambiguous);
  // FULL: no visibility note.
  await expect(list).not.toContainText('Details limited to your access');
  // Only INFO items can be selected for bulk dismissal (FRONTEND-AND-UX §2.5).
  const info = items.filter((i) => i.severity === 'INFO').length;
  await expect(list.getByRole('checkbox')).toHaveCount(info);
});

test('a program reader must choose a program and sees only covered, unprotected items', async ({
  page,
}) => {
  await as(page, w.programReader);
  await page.goto('/attendance/exceptions');
  await expect(page.getByText('Choose a program', { exact: true })).toBeVisible();
  await page.getByLabel('Program').selectOption({ label: w.programs.a.name });
  await page.getByRole('button', { name: 'Show exceptions' }).click();
  const api = await exceptionsFor(w.programReader, w.yesterday, { programId: w.programs.a.id });
  expect(api.items.every((i) => i.personId === w.late.id && i.visibility === 'SCOPED')).toBe(true);
  const list = exceptionList(page);
  await expect(list.getByRole('listitem')).toHaveCount(api.items.length);
  await expect(list).toContainText(w.late.name);
  await expect(list).toContainText('Details limited to your access');
  const main = page.getByRole('main');
  // Never the age-protected Person, a Person-level type, or the other program.
  await expect(main).not.toContainText(w.kid.name);
  await expect(list).not.toContainText(LABEL.ambiguous);
  await expect(list).not.toContainText(LABEL.unscheduled);
  await expect(main).not.toContainText(w.programs.b.name);
  // Read-only: nothing to select or decide.
  await expect(main.getByRole('checkbox')).toHaveCount(0);

  // The age-protected Person's item of the same type, and a Person-level item, are not
  // available, and look exactly like an exception that does not exist.
  const all = await ownerItems();
  for (const id of [
    first(all, w.kid.id, 'LATE_START').id,
    first(all, w.worker.id, 'AMBIGUOUS_ALLOCATION').id,
    '00000000-0000-4000-8000-000000000000',
  ]) {
    await page.goto(`/attendance/exceptions/${id}`);
    await expect(page.getByText('This is not available')).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(w.kid.name);
    await expect(page.getByRole('button', { name: 'Resolve' })).toHaveCount(0);
  }

  // A SCOPED item: no times, no details, no decision buttons.
  const scoped = api.items[0]!;
  await page.goto(`/attendance/exceptions/${scoped.id}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Details limited to your access')).toBeVisible();
  await expect(page.getByText('Recorded facts')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resolve' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reopen' })).toHaveCount(0);
});

test('an organization reviewer resolves with a reason, then reopens', async ({ page }) => {
  const item = first(await ownerItems(), w.worker.id, 'AMBIGUOUS_ALLOCATION');
  await as(page, w.owner);
  await page.goto('/attendance/exceptions');
  await exceptionList(page)
    .getByRole('listitem')
    .filter({ hasText: w.worker.name })
    .first()
    .getByRole('link')
    .click();
  await expect(page).toHaveURL(/\/attendance\/exceptions\/[0-9a-f-]{36}$/);
  await page.goto(`/attendance/exceptions/${item.id}`);
  await expect(page.getByRole('heading', { level: 1, name: LABEL.ambiguous })).toBeVisible();
  await expect(page.getByText('Recorded facts').or(page.getByText('Raised'))).not.toHaveCount(0);

  await page.getByRole('button', { name: 'Resolve' }).click();
  const dialog = page.getByRole('dialog', { name: `Resolve: ${LABEL.ambiguous}` });
  await dialog.getByRole('button', { name: 'Resolve' }).click();
  await expect(dialog.getByText('Give a reason of at least 5 characters.')).toBeVisible();
  expect((await exceptionRow(item.id))?.status).toBe('OPEN');
  await dialog.getByLabel('Reason').fill('Checked against the duty roster');
  await dialog.getByRole('button', { name: 'Resolve' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Exception resolved.')).toBeVisible();
  await expect(page.getByText('Resolved', { exact: true })).toBeVisible();
  await expect(page.getByText('Checked against the duty roster')).toBeVisible();
  await expect(page.getByRole('main')).toContainText('· You');
  expect(await exceptionRow(item.id)).toEqual({
    status: 'RESOLVED',
    resolution_reason: 'Checked against the duty roster',
  });

  await page.getByRole('button', { name: 'Reopen' }).click();
  const reopen = page.getByRole('dialog', { name: `Reopen: ${LABEL.ambiguous}` });
  await reopen.getByLabel('Reason').fill('Resolved by mistake');
  await reopen.getByRole('button', { name: 'Reopen' }).click();
  await expect(page.getByText('Exception reopened.')).toBeVisible();
  await expect(page.getByText('Open', { exact: true })).toBeVisible();
  expect((await exceptionRow(item.id))?.status).toBe('OPEN');
});

test('a stale version is refused, explained and refreshed, never retried', async ({ page }) => {
  const items = (await ownerItems()).filter(
    (i) => i.personId === w.worker.id && i.type === 'AMBIGUOUS_ALLOCATION',
  );
  const item = items[items.length - 1]!;
  await as(page, w.owner);
  await page.goto(`/attendance/exceptions/${item.id}`);
  await expect(page.getByRole('button', { name: 'Dismiss' })).toBeVisible();
  // Another reviewer dismisses it meanwhile.
  await call(w.orgManager, 'POST', `/attendance/exceptions/${item.id}/resolve`, {
    version: item.version,
    resolution: 'DISMISSED',
    reason: 'Dismissed by the other reviewer',
  });
  await page.getByRole('button', { name: 'Dismiss' }).click();
  const dialog = page.getByRole('dialog', { name: `Dismiss: ${LABEL.ambiguous}` });
  await dialog.getByLabel('Reason').fill('No action needed here');
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dialog.getByText('This changed since you loaded it')).toBeVisible();
  await expect(dialog.getByText(/Nothing was changed/)).toBeVisible();
  // The reason stays as typed; the reviewer's own reason was not recorded.
  await expect(dialog.getByLabel('Reason')).toHaveValue('No action needed here');
  expect((await exceptionRow(item.id))?.resolution_reason).toBe('Dismissed by the other reviewer');
  await dialog.getByRole('button', { name: 'Refresh' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Dismissed', { exact: true }).first()).toBeVisible();
  // The other reviewer is never named.
  await expect(page.getByRole('main')).toContainText('· Another reviewer');
  await expect(page.getByRole('main')).not.toContainText(w.orgManager.account.displayName);
});

test('a reviewer cannot decide an exception about their own Person', async ({ page }) => {
  const item = first(await ownerItems(), w.selfie.id, 'UNSCHEDULED_ATTENDANCE');
  await as(page, w.orgManager);
  await page.goto(`/attendance/exceptions/${item.id}`);
  await page.getByRole('button', { name: 'Resolve' }).click();
  const dialog = page.getByRole('dialog', { name: `Resolve: ${LABEL.unscheduled}` });
  await dialog.getByLabel('Reason').fill('Trying to clear my own record');
  await dialog.getByRole('button', { name: 'Resolve' }).click();
  await expect(
    dialog.getByText('You cannot review your own attendance', { exact: true }),
  ).toBeVisible();
  expect((await exceptionRow(item.id))?.status).toBe('OPEN');
});

test('a program manager bulk-dismisses INFO items with one reason and sees each result', async ({
  page,
}) => {
  await as(page, w.programManager);
  await page.goto('/attendance/exceptions');
  await page.getByLabel('Program').selectOption({ label: w.programs.a.name });
  await page.getByRole('button', { name: 'Show exceptions' }).click();
  const list = exceptionList(page);
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await page.getByLabel('Select all information-only items on this page').check();
  await page.getByRole('button', { name: 'Dismiss selected (2)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Dismiss 2 information-only items' });
  await dialog.getByLabel('Reason').fill('Lateness agreed in advance');
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('2 dismissed')).toBeVisible();
  await expect(page.getByText('No exceptions match these filters.')).toBeVisible();
  const rows = await db().query<{ status: string }>(
    `SELECT status::text AS status FROM attendance_exceptions WHERE person_id = $1`,
    [w.late.id],
  );
  expect(rows.rows.map((r) => r.status)).toEqual(['DISMISSED', 'DISMISSED']);
  // The age-protected Person's items were never offered and are untouched.
  const kid = await db().query<{ status: string }>(
    `SELECT status::text AS status FROM attendance_exceptions WHERE person_id = $1`,
    [w.kid.id],
  );
  expect(kid.rows.every((r) => r.status === 'OPEN')).toBe(true);
});

test('correction requests: reject-only kinds are explained; accept and reject with reasons', async ({
  page,
}) => {
  await as(page, w.owner);
  await page.goto('/attendance/correction-requests');
  const list = page.getByRole('list', { name: 'Correction requests' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const other = list.getByRole('listitem').filter({ hasText: 'Something else' });
  const wrong = list.getByRole('listitem').filter({ hasText: 'Wrong time' });
  await expect(other.getByRole('button', { name: 'Accept' })).toHaveCount(0);
  await expect(other).toContainText('cannot be accepted automatically');
  await expect(wrong).toContainText('I left at four, the kiosk was slow');

  await wrong.getByRole('button', { name: 'Accept' }).click();
  const accept = page.getByRole('dialog', { name: 'Accept this request' });
  await accept.getByLabel('Reason').fill('Confirmed with the program lead');
  await accept.getByRole('button', { name: 'Accept' }).click();
  await expect(accept).toBeHidden();
  await expect(page.getByText('Request accepted.')).toBeVisible();

  await other.getByRole('button', { name: 'Reject' }).click();
  const reject = page.getByRole('dialog', { name: 'Reject this request' });
  await reject.getByLabel('Reason').fill('The break was recorded correctly');
  await reject.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Request rejected.')).toBeVisible();
  await expect(page.getByText('No requests match these filters.')).toBeVisible();

  const rows = await db().query<{ kind: string; status: string; decision_reason: string }>(
    `SELECT kind::text AS kind, status::text AS status, decision_reason
       FROM attendance_correction_requests WHERE person_id = $1 ORDER BY kind`,
    [w.worker.id],
  );
  expect(rows.rows).toEqual([
    { kind: 'OTHER', status: 'REJECTED', decision_reason: 'The break was recorded correctly' },
    { kind: 'WRONG_TIME', status: 'ACCEPTED', decision_reason: 'Confirmed with the program lead' },
  ]);
  // The decided list names the decider only as "you".
  await page.getByLabel('Status').selectOption('ACCEPTED');
  await page.getByRole('button', { name: 'Show requests' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('by you');
});

test('attendance records: corrections are shown, manual entry validates then records once', async ({
  page,
}) => {
  await as(page, w.owner);
  await page.goto(`/attendance/people/${w.worker.id}/events?from=${w.yesterday}&to=${w.yesterday}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Attendance records' })).toBeVisible();
  const records = page.getByRole('list', { name: 'Records' });
  // The accepted WRONG_TIME request corrected yesterday's clock-out.
  const clockOut = records
    .getByRole('listitem')
    .filter({ hasText: /^Clock out/ })
    .first();
  await expect(clockOut).toContainText('Corrected');
  await expect(clockOut.getByRole('list', { name: 'Changes' })).toContainText('Corrected to');

  // Manual entry for selfie (another Person), with validation first.
  await page.goto(`/attendance/people/${w.selfie.id}/events?from=${w.yesterday}&to=${w.yesterday}`);
  await page.getByRole('button', { name: 'Record an event' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record an attendance event' });
  await dialog.getByLabel('Time (Toronto)').fill('');
  await dialog.getByRole('button', { name: 'Record event' }).click();
  await expect(dialog.getByText('Choose what to record.')).toBeVisible();
  await expect(dialog.getByText('Enter a time.')).toBeVisible();
  await dialog.getByLabel('Event').selectOption('CLOCK_IN');
  await dialog.getByLabel('Date').fill(w.yesterday);
  await dialog.getByLabel('Time (Toronto)').fill('14:00');
  await dialog.getByLabel('Reason').fill('Kiosk was offline after lunch');
  await dialog.getByRole('button', { name: 'Record event' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/^Clock in recorded for/)).toBeVisible();
  const rows = await db().query<{ n: string }>(
    `SELECT count(*)::text AS n FROM attendance_events
      WHERE person_id = $1 AND source = 'MANUAL' AND type = 'CLOCK_IN' AND reason = $2`,
    [w.selfie.id, 'Kiosk was offline after lunch'],
  );
  expect(rows.rows[0]?.n).toBe('1');
  await expect(records.getByRole('listitem').filter({ hasText: /^Clock in/ })).toHaveCount(2);
});

test('a reviewer cannot record attendance for their own Person', async ({ page }) => {
  await as(page, w.orgManager);
  await page.goto(`/attendance/people/${w.selfie.id}/events?from=${w.yesterday}&to=${w.yesterday}`);
  await page.getByRole('button', { name: 'Record an event' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record an attendance event' });
  await dialog.getByLabel('Event').selectOption('CLOCK_OUT');
  await dialog.getByLabel('Date').fill(w.yesterday);
  await dialog.getByLabel('Time (Toronto)').fill('15:00');
  await dialog.getByLabel('Reason').fill('Closing my own session');
  await dialog.getByRole('button', { name: 'Record event' }).click();
  await expect(
    dialog.getByText('You cannot review your own attendance', { exact: true }),
  ).toBeVisible();
});

test('correct a time, undo the correction, and refuse a stale chain head', async ({ page }) => {
  await as(page, w.owner);
  const url = `/attendance/people/${w.worker.id}/events?from=${w.yesterday}&to=${w.yesterday}`;
  await page.goto(url);
  const clockIn = () =>
    page
      .getByRole('list', { name: 'Records' })
      .getByRole('listitem')
      .filter({ hasText: /^Clock in/ })
      .first();

  await clockIn().getByRole('button', { name: 'Correct time' }).click();
  const correct = page.getByRole('dialog', { name: 'Correct the time: Clock in' });
  await expect(correct.getByLabel('Corrected time (Toronto)')).toHaveValue('08:55');
  // Saving the time unchanged would only drop seconds: refused before anything is sent.
  await correct.getByLabel('Reason').fill('No real change');
  await correct.getByRole('button', { name: 'Save correction' }).click();
  await expect(correct.getByText('Enter a time different from the current one.')).toBeVisible();
  await correct.getByLabel('Corrected time (Toronto)').fill('08:50');
  await correct.getByLabel('Reason').fill('Arrived at ten to nine');
  await correct.getByRole('button', { name: 'Save correction' }).click();
  await expect(correct).toBeHidden();
  await expect(page.getByText(/^Clock in corrected to/)).toBeVisible();
  await expect(clockIn()).toContainText('Corrected');

  await clockIn().getByRole('button', { name: 'Void…' }).click();
  const undo = page.getByRole('dialog', { name: 'Void: Clock in' });
  await undo.getByLabel('Undo the last correction only').check();
  await undo.getByLabel('Reason').fill('Correction entered in error');
  await undo.getByRole('button', { name: 'Void' }).click();
  await expect(page.getByText('Last correction undone.')).toBeVisible();
  await expect(clockIn().getByRole('list', { name: 'Changes' })).toContainText(
    'Last correction undone',
  );

  // Someone else corrects the chain meanwhile: the page's head is stale.
  const events = await workerEvents(w.owner, w.worker.id, w.yesterday);
  const root = events.items.find(
    (e) => e.type === 'CLOCK_IN' && e.id === e.rootEventId && e.localDate === w.yesterday,
  );
  await call(
    w.owner,
    'POST',
    `/attendance/events/${root!.effective!.headEventId}/correct`,
    { correctedOccurredAt: at(w.yesterday, '08:45'), reason: 'Corrected on another device' },
    { key: true },
  );
  await clockIn().getByRole('button', { name: 'Correct time' }).click();
  const stale = page.getByRole('dialog', { name: 'Correct the time: Clock in' });
  await stale.getByLabel('Corrected time (Toronto)').fill('08:40');
  await stale.getByLabel('Reason').fill('Arrived even earlier');
  await stale.getByRole('button', { name: 'Save correction' }).click();
  await expect(stale.getByText('This changed since you loaded it')).toBeVisible();
  await stale.getByRole('button', { name: 'Refresh' }).click();
  await expect(clockIn().getByRole('list', { name: 'Changes' })).toContainText(
    'Corrected on another device',
  );
  const after = await workerEvents(w.owner, w.worker.id, w.yesterday);
  expect(after.items.some((e) => e.reason === 'Arrived even earlier')).toBe(false);
});

test('a program reader cannot open records spanning another program', async ({ page }) => {
  await as(page, w.programReader);
  await page.goto(`/attendance/people/${w.worker.id}/events?from=${w.yesterday}&to=${w.yesterday}`);
  await expect(page.getByText('This is not available')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record an event' })).toHaveCount(0);
  await page.goto(`/attendance/people/${w.kid.id}/events?from=${w.yesterday}&to=${w.yesterday}`);
  await expect(page.getByText('This is not available')).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText('Kidtest');
});

test('allocation decisions are organization-only', async ({ page }) => {
  await as(page, w.programManager);
  await page.goto(`/attendance/people/${w.late.id}?date=${w.yesterday}`);
  await expect(
    page.getByRole('link', { name: 'Attendance records and corrections' }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Allocation decisions' })).toHaveCount(0);
  await page.goto(`/attendance/people/${w.late.id}/allocations?date=${w.yesterday}`);
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

test('an organization reviewer allocates time, and a stale derivation is refused', async ({
  page,
}) => {
  await drainDerivation();
  await as(page, w.owner);
  await page.goto(`/attendance/people/${w.worker.id}?date=${w.yesterday}`);
  await page.getByRole('link', { name: 'Allocation decisions' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Allocation decisions' })).toBeVisible();
  const view = await call<AttendanceDayView>(
    w.owner,
    'GET',
    `/attendance/people/${w.worker.id}/day?date=${w.yesterday}`,
  );
  const expected = allocationCandidates(view, w.yesterday).length;
  expect(expected).toBeGreaterThanOrEqual(2);
  const pieces = page.getByRole('list', { name: 'Time to allocate' }).getByRole('listitem');
  await expect(pieces).toHaveCount(expected);
  await expect(page.getByText('No decisions recorded for this date.')).toBeVisible();

  await pieces.last().getByRole('button', { name: 'Allocate…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Allocate time' });
  await dialog.getByRole('button', { name: 'Record decision' }).click();
  await expect(dialog.getByText('Choose an assignment.')).toBeVisible();
  const options = await dialog.getByLabel('Assignment').locator('option').allTextContents();
  const caretaking = options.find((o) => o.includes(w.programs.b.name));
  expect(caretaking).toBeTruthy();
  await dialog.getByLabel('Assignment').selectOption({ label: caretaking! });
  await dialog.getByLabel('Reason').fill('Stayed to lock up the building');
  await dialog.getByRole('button', { name: 'Record decision' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Decision recorded.')).toBeVisible();
  const decisions = page.getByRole('list', { name: 'Decisions' });
  await expect(decisions).toContainText('Stayed to lock up the building');
  await expect(decisions).toContainText('Current');
  await expect(decisions).toContainText('You');

  // Settle, reload, then let the day change underneath the open page.
  await drainDerivation();
  await page.reload();
  await expect(pieces).toHaveCount(expected - 1);
  // New evidence on today's open session queues a recalculation that covers yesterday.
  await manualEvent(
    w.owner,
    w.worker.id,
    'BREAK_START',
    new Date(Date.now() - 60_000).toISOString(),
  );
  await pieces.first().getByRole('button', { name: 'Allocate…' }).click();
  const stale = page.getByRole('dialog', { name: 'Allocate time' });
  await stale.getByLabel('Assignment').selectOption({ index: 1 });
  await stale.getByLabel('Reason').fill('Arrived early to set up');
  await stale.getByRole('button', { name: 'Record decision' }).click();
  await expect(stale.getByText('This changed since you loaded it')).toBeVisible();
  const count = await db().query<{ n: string }>(
    `SELECT count(*)::text AS n FROM attendance_allocation_decisions WHERE person_id = $1`,
    [w.worker.id],
  );
  expect(count.rows[0]?.n).toBe('1');
  await stale.getByRole('button', { name: 'Refresh' }).click();
  await expect(
    page.getByText('Recalculating').or(page.getByText(/being recalculated/)),
  ).not.toHaveCount(0);
  await drainDerivation();
});

test('keyboard: open an exception, open and dismiss a dialog without a pointer', async ({
  page,
}) => {
  await as(page, w.owner);
  await page.goto('/attendance/exceptions');
  const link = exceptionList(page).getByRole('link').first();
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/attendance\/exceptions\/[0-9a-f-]{36}$/);
  const action = page.getByRole('button', { name: /^(Resolve|Reopen)$/ }).first();
  await expect(action).toBeVisible();
  for (let i = 0; i < 60; i += 1) {
    if (await action.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(action).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('review screens pass axe and do not scroll horizontally at every width', async ({ page }) => {
  test.setTimeout(300_000);
  await as(page, w.owner);
  const items = await ownerItems();
  const pages = [
    ['exceptions', '/attendance/exceptions'],
    ['exception', `/attendance/exceptions/${items[0]!.id}`],
    ['corrections', '/attendance/correction-requests'],
    ['records', `/attendance/people/${w.worker.id}/events?from=${w.yesterday}&to=${w.yesterday}`],
    ['allocations', `/attendance/people/${w.worker.id}/allocations?date=${w.yesterday}`],
  ] as const;
  const violations: string[] = [];
  for (const [name, size] of Object.entries(VIEWPORTS)) {
    await page.setViewportSize(size);
    for (const [label, url] of pages) {
      await page.goto(url);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
      violations.push(...(await axe(page, `${label}@${name}`)));
      await noHorizontalScroll(page, `${label}@${name}`);
    }
    // A reason dialog, open, with a validation error.
    await page.goto(pages[3][1]);
    await page.getByRole('button', { name: 'Record an event' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record an attendance event' });
    await dialog.getByRole('button', { name: 'Record event' }).click();
    await expect(dialog.getByText('Choose what to record.')).toBeVisible();
    violations.push(...(await axe(page, `manual-dialog@${name}`)));
    await noHorizontalScroll(page, `manual-dialog@${name}`);
  }
  expect(violations).toEqual([]);
});
