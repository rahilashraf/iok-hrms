import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { closeDb, createAccount, tag } from './support/fixtures';
import {
  buildScopedWorld,
  call,
  customRole,
  link,
  type ScopedWorld,
  today,
} from './support/scoped-world';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-2/batch-2.9: supervision, program oversight,
 * scoped grants, the role editor and My Team, from the running app and API on a disposable
 * database. Every person and program is synthetic; no password, token or code appears.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-2/batch-2.9',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

let w: ScopedWorld;

async function pageFor(browser: Browser, viewport: ViewportName, cookie: string) {
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewport],
    deviceScaleFactor: 2,
  });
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

test('capture Batch 2.9 screens', async ({ browser }) => {
  w = await buildScopedWorld();
  // Oversight: a coordinator without access, and a program supervisor.
  await call(
    w.admin,
    'POST',
    `/organization/programs/${w.programs.school.id}/oversight`,
    { personId: w.people.S.id, role: 'COORDINATOR', startDate: today, reason: 'Synthetic' },
    { key: true },
  );
  await call(
    w.admin,
    'POST',
    `/organization/programs/${w.programs.school.id}/oversight`,
    { personId: w.people.Q.id, role: 'SUPERVISOR', startDate: today, reason: 'Synthetic' },
    { key: true },
  );

  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.schoolManager.cookieValue);
    await page.goto('/team');
    await expect(page.getByRole('link', { name: w.people.T.name })).toBeVisible();
    await shot(page, '01-my-team-program-manager', viewport);
    await page.goto(`/workforce/people/${w.people.T.id}`);
    await expect(page.getByRole('heading', { name: 'Supervisors', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: w.people.S.name })).toBeVisible();
    await shot(page, '02-profile-program-manager', viewport);
    await page.getByRole('button', { name: 'Add assignment supervisor' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an assignment supervisor' });
    await dialog.getByLabel('Supervisor (required)').fill(w.people.Q.name.split(' ')[1] ?? '');
    await expect(dialog.getByRole('button', { name: new RegExp(w.people.Q.name) })).toBeVisible();
    await shot(page, '03-add-assignment-supervisor', viewport, false);
    await context.close();
  }

  {
    const { context, page } = await pageFor(browser, 'desktop', w.supervisor.cookieValue);
    await page.goto('/team');
    await expect(page.getByRole('link', { name: w.people.G.name })).toBeVisible();
    await shot(page, '04-my-team-supervisor', 'desktop');
    await context.close();
  }

  {
    const { context, page } = await pageFor(browser, 'desktop', w.admin.cookieValue);
    await page.goto(`/workforce/people/${w.people.T.id}`);
    await expect(page.getByRole('link', { name: w.people.W.name })).toBeVisible();
    await shot(page, '05-profile-administrator', 'desktop');
    await page.getByRole('button', { name: 'Add general supervisor' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a general supervisor' });
    await dialog.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(dialog.getByText('Choose the supervisor.')).toBeVisible();
    await shot(page, '06-add-general-supervisor-validation', 'desktop', false);
    await page.keyboard.press('Escape');

    await page.goto(`/organization/programs/${w.programs.school.id}`);
    await expect(page.getByRole('heading', { name: 'Program oversight' })).toBeVisible();
    await page.getByRole('heading', { name: 'Program oversight' }).scrollIntoViewIfNeeded();
    await shot(page, '07-program-oversight', 'desktop');

    const linked = await createAccount(['EMPLOYEE'], { displayName: `Grant Example ${tag()}` });
    await link(linked.id, w.people.C.id);
    await page.goto(`/users/${linked.id}`);
    await page.getByRole('button', { name: 'Assign role' }).first().click();
    const grant = page.getByRole('dialog', { name: 'Assign a role' });
    const value = await grant
      .getByLabel('Role')
      .locator('option')
      .filter({ hasText: /^Program manager/ })
      .first()
      .getAttribute('value');
    await grant.getByLabel('Role').selectOption(value ?? '');
    await grant.getByLabel(/A program/).check();
    await grant
      .getByLabel('Program', { exact: true })
      .selectOption({ label: w.programs.school.name });
    await shot(page, '08-grant-program-scope', 'desktop', false);
    await grant.getByRole('button', { name: 'Review' }).click();
    await expect(grant.getByText('Check before assigning')).toBeVisible();
    await shot(page, '09-grant-review', 'desktop', false);
    await context.close();
  }

  {
    const roleId = await customRole(
      'Program lead',
      ['workforce.read', 'assignments.manage'],
      ['PROGRAM', 'ASSIGNED_PEOPLE'],
    );
    const { context, page } = await pageFor(browser, 'desktop', w.owner.cookieValue);
    await page.goto(`/roles/${roleId}`);
    await page.getByRole('button', { name: 'Edit role' }).click();
    await expect(page.getByRole('checkbox', { name: /People they supervise/ })).toBeChecked();
    await shot(page, '10-role-editor-scopes', 'desktop', false);
    await page.locator('[id="perm-workforce.read_minors"]').check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('dialog', { name: /Change access for/ })).toBeVisible();
    await shot(page, '11-role-change-confirmation', 'desktop', false);
    await context.close();
  }

  {
    const { context, page } = await pageFor(browser, 'mobile', w.employee.cookieValue);
    await page.goto('/my-record');
    await expect(page.getByText(/Supervised by/).first()).toBeVisible();
    await shot(page, '12-my-record-supervisors', 'mobile');
    await context.close();
  }
});
