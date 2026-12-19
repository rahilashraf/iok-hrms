import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { closeDb, db } from './support/fixtures';
import {
  type ApprovalPerson,
  approvalsFor,
  type ApprovalWorld,
  buildApprovalWorld,
  correctClock,
  drainDerivation,
} from './support/approval-world';
import type { Signed } from './support/scoped-world';
import { settled, useSession } from './support/ui';

/**
 * Phase 4.8 F3: attendance approval screens against the real API, the production web build and
 * a disposable database. Synthetic people and accounts only (approval-world.ts).
 *
 * Covers: navigation by permission; decision and settlement shown separately (an approved day
 * with a pending recalculation is not settled, and nothing is called payroll-ready); batch
 * approval with per-item results; rejection with a required reason; ORGANIZATION reopen; the
 * Person-day page (calculation version, state, links); recalculation pending and a stale hash
 * refused and refreshed, never retried; blocking exceptions (linked for the organization, never
 * revealed to a program approver); separation of duties with the ORGANIZATION override (reason
 * and confirmation) and without it for a program approver; self-approval refused with no
 * override; program scope and age protection; keyboard use; axe (WCAG 2.0–2.2 A/AA) at desktop,
 * tablet, phone and 320 CSS px with no horizontal scrolling.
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

let w: ApprovalWorld;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildApprovalWorld();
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

const days = (page: Page) => page.getByRole('list', { name: 'Attendance days' });
const decisions = (page: Page) => page.getByRole('list', { name: 'Decisions' });
const row = (page: Page, p: ApprovalPerson): Locator =>
  days(page).getByRole('listitem').filter({ hasText: p.name });

/** The queue for one Person (all decisions), as the signed-in reader sees it. */
async function openPersonQueue(page: Page, p: ApprovalPerson, status = '') {
  await page.goto(`/attendance/approvals?personId=${p.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Attendance approvals' })).toBeVisible();
  if (status !== 'PENDING') {
    await page.getByLabel('Decision').selectOption(status);
    await page.getByRole('button', { name: 'Show days' }).click();
  }
}

async function dayPage(page: Page, p: ApprovalPerson) {
  await page.goto(`/attendance/people/${p.id}/approvals?date=${w.yesterday}`);
  await expect(page.getByRole('heading', { level: 1, name: /^Approvals:/ })).toBeVisible();
}

async function approvalRow(p: ApprovalPerson) {
  const r = await db().query<{
    status: string;
    decided_by_id: string | null;
    decision_reason: string | null;
    separation_override_reason: string | null;
  }>(
    `SELECT status::text AS status, decided_by_id, decision_reason, separation_override_reason
     FROM attendance_approvals WHERE person_id = $1 AND local_date = $2::date`,
    [p.id, w.yesterday],
  );
  return r.rows[0] ?? null;
}

test('navigation offers approvals to attendance readers; decisions only to approvers', async ({
  page,
}) => {
  await as(page, w.orgApprover);
  await page.goto('/attendance');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Approvals' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Approvals' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Attendance approvals' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Approvals' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(row(page, w.people.ready1)).toBeVisible();
  await expect(row(page, w.people.ready1).getByRole('button', { name: /^Approve…/ })).toBeVisible();

  // A read-only program reader: the list, without any decision control.
  await as(page, w.programReader);
  await openPersonQueue(page, w.people.ready1, 'PENDING');
  await expect(row(page, w.people.ready1)).toBeVisible();
  await expect(page.getByRole('button', { name: /Approve|Reject|Reopen/ })).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);

  // The employee (SELF only): none of it.
  await as(page, w.employee);
  await page.goto('/attendance/approvals');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

test('an approval with a pending recalculation is shown as approved but not settled', async ({
  page,
}) => {
  await as(page, w.orgApprover);
  await openPersonQueue(page, w.people.settle);
  const r = row(page, w.people.settle);
  await expect(r.getByText('Approved', { exact: true })).toBeVisible();
  await expect(r.getByText('Not settled', { exact: true })).toBeVisible();
  await expect(r.getByText('Recalculating', { exact: true })).toBeVisible();
  await expect(r).toContainText('a recalculation is pending');
  await expect(r.getByText('Settled', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText(/payroll|payable/i);
});

test('batch approval checks each day and reports each result', async ({ page }) => {
  await as(page, w.orgApprover);
  await page.goto('/attendance/approvals');
  await page.getByLabel('Program').selectOption({ label: w.programs.a.name });
  await page.getByRole('button', { name: 'Show days' }).click();
  await row(page, w.people.ready1).getByRole('checkbox').check();
  await row(page, w.people.ready2).getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Approve selected (2)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve 2 days' });
  await expect(dialog).toContainText('Approval alone does not make a day settled.');
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('2 of 2 decided')).toBeVisible();
  // The PENDING list no longer shows them.
  await expect(row(page, w.people.ready1)).toHaveCount(0);
  expect((await approvalRow(w.people.ready1))?.status).toBe('APPROVED');
  expect((await approvalRow(w.people.ready2))?.status).toBe('APPROVED');

  await openPersonQueue(page, w.people.ready1);
  const r = row(page, w.people.ready1);
  await expect(r.getByText('Approved', { exact: true })).toBeVisible();
  await expect(r.getByText('Settled', { exact: true })).toBeVisible();
  await expect(r).toContainText('Approved by you');
});

test('a rejection requires a reason, and the reason is shown', async ({ page }) => {
  await as(page, w.programApprover);
  await openPersonQueue(page, w.people.ready3, 'PENDING');
  await row(page, w.people.ready3)
    .getByRole('button', { name: /^Reject…/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Reject 1 day' });
  await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(dialog.getByText('Give a reason of at least 5 characters.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('Hours do not match the class register');
  await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('1 of 1 decided')).toBeVisible();
  const stored = await approvalRow(w.people.ready3);
  expect(stored?.status).toBe('REJECTED');
  expect(stored?.decision_reason).toBe('Hours do not match the class register');

  // Another reviewer sees the reason, but not who decided.
  await as(page, w.orgApprover);
  await openPersonQueue(page, w.people.ready3);
  const r = row(page, w.people.ready3);
  await expect(r.getByText('Rejected', { exact: true })).toBeVisible();
  await expect(r).toContainText('Rejected by another reviewer');
  await expect(r).toContainText('Hours do not match the class register');
  await expect(r).not.toContainText('Program Approver');
});

test('reopening is organization-only and needs a reason', async ({ page }) => {
  // The program approver is offered no reopen.
  await as(page, w.programApprover);
  await openPersonQueue(page, w.people.ready1);
  await expect(row(page, w.people.ready1).getByText('Approved', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Reopen…/ })).toHaveCount(0);

  await as(page, w.orgApprover);
  await openPersonQueue(page, w.people.ready1);
  await row(page, w.people.ready1)
    .getByRole('button', { name: /^Reopen…/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Reopen this decision' });
  await dialog.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(dialog.getByText('Give a reason of at least 5 characters.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('Supervisor asked for another check');
  await dialog.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Decision reopened.')).toBeVisible();
  const r = row(page, w.people.ready1);
  await expect(r.getByText('Awaiting decision', { exact: true })).toBeVisible();
  await expect(r).toContainText('Reopened');
  expect((await approvalRow(w.people.ready1))?.status).toBe('PENDING');
});

test('the day page shows the calculation, links to evidence and decides one assignment', async ({
  page,
}) => {
  await as(page, w.orgApprover);
  await dayPage(page, w.people.ready2);
  await expect(page.getByText('Calculation version')).toBeVisible();
  await expect(
    page.getByRole('main').getByText('Calculated', { exact: true }).first(),
  ).toBeVisible();
  const related = page.getByRole('navigation', { name: 'Related pages' });
  await expect(related.getByRole('link', { name: 'Day detail' })).toHaveAttribute(
    'href',
    `/attendance/people/${w.people.ready2.id}?date=${w.yesterday}`,
  );
  await expect(
    related.getByRole('link', { name: 'Attendance records and corrections' }),
  ).toBeVisible();
  const item = decisions(page).getByRole('listitem').first();
  await expect(item.getByText('Approved', { exact: true })).toBeVisible();
  await expect(item.getByText('Settled', { exact: true })).toBeVisible();

  // The F1 day view links here.
  await page.goto(`/attendance/people/${w.people.ready2.id}?date=${w.yesterday}`);
  await page
    .getByRole('navigation', { name: 'Related pages' })
    .getByRole('link', { name: 'Approvals' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/attendance/people/${w.people.ready2.id}/approvals`));
});

