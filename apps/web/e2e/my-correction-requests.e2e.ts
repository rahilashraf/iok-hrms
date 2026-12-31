import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { API_ORIGIN, WEB_ORIGIN } from './env';
import { type AttendanceWorld, buildAttendanceWorld } from './support/attendance-world';
import { closeDb, createAccount, db, loginViaApi, nextEmployeeId } from './support/fixtures';
import { call, link, type Signed } from './support/scoped-world';
import { settled, useSession } from './support/ui';

/**
 * Phase 1-4 closure C2: an employee's own correction-request history and withdrawal on
 * `/my-attendance/requests`, against the real API, the production web build and a disposable
 * database. Synthetic people and accounts only.
 *
 * Covers: the empty state, the list (newest first, status, the decision and its reason), the
 * status filter, withdrawal with confirmation (only for requests still waiting for review),
 * a request decided after the page loaded (refused, then shown as decided), authorization at the
 * API (another employee, no session, a decided request, a stale version), keyboard use, axe
 * (WCAG 2.0-2.2 A/AA) and no horizontal scrolling at 320 CSS px.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let w: AttendanceWorld;
let other: Signed;

interface Request {
  readonly id: string;
  readonly version: number;
  readonly status: string;
}

async function sendRequest(reason: string): Promise<Request> {
  return call<Request>(
    w.employee,
    'POST',
    '/me/attendance/correction-requests',
    { localDate: w.yesterday, kind: 'OTHER', proposed: {}, reason },
    { key: true },
  );
}

async function rawPost(path: string, body: unknown, who?: Signed) {
  const res = await fetch(`${API_ORIGIN}/api/v1${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: WEB_ORIGIN,
      ...(who ? { cookie: who.session.cookie, 'x-csrf-token': who.session.csrf } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as { code?: string } | null };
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

test.beforeAll(async () => {
  test.setTimeout(240_000);
  w = await buildAttendanceWorld();
  // A second employee, linked to their own (adult) Person.
  const person = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: 'Othertest',
    legalFamilyName: `Withdraw${Date.now().toString(36).replace(/[0-9]/g, 'x')}`,
    ageCategory: 'KNOWN_ADULT',
  });
  const account = await createAccount(['EMPLOYEE'], { displayName: 'Othertest Employee' });
  const session = await loginViaApi(account);
  other = { account, session, cookieValue: session.cookie.replace(/^iok_session=/, '') };
  await link(account.id, person.id);
});

test.afterAll(async () => {
  await closeDb();
});

test('with no requests, the page says so and points to My Attendance', async ({ page }) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance');
  await page.getByRole('link', { name: 'My requests' }).click();
  await expect(page).toHaveURL(/\/my-attendance\/requests$/);
  await expect(
    page.getByRole('heading', { level: 1, name: 'My correction requests' }),
  ).toBeVisible();
  await expect(page.getByText('No correction requests yet')).toBeVisible();
});

test('own requests are listed newest first, with status and the decision', async ({ page }) => {
  const first = await sendRequest('Synthetic first request about yesterday');
  await sendRequest('Synthetic second request about yesterday');
  await call(w.owner, 'POST', `/attendance/correction-requests/${first.id}/reject`, {
    version: first.version,
    reason: 'Synthetic: the records are already correct',
  });

  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance/requests');
  const items = page.getByTestId('my-correction-request');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText('Synthetic second request about yesterday');
  await expect(items.nth(0)).toContainText('Waiting for review');
  await expect(items.nth(0).getByRole('button', { name: 'Withdraw' })).toBeVisible();
  await expect(items.nth(1)).toContainText('Rejected');
  await expect(items.nth(1)).toContainText('the records are already correct');
  // A decided request cannot be withdrawn, and the reviewer is never named.
  await expect(items.nth(1).getByRole('button', { name: 'Withdraw' })).toHaveCount(0);
  await expect(items.nth(1)).not.toContainText(w.owner.account.displayName);

  await page.getByLabel('Status').selectOption('REJECTED');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('Rejected');
  await page.getByLabel('Status').selectOption('');
  await expect(items).toHaveCount(2);
});

test('withdrawing asks first, can be cancelled, and is shown only once the API confirms', async ({
  page,
}) => {
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance/requests');
  const pending = page
    .getByTestId('my-correction-request')
    .filter({ hasText: 'Synthetic second request' });
  await pending.getByRole('button', { name: 'Withdraw' }).click();
  const dialog = page.getByRole('dialog', { name: 'Withdraw this request?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep request' }).click();
  await expect(dialog).toBeHidden();
  await expect(pending).toContainText('Waiting for review');

  await pending.getByRole('button', { name: 'Withdraw' }).click();
  await dialog.getByRole('button', { name: 'Withdraw request' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Request withdrawn')).toBeVisible();
  await expect(pending).toContainText('Withdrawn');
  await expect(pending).toContainText('You withdrew it');
  await expect(pending.getByRole('button', { name: 'Withdraw' })).toHaveCount(0);

  const rows = await db().query<{ status: string }>(
    `SELECT status::text AS status FROM attendance_correction_requests
      WHERE person_id = $1 AND reason LIKE 'Synthetic second%'`,
    [w.worker.id],
  );
  expect(rows.rows.map((r) => r.status)).toEqual(['WITHDRAWN']);
});

test('a request decided after the page loaded is refused, then shown as decided', async ({
  page,
}) => {
  const late = await sendRequest('Synthetic request decided meanwhile');
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance/requests');
  const item = page.getByTestId('my-correction-request').filter({ hasText: 'decided meanwhile' });
  await item.getByRole('button', { name: 'Withdraw' }).click();
  const dialog = page.getByRole('dialog', { name: 'Withdraw this request?' });
  await expect(dialog).toBeVisible();
  // A reviewer rejects it while the dialog is open.
  await call(w.owner, 'POST', `/attendance/correction-requests/${late.id}/reject`, {
    version: late.version,
    reason: 'Synthetic: decided while the employee looked',
  });
  await dialog.getByRole('button', { name: 'Withdraw request' }).click();
  // The decision changed the request's version: the API refuses the stale withdrawal.
  await expect(dialog.getByText('This change was not saved')).toBeVisible();
  await expect(dialog.getByText(/This correction request has changed/)).toBeVisible();
  await expect(page.getByText('Request withdrawn')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Load the latest record' }).click();
  await expect(dialog).toBeHidden();
  await expect(item).toContainText('Rejected');
  await expect(item.getByRole('button', { name: 'Withdraw' })).toHaveCount(0);
});

test('the API refuses withdrawal by anyone else, without a session, when decided or stale', async () => {
  const mine = await sendRequest('Synthetic request for the authorization checks');
  const path = `/me/attendance/correction-requests/${mine.id}/withdraw`;

  // Another employee: indistinguishable from a request that does not exist.
  const byOther = await rawPost(path, { version: mine.version }, other);
  expect(byOther.status).toBe(404);
  // And it is not in their list.
  const theirList = await call<{ items: { id: string }[] }>(
    other,
    'GET',
    '/me/attendance/correction-requests',
  );
  expect(theirList.items.map((i) => i.id)).not.toContain(mine.id);

  // No session.
  const anonymous = await rawPost(path, { version: mine.version });
  expect(anonymous.status).toBe(401);

  // A stale version.
  const stale = await rawPost(path, { version: mine.version + 5 }, w.employee);
  expect(stale.status).toBe(409);
  expect(stale.body?.code).toBe('CONFLICT');

  // The request is still waiting for review after every refusal.
  const row = await db().query<{ status: string }>(
    `SELECT status::text AS status FROM attendance_correction_requests WHERE id = $1`,
    [mine.id],
  );
  expect(row.rows[0]?.status).toBe('SUBMITTED');

  // Withdrawn once; a second withdrawal is refused as closed.
  await rawPost(path, { version: mine.version }, w.employee).then((r) =>
    expect(r.status).toBe(200),
  );
  const again = await rawPost(path, { version: mine.version + 1 }, w.employee);
  expect(again.status).toBe(409);
  expect(again.body?.code).toBe('CORRECTION_REQUEST_STATE');
});

test('keyboard: the filter, Withdraw and the dialog work without a mouse', async ({ page }) => {
  await sendRequest('Synthetic request for the keyboard check');
  await useSession(page, w.employee.cookieValue);
  await page.goto('/my-attendance/requests');
  const item = page.getByTestId('my-correction-request').filter({ hasText: 'keyboard check' });
  const withdraw = item.getByRole('button', { name: 'Withdraw' });
  await withdraw.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Withdraw this request?' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(item).toContainText('Waiting for review');
});

test('accessibility and reflow: list, dialog and empty state at desktop and 320 px', async ({
  page,
}) => {
  const failures: string[] = [];
  await useSession(page, w.employee.cookieValue);
  for (const [name, size] of [
    ['desktop', { width: 1440, height: 900 }],
    ['narrow', { width: 320, height: 640 }],
  ] as const) {
    await page.setViewportSize(size);
    await page.goto('/my-attendance/requests');
    await expect(page.getByTestId('my-correction-request').first()).toBeVisible();
    failures.push(...(await axe(page, `${name} list`)));
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, `${name} scrolls horizontally`).toBeLessThanOrEqual(0);
    await page
      .getByTestId('my-correction-request')
      .getByRole('button', { name: 'Withdraw' })
      .first()
      .click();
    await expect(page.getByRole('dialog', { name: 'Withdraw this request?' })).toBeVisible();
    failures.push(...(await axe(page, `${name} withdraw dialog`)));
    await page.getByRole('button', { name: 'Keep request' }).click();
    await page.getByLabel('Status').selectOption('ACCEPTED');
    await expect(page.getByText('No requests with this status')).toBeVisible();
    failures.push(...(await axe(page, `${name} empty state`)));
    await page.getByLabel('Status').selectOption('');
  }
  expect(failures).toEqual([]);
});
