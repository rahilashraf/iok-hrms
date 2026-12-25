import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  loginViaApi,
  signedInAccount,
  nextEmployeeId,
} from './support/fixtures';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-2/batch-2.6: the workforce pages, from the
 * running app and API on a fresh disposable database. Every person, program, contact and
 * date of birth is fabricated (synthetic "Example" names, example.test emails, 555 numbers);
 * no password, token, code or real person appears.
 *
 * Run alone on a fresh database (CI=1 recreates it).
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-2/batch-2.6',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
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
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

type Signed = Awaited<ReturnType<typeof signedInAccount>>;
let owner: Signed;

async function pageFor(browser: Browser, viewport: ViewportName, cookie = owner.cookieValue) {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport] });
  const page = await context.newPage();
  await useSession(page, cookie);
  return { context, page };
}

async function call<T = { id: string; version: number }>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await apiAs(owner.session, method, path, body);
  expect([200, 201], `${method} ${path}`).toContain(res.status);
  return (await res.json()) as T;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

test('workforce pages and dialogs', async ({ browser }) => {
  owner = await signedInAccount(['OWNER'], { displayName: 'Samira Example' });
  // Owners hold read_protected and read_minors; no extra role is needed.

  const school = await call('POST', '/organization/programs', { name: 'Synthetic Weekday School' });
  const weekend = await call('POST', '/organization/programs', {
    name: 'Synthetic Weekend Program',
  });
  const teacher = await call('POST', '/organization/positions', { title: 'Teacher' });
  const assistant = await call('POST', '/organization/positions', { title: 'Classroom Assistant' });
  const site = await call('POST', '/organization/work-locations', {
    name: 'Synthville Main Campus',
  });

  const people: Record<string, { id: string }> = {};
  for (const [key, given, family, email] of [
    ['amina', 'Amina', 'Example', 'amina.example@example.test'],
    ['bilal', 'Bilal', 'Sample', 'bilal.sample@example.test'],
    ['yusuf', 'Yusuf', 'Placeholder', 'yusuf.placeholder@example.test'],
    ['hana', 'Hana', 'Fictional', 'hana.fictional@example.test'],
    ['omar', 'Omar', 'Synthetic', 'omar.synthetic@example.test'],
  ] as const) {
    const created = await call<{ id: string }>('POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
      workEmail: email,
    });
    people[key] = created;
  }
  const past = addDays(today, -120);
  const amina = people.amina!.id;
  const employment = await call('POST', `/people/${amina}/engagements`, {
    kind: 'EMPLOYMENT',
    employmentCategory: 'PART_TIME',
    startDate: past,
  });
  await call('POST', `/engagements/${employment.id}/assignments`, {
    positionId: teacher.id,
    programId: school.id,
    workLocationId: site.id,
    startDate: past,
  });
  await call('POST', `/engagements/${employment.id}/assignments`, {
    positionId: assistant.id,
    programId: weekend.id,
    startDate: addDays(today, 14),
  });
  const volunteer = await call('POST', `/people/${amina}/engagements`, {
    kind: 'VOLUNTEER',
    startDate: past,
  });
  await call('POST', `/engagements/${volunteer.id}/assignments`, {
    positionId: assistant.id,
    programId: weekend.id,
    kind: 'SUPPLY_POOL',
    startDate: past,
  });
  await call('POST', `/people/${amina}/emergency-contacts`, {
    name: 'Mariam Example',
    relationship: 'Sibling',
    phone: '+16135550101',
  });
  await call('PUT', `/people/${amina}/protected-details`, {
    version: 1,
    dateOfBirth: '1990-04-12',
    reason: 'Synthetic example',
  });
  for (const key of ['bilal', 'yusuf', 'hana'] as const) {
    const e = await call('POST', `/people/${people[key]!.id}/engagements`, {
      kind: 'EMPLOYMENT',
      startDate: past,
    });
    await call('POST', `/engagements/${e.id}/assignments`, {
      positionId: key === 'hana' ? assistant.id : teacher.id,
      programId: key === 'yusuf' ? weekend.id : school.id,
      startDate: past,
    });
  }
  // Omar: an unlinked account with the same work email, for the suggestion screens.
  await createAccount(['EMPLOYEE'], {
    displayName: 'Omar Synthetic',
    email: 'omar.synthetic@example.test',
  });

  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport);
    await page.goto('/workforce');
    await expect(page.getByRole('link', { name: 'Amina Example' }).first()).toBeVisible();
    await shot(page, '01-directory', viewport);
    await page.goto('/workforce/new');
    await expect(page.getByRole('heading', { level: 1, name: 'Add person' })).toBeVisible();
    await shot(page, '04-add-person', viewport);
    await page.goto(`/workforce/people/${amina}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Amina Example' })).toBeVisible();
    await shot(page, '06-person-profile', viewport);
    await context.close();
  }

  const { context, page } = await pageFor(browser, 'desktop');
  await page.goto(`/workforce?programId=${weekend.id}`);
  await expect(page.getByRole('link', { name: 'Yusuf Placeholder' })).toBeVisible();
  await shot(page, '03-directory-filtered-by-program', 'desktop');

  // Duplicate confirmation (the existing Amina Example matches by legal name).
  await page.goto('/workforce/new');
  await page.getByLabel('Legal given name(s) (required)').fill('Amina');
  await page.getByLabel('Legal family name (optional)').fill('Example');
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByText('This may be someone who is already recorded')).toBeVisible();
  await shot(page, '05-duplicate-confirmation', 'desktop');

  await page.goto(`/workforce/people/${amina}`);
  await page.getByRole('region', { name: 'Relationships' }).scrollIntoViewIfNeeded();
  await page
    .getByRole('region', { name: 'Relationships' })
    .screenshot({ path: join(OUT, '07-person-engagements-desktop.png') });
  await page
    .getByRole('region', { name: 'Program assignments' })
    .screenshot({ path: join(OUT, '08-person-assignments-desktop.png') });
  const protectedRegion = page.getByRole('region', { name: 'Protected personal details' });
  await protectedRegion.screenshot({ path: join(OUT, '09-protected-collapsed-desktop.png') });
  await protectedRegion.getByRole('button', { name: 'Show protected details' }).click();
  await expect(protectedRegion.getByText('Mariam Example')).toBeVisible();
  await protectedRegion.screenshot({
    path: join(OUT, '10-protected-revealed-fabricated-desktop.png'),
  });
  await protectedRegion.getByRole('button', { name: 'Hide protected details' }).click();

  await page.getByRole('button', { name: 'Add engagement' }).click();
  await page
    .getByRole('dialog', { name: 'Add engagement' })
    .getByLabel('Kind (required)')
    .selectOption('TEMPORARY_PAID');
  await shot(page, '11-add-engagement', 'desktop', false);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Add assignment to Employment engagement' }).click();
  await expect(page.getByRole('dialog', { name: 'Add assignment' })).toBeVisible();
  await shot(page, '12-add-assignment', 'desktop', false);
  await page.keyboard.press('Escape');

  await page.goto('/workforce/assignments');
  await expect(page.getByRole('link', { name: 'Bilal Sample' })).toBeVisible();
  await shot(page, '13-engagements-and-assignments', 'desktop');

  // Account-link suggestions and confirmation (Omar's work email matches an account).
  await page.goto(`/workforce/people/${people.omar!.id}`);
  await page.getByRole('button', { name: 'Link account' }).click();
  const link = page.getByRole('dialog', { name: /Link an account/ });
  await expect(link.getByText('Work email matches')).toBeVisible();
  await shot(page, '14-account-link-suggestions', 'desktop', false);
  await link.getByRole('radio', { name: /Omar Synthetic/ }).check();
  await link
    .getByLabel('Reason (required)')
    .fill('Identity confirmed in person (synthetic example)');
  await shot(page, '15-account-link-confirmation', 'desktop', false);
  await link.getByRole('button', { name: 'Link account' }).click();
  await expect(page.getByText('Omar Synthetic is now linked to this person.')).toBeVisible();
  await context.close();

  // My Record for a linked Employee (desktop and mobile), and for an unlinked one.
  const hanaAccount = await createAccount(['EMPLOYEE'], {
    displayName: 'Hana Fictional',
    email: 'hana.self@example.test',
  });
  const hanaUser = await call<{ version: number }>('GET', `/users/${hanaAccount.id}`);
  const hanaPerson = await call<{ version: number }>('GET', `/people/${people.hana!.id}`);
  await call('POST', `/people/${people.hana!.id}/account-link`, {
    userId: hanaAccount.id,
    personVersion: hanaPerson.version,
    userVersion: hanaUser.version,
    reason: 'Synthetic example link',
  });
  const employeeSession = await loginViaApi(hanaAccount);
  for (const viewport of ['desktop', 'mobile'] as const) {
    const ctx = await pageFor(
      browser,
      viewport,
      employeeSession.cookie.replace(/^iok_session=/, ''),
    );
    await ctx.page.goto('/my-record');
    await expect(ctx.page.getByRole('heading', { level: 1, name: 'My record' })).toBeVisible();
    await expect(
      ctx.page.getByRole('region', { name: 'Identity' }).getByText('Hana Fictional'),
    ).toBeVisible();
    await shot(ctx.page, '16-my-record', viewport);
    await ctx.context.close();
  }
  const unlinked = await createAccount(['EMPLOYEE'], { displayName: 'Unlinked Example' });
  const unlinkedSession = await loginViaApi(unlinked);
  const ctx = await pageFor(
    browser,
    'desktop',
    unlinkedSession.cookie.replace(/^iok_session=/, ''),
  );
  await ctx.page.goto('/my-record');
  await expect(
    ctx.page.getByText('No personnel record is currently linked to your account.'),
  ).toBeVisible();
  await shot(ctx.page, '18-my-record-unlinked', 'desktop');
  await ctx.context.close();
});