test('a pending recalculation and a changed calculation are refused, refreshed, never retried', async ({
  page,
}) => {
  const p = w.people.stale;
  await as(page, w.orgApprover);
  await dayPage(page, p);
  const item = () => decisions(page).getByRole('listitem').first();
  await expect(item().getByRole('button', { name: /^Approve…/ })).toBeVisible();

  // 1. A change is recorded after the page loaded, but not yet recalculated.
  await item()
    .getByRole('button', { name: /^Approve…/ })
    .click();
  let dialog = page.getByRole('dialog', { name: 'Approve 1 day' });
  await correctClock(w.owner, p.id, w.yesterday, 'CLOCK_OUT', '11:58');
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(item().locator('[data-outcome="ATTENDANCE_RECOMPUTE_PENDING"]')).toBeVisible();
  await expect(item().getByText('Recalculating', { exact: true })).toBeVisible();
  await expect(item()).toContainText('A recalculation is pending.');
  await expect(item().getByRole('button', { name: /^Approve…/ })).toHaveCount(0);
  await expect(page.getByRole('main')).toContainText('Recalculating');
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');

  // 2. Recalculated: the day can be decided again, against the new figures.
  await drainDerivation();
  await page.getByRole('button', { name: 'Refresh' }).first().click();
  await expect(item().getByRole('button', { name: /^Approve…/ })).toBeVisible();

  // 3. The calculation changes while the dialog is open: refused with the change explained.
  await item()
    .getByRole('button', { name: /^Approve…/ })
    .click();
  dialog = page.getByRole('dialog', { name: 'Approve 1 day' });
  await correctClock(w.owner, p.id, w.yesterday, 'CLOCK_IN', '09:02');
  await drainDerivation();
  let sent = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/attendance/approvals')) sent += 1;
  });
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(item().locator('[data-outcome="ATTENDANCE_CHANGED"]')).toBeVisible();
  await expect(item()).toContainText('changed after you loaded it');
  await page.waitForLoadState('networkidle');
  expect(sent).toBe(1);
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');

  // 4. Decided against the refreshed figures.
  await item()
    .getByRole('button', { name: /^Approve…/ })
    .click();
  dialog = page.getByRole('dialog', { name: 'Approve 1 day' });
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(item().locator('[data-outcome="APPROVED"]')).toBeVisible();
  expect((await approvalRow(p))?.status).toBe('APPROVED');
});

