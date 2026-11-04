import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { apiAs, closeDb, db, signedInAccount } from './support/fixtures';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-2/batch-2.2: the organization and program
 * pages, from the running app and API on a fresh disposable database, with synthetic records
 * only. No password, token, code or real person appears.
 *
 * Run alone on a fresh database (CI=1 recreates it): the empty program list comes first.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-2/batch-2.2',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

async function shot(page: Page, name: string, viewport: ViewportName, full = true) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  if (full) await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    animations: 'disabled',
    caret: 'hide',
    fullPage: full,
  });
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);
test.afterAll(async () => {
  await closeDb();
});

type Signed = Awaited<ReturnType<typeof signedInAccount>>;
let owner: Signed;
let programId = '';

async function pageFor(browser: Browser, viewport: ViewportName) {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport] });
  const page = await context.newPage();
  await useSession(page, owner.cookieValue);
  return { context, page };
}

async function post(path: string, body: Record<string, unknown>) {
  const res = await apiAs(owner.session, 'POST', path, body);
  expect(res.status, path).toBe(201);
  return (await res.json()) as { id: string; version: number };
}

test('empty program list', async ({ browser }) => {
  owner = await signedInAccount(['OWNER'], { displayName: 'Samira Example' });
  const programs = await db().query<{ n: string }>('SELECT count(*) AS n FROM programs');
  expect(Number(programs.rows[0]?.n)).toBe(0);
  for (const viewport of Object.keys(VIEWPORTS) as ViewportName[]) {
    const { context, page } = await pageFor(browser, viewport);
    await page.goto('/organization/programs');
    await expect(page.getByText('No programs yet')).toBeVisible();
    await shot(page, 'programs-empty', viewport);
    await context.close();
  }
});

test('populated pages and dialogs', async ({ browser }) => {
  // Synthetic structure.
  const sites = [
    {
      name: 'Synthville Main Campus',
      addressLine1: '100 Example Avenue',
      city: 'Synthville',
      province: 'ON',
    },
    {
      name: 'Northfield Annex',
      addressLine1: '25 Sample Road',
      city: 'Northfield',
      province: 'ON',
    },
    { name: 'Lakeside Hall', city: 'Lakeside', province: 'ON' },
  ];
  const siteIds: string[] = [];
  for (const site of sites) siteIds.push((await post('/organization/work-locations', site)).id);
  const programs = [
    {
      name: 'Example Academy',
      code: 'EXA',
      description: 'Full-time school (synthetic).',
      operationalStartDate: '2015-09-01',
    },
    {
      name: 'Weekend Learning Program',
      code: 'WLP',
      operationalStartDate: '2019-09-07',
      operationalEndDate: '2027-06-26',
    },
    { name: 'Community Masjid Services', code: 'CMS' },
    {
      name: 'Summer Day Camp',
      code: 'CAMP',
      operationalStartDate: '2026-07-06',
      operationalEndDate: '2026-08-21',
    },
  ];
  const ids: string[] = [];
  for (const p of programs) ids.push((await post('/organization/programs', p)).id);
  programId = ids[0]!;
  const camp = await apiAs(owner.session, 'GET', `/organization/programs/${ids[3]}`);
  const campVersion = ((await camp.json()) as { version: number }).version;
  await apiAs(owner.session, 'POST', `/organization/programs/${ids[3]}/deactivate`, {
    version: campVersion,
    reason: 'Season finished',
  });
  await post(`/organization/programs/${programId}/work-locations`, {
    workLocationId: siteIds[0],
    startDate: '2015-09-01',
  });
  await post(`/organization/programs/${programId}/work-locations`, {
    workLocationId: siteIds[1],
    startDate: '2027-01-04',
  });
  const old = await post(`/organization/programs/${programId}/work-locations`, {
    workLocationId: siteIds[2],
    startDate: '2018-09-04',
  });
  await apiAs(owner.session, 'POST', `/organization/program-work-locations/${old.id}/end`, {
    version: old.version,
    endDate: '2023-06-30',
    reason: 'Moved to the main campus',
  });
  for (const position of [
    { title: 'Teacher', code: 'TCH', category: 'Education' },
    { title: 'Imam', code: 'IMM', category: 'Religious services' },
    { title: 'Office Administrator', category: 'Administration' },
    { title: 'Youth Coordinator', category: 'Community' },
  ]) {
    await post('/organization/positions', position);
  }

  for (const viewport of Object.keys(VIEWPORTS) as ViewportName[]) {
    const { context, page } = await pageFor(browser, viewport);

    await page.goto('/organization');
    await expect(page.getByRole('heading', { name: 'Legal identity' })).toBeVisible();
    await shot(page, 'organization-overview', viewport);
    await page.getByRole('button', { name: 'Edit details' }).click();
    await shot(page, 'organization-edit', viewport, false);
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Change legal name' }).click();
    const identity = page.getByRole('dialog', { name: "Change the organization's legal name" });
    await identity
      .getByLabel('New legal name', { exact: true })
      .fill('Example Learning Foundation');
    await identity.getByLabel('Type the new legal name again').fill('Example Learning Foundation');
    await identity.getByLabel('Reason').fill('Registered name amended by the board (synthetic)');
    await shot(page, 'identity-change', viewport, false);
    await identity.getByRole('button', { name: 'Review change' }).click();
    await shot(page, 'identity-confirmation', viewport, false);
    await page.keyboard.press('Escape');

    await page.goto('/organization/programs');
    await expect(page.getByText('Example Academy').filter({ visible: true }).first()).toBeVisible();
    await shot(page, 'programs', viewport);
    await page.getByRole('button', { name: 'New program' }).first().click();
    const create = page.getByRole('dialog', { name: 'New program' });
    await create.getByLabel('Name', { exact: true }).fill('Evening Classes');
    await create.getByLabel('Operating since (optional)').fill('2026-09-01');
    await create.getByLabel('Operating until (optional)').fill('2026-06-30');
    await create.getByRole('button', { name: 'Create program' }).click();
    await expect(create.getByText('Must not be before the operating-since date.')).toBeVisible();
    await shot(page, 'program-create', viewport, false);
    await page.keyboard.press('Escape');

    await page.goto(`/organization/programs/${programId}`);
    await expect(page.getByRole('region', { name: 'History' })).toBeVisible();
    await shot(page, 'program-detail', viewport);
    await page.getByRole('region', { name: 'Current and upcoming' }).scrollIntoViewIfNeeded();
    await shot(page, 'program-associations', viewport, false);
    await page.getByRole('button', { name: 'Add location' }).first().click();
    await expect(
      page.getByRole('dialog', { name: 'Add a work location' }).getByLabel('Work location'),
    ).toBeVisible();
    await shot(page, 'association-add', viewport, false);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'End Synthville Main Campus' }).click();
    await page.getByLabel('Reason').fill('Program relocating (synthetic)');
    await shot(page, 'association-end', viewport, false);
    await page.keyboard.press('Escape');

    await page.goto('/organization/positions');
    await expect(
      page.getByText('Office Administrator').filter({ visible: true }).first(),
    ).toBeVisible();
    await shot(page, 'positions', viewport);

    await page.goto('/organization/work-locations');
    await expect(page.getByText('Lakeside Hall').filter({ visible: true }).first()).toBeVisible();
    await shot(page, 'work-locations', viewport);

    await page.goto('/organization/legal-employer');
    await expect(page.getByRole('heading', { level: 1, name: 'Legal employer' })).toBeVisible();
    await shot(page, 'legal-employer', viewport);

    if (viewport === 'mobile') {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
      await shot(page, 'navigation', viewport, false);
      await page.keyboard.press('Escape');
      await page.goto('/organization/positions');
      await page.getByRole('button', { name: 'New position' }).first().click();
      await shot(page, 'position-form', viewport, false);
    }
    await context.close();
  }
});