test('blocking exceptions: linked for the organization, never revealed to a program approver', async ({
  page,
}) => {
  const p = w.people.blocked;
  await as(page, w.orgApprover);
  await dayPage(page, p);
  await expect(page.getByRole('list', { name: 'Blocking exceptions' })).toContainText(
    'Time outside scheduled duties',
  );
  const item = decisions(page).getByRole('listitem').first();
  await item.getByRole('button', { name: /^Approve…/ }).click();
  await page
    .getByRole('dialog', { name: 'Approve 1 day' })
    .getByRole('button', { name: 'Approve', exact: true })
    .click();
  const note = item.locator('[data-outcome="BLOCKING_EXCEPTIONS"]');
  await expect(note).toBeVisible();
  await expect(note.getByRole('link', { name: 'Exception 1' })).toHaveAttribute(
    'href',
    /\/attendance\/exceptions\/[0-9a-f-]{36}$/,
  );

  // The program approver: the Person-level exception is hidden, and nothing identifies it.
  await as(page, w.programApprover);
  await dayPage(page, p);
  await expect(page.getByRole('list', { name: 'Blocking exceptions' })).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText('Time outside scheduled duties');
  const scoped = decisions(page).getByRole('listitem').first();
  await scoped.getByRole('button', { name: /^Approve…/ }).click();
  await page
    .getByRole('dialog', { name: 'Approve 1 day' })
    .getByRole('button', { name: 'Approve', exact: true })
    .click();
  const hidden = scoped.locator('[data-outcome="BLOCKING_EXCEPTIONS"]');
  await expect(hidden).toContainText('not visible with your access');
  await expect(hidden.getByRole('link')).toHaveCount(0);
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');
});

test('separation of duties: an organization approver may override with a reason and confirmation', async ({
  page,
}) => {
  const p = w.people.sod;
  await as(page, w.orgApprover);
  await dayPage(page, p);
  const item = decisions(page).getByRole('listitem').first();
  await item.getByRole('button', { name: /^Approve…/ }).click();
  await page
    .getByRole('dialog', { name: 'Approve 1 day' })
    .getByRole('button', { name: 'Approve', exact: true })
    .click();
  await expect(item.locator('[data-outcome="SEPARATION_OF_DUTIES"]')).toBeVisible();
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');

  await item.getByRole('button', { name: 'Approve with a separation override…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve with a separation override' });
  await dialog.getByLabel('Override reason').fill('Only approver on duty this week');
  await dialog.getByRole('button', { name: 'Approve with override' }).click();
  await expect(dialog.getByText('Confirm the override to continue.')).toBeVisible();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Approve with override' }).click();
  await expect(dialog).toBeHidden();
  await expect(item.locator('[data-outcome="APPROVED"]')).toContainText(
    'Separation override recorded',
  );
  const stored = await approvalRow(p);
  expect(stored?.status).toBe('APPROVED');
  expect(stored?.separation_override_reason).toBe('Only approver on duty this week');
  await expect(item).toContainText('with a separation override');
});

test('separation of duties: a program approver is offered no override', async ({ page }) => {
  const p = w.people.sodProg;
  await as(page, w.programApprover);
  await dayPage(page, p);
  const item = decisions(page).getByRole('listitem').first();
  await item.getByRole('button', { name: /^Approve…/ }).click();
  await page
    .getByRole('dialog', { name: 'Approve 1 day' })
    .getByRole('button', { name: 'Approve', exact: true })
    .click();
  await expect(item.locator('[data-outcome="SEPARATION_OF_DUTIES"]')).toBeVisible();
  await expect(item.getByRole('button', { name: /override/i })).toHaveCount(0);
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');
});

test('self-approval is refused, with no override, even for an organization approver', async ({
  page,
}) => {
  const p = w.people.selfie;
  await as(page, w.orgApprover);
  await dayPage(page, p);
  const item = decisions(page).getByRole('listitem').first();
  await item.getByRole('button', { name: /^Approve…/ }).click();
  await page
    .getByRole('dialog', { name: 'Approve 1 day' })
    .getByRole('button', { name: 'Approve', exact: true })
    .click();
  await expect(item.locator('[data-outcome="SELF_APPROVAL"]')).toContainText(
    'You cannot decide your own attendance',
  );
  await expect(item.getByRole('button', { name: /override/i })).toHaveCount(0);
  expect((await approvalRow(p))?.status ?? 'PENDING').toBe('PENDING');
  const listed = await approvalsFor(w.owner, p.id, w.yesterday);
  expect(listed.items[0]?.approvalStatus).toBe('PENDING');
});

test('program scope and age protection: hidden days are never listed or named', async ({
  page,
}) => {
  await as(page, w.programApprover);
  await page.goto('/attendance/approvals');
  await page.getByLabel('Decision').selectOption('');
  await page.getByRole('button', { name: 'Show days' }).click();
  await expect(row(page, w.people.ready2)).toBeVisible();
  await expect(days(page)).not.toContainText(w.people.prot.name);
  await expect(days(page)).not.toContainText(w.people.progB.name);

  // A hidden Person: an empty list and a "not available" day page, the same as a missing one.
  await openPersonQueue(page, w.people.progB);
  await expect(page.getByText('No days match these filters.')).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText(w.people.progB.name);
  await openPersonQueue(page, w.people.prot);
  await expect(page.getByText('No days match these filters.')).toBeVisible();
  await page.goto(`/attendance/people/${w.people.prot.id}/approvals?date=${w.yesterday}`);
  await expect(page.getByText('This attendance is not available')).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText(w.people.prot.name);

  // The organization approver sees Program B, but not the protected Person (no read_minors).
  await as(page, w.orgApprover);
  await openPersonQueue(page, w.people.progB);
  await expect(row(page, w.people.progB)).toBeVisible();
  await openPersonQueue(page, w.people.prot);
  await expect(page.getByText('No days match these filters.')).toBeVisible();
});

test('keyboard: select a day and open and dismiss a decision dialog without a pointer', async ({
  page,
}) => {
  await as(page, w.orgApprover);
  await openPersonQueue(page, w.people.ready1, 'PENDING');
  const box = row(page, w.people.ready1).getByRole('checkbox');
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  const approve = page.getByRole('button', { name: 'Approve selected (1)' });
  for (let i = 0; i < 40; i += 1) {
    if (await approve.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Shift+Tab');
  }
  await expect(approve).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Approve 1 day' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(approve).toBeFocused();
  expect((await approvalRow(w.people.ready1))?.status).toBe('PENDING');
});

test('approval screens pass axe and do not scroll horizontally at every width', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await as(page, w.orgApprover);
  const pages = [
    ['queue', `/attendance/approvals`],
    ['person-queue', `/attendance/approvals?personId=${w.people.ready1.id}`],
    ['day', `/attendance/people/${w.people.blocked.id}/approvals?date=${w.yesterday}`],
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
    // A result with blocking exceptions, then a reject dialog with a validation error.
    await page.goto(pages[2][1]);
    const item = decisions(page).getByRole('listitem').first();
    await item.getByRole('button', { name: /^Approve…/ }).click();
    await page
      .getByRole('dialog', { name: 'Approve 1 day' })
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect(item.locator('[data-outcome="BLOCKING_EXCEPTIONS"]')).toBeVisible();
    violations.push(...(await axe(page, `day-result@${name}`)));
    await noHorizontalScroll(page, `day-result@${name}`);
    await item.getByRole('button', { name: /^Reject…/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Reject 1 day' });
    await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(dialog.getByText('Give a reason of at least 5 characters.')).toBeVisible();
    violations.push(...(await axe(page, `reject-dialog@${name}`)));
    await noHorizontalScroll(page, `reject-dialog@${name}`);
  }
  expect(violations).toEqual([]);
});
