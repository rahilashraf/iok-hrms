import AxeBuilder from '@axe-core/playwright';
import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  db,
  enrollViaApi,
  loginViaApi,
  signedInAccount,
  tag,
} from './support/fixtures';
import { appAlert, useSession, settled } from './support/ui';

/**
 * Phase 2, Batch 2.2: the organization and program frontend against the real API and a
 * disposable database. Every refusal comes from the API's own authorisation and validation;
 * nothing is mocked except where a test injects a network or server failure on purpose, and
 * the programs empty-state test (below).
 *
 * Tests do not depend on file order: each creates its own uniquely named data. The programs
 * empty state is a rendering test: it empties the API's real list in transit rather than relying
 * on an empty table. That nothing is seeded is proven by the migration tests
 * (organization-migration.int-spec), not here.
 */
test.afterAll(async () => {
  await closeDb();
});

type Signed = Awaited<ReturnType<typeof signedInAccount>>;
let owner: Signed;
let admin: Signed;

test.beforeAll(async () => {
  owner = await signedInAccount(['OWNER'], { displayName: `Org Owner ${tag()}` });
  admin = await signedInAccount(['ADMIN'], { displayName: `Org Admin ${tag()}` });
});

async function open(page: Page, who: { cookieValue: string }, path: string) {
  await useSession(page, who.cookieValue);
  await page.goto(path);
}

function dialog(page: Page, name: string | RegExp) {
  return page.getByRole('dialog', { name });
}

async function create(session: Signed['session'], path: string, body: Record<string, unknown>) {
  const res = await apiAs(session, 'POST', path, body);
  expect(res.status, `${path} create`).toBe(201);
  return (await res.json()) as { id: string; version: number; name?: string; title?: string };
}

/** An Employee (no MFA requirement) signed in with a password through the real API. */
async function passwordSession(displayName: string) {
  const account = await createAccount(['EMPLOYEE'], { displayName });
  const session = await loginViaApi(account);
  return { account, session, cookieValue: session.cookie.replace(/^iok_session=/, '') };
}

async function count(sql: string, params: unknown[]): Promise<number> {
  const rows = await db().query<{ n: string }>(sql, params);
  return Number(rows.rows[0]?.n ?? 0);
}

// 16 -------------------------------------------------------------------------------
test('empty state is shown when no programs exist', async ({ page }) => {
  // Programs cannot be deleted and the suite shares one database, so the "no programs" state
  // cannot be guaranteed by ordering. The real API answers; only its list is emptied in transit
  // (the shape and every other field are the API's own), so this test passes in any order,
  // after reruns and after a worker restart.
  await page.route(
    (url) => url.pathname === '/api/v1/organization/programs',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, items: [], total: 0 } });
    },
  );
  await open(page, owner, '/organization/programs');
  await expect(page.getByRole('heading', { level: 1, name: 'Programs' })).toBeVisible();
  await expect(page.getByText('No programs yet')).toBeVisible();
  await expect(page.getByText('Nothing is added automatically.')).toBeVisible();
  // The empty state offers the create action too.
  await expect(page.getByRole('button', { name: 'New program' })).toHaveCount(2);
});

// 1 --------------------------------------------------------------------------------
test('Owner views and edits ordinary organization information', async ({ page }) => {
  await open(page, owner, '/organization');
  await expect(page.getByRole('heading', { level: 1, name: 'Organization' })).toBeVisible();
  await expect(page.getByText('America/Toronto')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Legal identity' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Programs/ }).last()).toBeVisible();

  const name = `Synthetic Display ${tag()}`;
  await page.getByRole('button', { name: 'Edit details' }).click();
  const d = dialog(page, 'Edit organization details');
  // The protected fields are not in the ordinary form.
  await expect(d.getByLabel(/legal name/i)).toHaveCount(0);
  await expect(d.getByLabel(/time zone/i)).toHaveCount(0);
  await d.getByLabel('Display name').fill('X');
  await d.getByRole('button', { name: 'Save changes' }).click();
  await expect(d.getByText('Use at least 2 characters.')).toBeVisible();
  await d.getByLabel('Display name').fill(name);
  await d.getByLabel('Short name (optional)').fill('SYN');
  await d.getByRole('button', { name: 'Save changes' }).click();
  await expect(d).toBeHidden();
  await expect(page.getByText('Organization details saved.')).toBeVisible();
  await expect(page.getByText(name)).toBeVisible();
  const row = await db().query<{ display_name: string }>('SELECT display_name FROM organizations');
  expect(row.rows[0]?.display_name).toBe(name);
});

// 2, 3 -----------------------------------------------------------------------------
test('Admin manages ordinary organization information but not the protected legal name', async ({
  page,
}) => {
  await open(page, admin, '/organization');
  await expect(page.getByRole('button', { name: 'Edit details' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change legal name' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Edit details' }).click();
  const d = dialog(page, 'Edit organization details');
  const short = `A${tag()}`;
  await d.getByLabel('Short name (optional)').fill(short);
  await d.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Organization details saved.')).toBeVisible();
  await expect(page.getByText(short, { exact: true })).toBeVisible();

  // Legal employer page: operating name only.
  await page.goto('/organization/legal-employer');
  await expect(page.getByRole('heading', { level: 1, name: 'Legal employer' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit operating name' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change legal name' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /add|delete|deactivate/i })).toHaveCount(0);

  // The API refuses the identity route for an Admin even if the UI were bypassed.
  const org = (await (await apiAs(admin.session, 'GET', '/organization')).json()) as {
    version: number;
  };
  const res = await apiAs(admin.session, 'PUT', '/organization/identity', {
    version: org.version,
    legalName: 'Not Allowed Foundation',
    confirmLegalName: 'Not Allowed Foundation',
    reason: 'Admin attempting a protected change',
  });
  expect(res.status).toBe(403);
});

// 4, 5 -----------------------------------------------------------------------------
test('Owner completes a protected identity change; a mismatched confirmation is rejected', async ({
  page,
}) => {
  await open(page, owner, '/organization');
  const before = (await db().query<{ legal_name: string }>('SELECT legal_name FROM organizations'))
    .rows[0]?.legal_name;
  await page.getByRole('button', { name: 'Change legal name' }).click();
  const d = dialog(page, "Change the organization's legal name");
  await expect(d.getByText('Protected legal identity')).toBeVisible();

  const newName = `Synthetic Learning Foundation ${tag()}`;
  await d.getByLabel('New legal name', { exact: true }).fill(newName);
  await d.getByLabel('Type the new legal name again').fill(`${newName}x`);
  await d.getByLabel('Reason').fill('Registered name amended (synthetic test)');
  await d.getByRole('button', { name: 'Review change' }).click();
  await expect(d.getByText('Type the new legal name exactly as above.')).toBeVisible();
  // Nothing was sent: the legal name is unchanged.
  const unchanged = await db().query<{ legal_name: string }>(
    'SELECT legal_name FROM organizations',
  );
  expect(unchanged.rows[0]?.legal_name).not.toBe(newName);

  // The API applies the same rule if the UI is bypassed.
  const org = (await (await apiAs(owner.session, 'GET', '/organization')).json()) as {
    version: number;
  };
  const bypass = await apiAs(owner.session, 'PUT', '/organization/identity', {
    version: org.version,
    legalName: newName,
    confirmLegalName: `${newName}x`,
    reason: 'Registered name amended (synthetic test)',
  });
  expect(bypass.status).toBe(400);

  await d.getByLabel('Type the new legal name again').fill(newName);
  await d.getByRole('button', { name: 'Review change' }).click();
  const review = d.getByRole('group', { name: 'Review the change' });
  await expect(review.getByText(newName)).toBeVisible();
  if (before) await expect(review.getByText(before, { exact: true })).toBeVisible();
  await d.getByRole('button', { name: 'Change legal name' }).click();
  await expect(d).toBeHidden();
  await expect(page.getByText('Legal name changed.')).toBeVisible();
  await expect(page.getByText(newName)).toBeVisible();
  const after = await db().query<{ legal_name: string }>('SELECT legal_name FROM organizations');
  expect(after.rows[0]?.legal_name).toBe(newName);
  // Nothing protected is left in the URL or browser storage.
  expect(page.url()).not.toContain('Synthetic');
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(stored).not.toContain(newName);
});

// 6 --------------------------------------------------------------------------------
test('programs are created, searched, edited, deactivated and reactivated', async ({ page }) => {
  const t = tag();
  const name = `Weekend School ${t}`;
  await open(page, admin, '/organization/programs');
  await page.getByRole('button', { name: 'New program' }).first().click();
  const d = dialog(page, 'New program');

  // Client validation: required name, code format and date order.
  await d.getByRole('button', { name: 'Create program' }).click();
  await expect(d.getByText('Enter name.')).toBeVisible();
  await d.getByLabel('Name', { exact: true }).fill(name);
  await d.getByLabel('Code (optional)').fill('bad code!');
  await d.getByLabel('Operating since (optional)').fill('2026-09-01');
  await d.getByLabel('Operating until (optional)').fill('2026-08-01');
  await d.getByRole('button', { name: 'Create program' }).click();
  await expect(d.getByText('Use up to 20 letters, digits or hyphens.')).toBeVisible();
  await expect(d.getByText('Must not be before the operating-since date.')).toBeVisible();
  await d.getByLabel('Code (optional)').fill(`WS-${t}`);
  await d.getByLabel('Operating until (optional)').fill('2027-06-30');
  await d.getByLabel('Description (optional)').fill('Saturday classes (synthetic).');
  await d.getByRole('button', { name: 'Create program' }).click();
  await expect(d).toBeHidden();
  await expect(page.getByText('Program created')).toBeVisible();

  // Search (the URL holds the filter).
  await page.getByLabel('Search').fill(t);
  await expect(page).toHaveURL(new RegExp(`q=${t}`));
  const table = page.locator('table');
  await expect(table.getByRole('link', { name })).toBeVisible();
  await expect(table.getByText(`WS-${t}`)).toBeVisible();
  await expect(table.getByText('Sep 1, 2026 – Jun 30, 2027')).toBeVisible();

  // Detail, edit.
  await table.getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(name) })).toBeVisible();
  await expect(page.getByText('Saturday classes (synthetic).')).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = dialog(page, 'Edit program');
  await edit.getByLabel('Name', { exact: true }).fill(`${name} Renamed`);
  await edit.getByLabel('Description (optional)').fill('');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Program saved.')).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 1, name: new RegExp(`${name} Renamed`) }),
  ).toBeVisible();
  await expect(page.getByText('Saturday classes (synthetic).')).toHaveCount(0);

  // Deactivate and reactivate with a reason.
  await page.getByRole('button', { name: 'Deactivate' }).click();
  const off = dialog(page, /^Deactivate/);
  await off.getByRole('button', { name: 'Deactivate' }).click();
  await expect(off.getByText('Enter a reason.')).toBeVisible();
  await off.getByLabel('Reason').fill('Program paused for the summer');
  await off.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByText('Program deactivated.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 }).getByText('Inactive')).toBeVisible();
  await page.getByRole('button', { name: 'Reactivate' }).click();
  const on = dialog(page, /^Reactivate/);
  await on.getByLabel('Reason').fill('Program resumes');
  await on.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText('Program reactivated.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 }).getByText('Active')).toBeVisible();

  // Status filter.
  await page.goto(`/organization/programs?q=${t}&status=INACTIVE`);
  await expect(page.getByText('No programs match these filters')).toBeVisible();
  await page.getByLabel('Status').selectOption('ACTIVE');
  await expect(page.locator('table').getByRole('link', { name: `${name} Renamed` })).toBeVisible();
});

// 7 --------------------------------------------------------------------------------
test('position create, edit and lifecycle', async ({ page }) => {
  const t = tag();
  await open(page, admin, '/organization/positions');
  await expect(page.getByRole('heading', { level: 1, name: 'Positions' })).toBeVisible();
  await page.getByRole('button', { name: 'New position' }).first().click();
  const d = dialog(page, 'New position');
  await d.getByLabel('Title', { exact: true }).fill(`Teacher ${t}`);
  await d.getByLabel('Code (optional)').fill(`T-${t}`);
  await d.getByLabel('Category (optional)').fill('Education');
  await d.getByRole('button', { name: 'Create position' }).click();
  await expect(page.getByText(`Position “Teacher ${t}” created.`)).toBeVisible();

  await page.getByLabel('Search').fill(t);
  await expect(page).toHaveURL(new RegExp(`q=${t}`));
  const table = page.locator('table');
  await expect(table.getByText('Education')).toBeVisible();
  await table.getByRole('button', { name: `Edit Teacher ${t}` }).click();
  const edit = dialog(page, 'Edit position');
  await edit.getByLabel('Title', { exact: true }).fill(`Senior Teacher ${t}`);
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(`Position “Senior Teacher ${t}” saved.`)).toBeVisible();

  await table.getByRole('button', { name: `Deactivate Senior Teacher ${t}` }).click();
  const off = dialog(page, /^Deactivate/);
  await off.getByLabel('Reason').fill('No longer offered');
  await off.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByText(`Position “Senior Teacher ${t}” deactivated.`)).toBeVisible();
  await expect(table.getByText('Inactive')).toBeVisible();
  await table.getByRole('button', { name: `Reactivate Senior Teacher ${t}` }).click();
  const on = dialog(page, /^Reactivate/);
  await on.getByLabel('Reason').fill('Offered again');
  await on.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText(`Position “Senior Teacher ${t}” reactivated.`)).toBeVisible();
  await expect(table.getByText('Active', { exact: true })).toBeVisible();
});

// 8 --------------------------------------------------------------------------------
test('work-location create, edit and lifecycle', async ({ page }) => {
  const t = tag();
  await open(page, admin, '/organization/work-locations');
  await expect(page.getByRole('heading', { level: 1, name: 'Work locations' })).toBeVisible();
  await page.getByRole('button', { name: 'New work location' }).first().click();
  const d = dialog(page, 'New work location');
  // No time zone selector: every site uses the organization's time zone.
  await expect(d.getByLabel(/time zone/i)).toHaveCount(0);
  await d.getByLabel('Name', { exact: true }).fill(`North Campus ${t}`);
  await d.getByLabel('City (optional)').fill('Synthville');
  await d.getByLabel('Province (optional)').fill('ON');
  await d.getByRole('button', { name: 'Create work location' }).click();
  await expect(page.getByText(`Work location “North Campus ${t}” created.`)).toBeVisible();

  await page.getByLabel('Search').fill(t);
  const table = page.locator('table');
  // Scoped to this run's row: the search is debounced and other runs' sites may be listed.
  const row = table.getByRole('row').filter({ hasText: `North Campus ${t}` });
  await expect(row.getByText('Synthville, ON')).toBeVisible();
  await table.getByRole('button', { name: `Edit North Campus ${t}` }).click();
  const edit = dialog(page, 'Edit work location');
  await edit.getByLabel('City (optional)').fill('');
  await edit.getByLabel('Address line 1 (optional)').fill('1 Example Road');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(`Work location “North Campus ${t}” saved.`)).toBeVisible();
  await expect(row.getByText('1 Example Road, ON')).toBeVisible();

  await table.getByRole('button', { name: `Deactivate North Campus ${t}` }).click();
  const off = dialog(page, /^Deactivate/);
  await off.getByLabel('Reason').fill('Site closed');
  await off.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByText(`Work location “North Campus ${t}” deactivated.`)).toBeVisible();
  await table.getByRole('button', { name: `Reactivate North Campus ${t}` }).click();
  const on = dialog(page, /^Reactivate/);
  await on.getByLabel('Reason').fill('Site reopened');
  await on.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText(`Work location “North Campus ${t}” reactivated.`)).toBeVisible();
});

// 9, 10, 11, 12 ----------------------------------------------------------------------
test('program locations: several links, overlap refused, ending keeps history, conflicts shown', async ({
  page,
}) => {
  const t = tag();
  const program = await create(owner.session, '/organization/programs', { name: `Masjid ${t}` });
  const east = await create(owner.session, '/organization/work-locations', { name: `East ${t}` });
  const west = await create(owner.session, '/organization/work-locations', { name: `West ${t}` });
  const old = await create(owner.session, '/organization/work-locations', { name: `Old ${t}` });

  await open(page, admin, `/organization/programs/${program.id}`);
  await expect(page.getByText('No locations yet')).toBeVisible();

  async function addLocation(name: string, start?: string) {
    await page.getByRole('button', { name: 'Add location' }).first().click();
    const d = dialog(page, 'Add a work location');
    await d.getByLabel('Work location').selectOption({ label: name });
    if (start) await d.getByLabel('Start date').fill(start);
    await d.getByRole('button', { name: 'Add location' }).click();
    return d;
  }

  // 9: two locations at once (the start date defaults to today in Toronto).
  await (await addLocation(`East ${t}`)).waitFor({ state: 'hidden' });
  await expect(page.getByText(new RegExp(`East ${t} added from`))).toBeVisible();
  await (await addLocation(`West ${t}`)).waitFor({ state: 'hidden' });
  const current = page.getByRole('region', { name: 'Current and upcoming' });
  await expect(current.getByText(`East ${t}`)).toBeVisible();
  await expect(current.getByText(`West ${t}`)).toBeVisible();
  await expect(current.getByText('Current', { exact: true })).toHaveCount(2);

  // 11: a past link ended in the past moves to History and is not deleted.
  await (await addLocation(`Old ${t}`, '2025-01-06')).waitFor({ state: 'hidden' });
  await current.getByRole('button', { name: `End Old ${t}` }).click();
  const end = dialog(page, `End Old ${t}?`);
  await end.getByLabel('Last day').fill('2025-06-30');
  await end.getByRole('button', { name: 'End link' }).click();
  await expect(end.getByText('Enter a reason.')).toBeVisible();
  await end.getByLabel('Reason').fill('Moved out of the old site');
  await end.getByRole('button', { name: 'End link' }).click();
  await expect(end).toBeHidden();
  const history = page.getByRole('region', { name: 'History' });
  await expect(history.getByText(`Old ${t}`)).toBeVisible();
  await expect(history.getByText('Jan 6, 2025 – Jun 30, 2025')).toBeVisible();
  await expect(history.getByText('Ended', { exact: true })).toBeVisible();
  await expect(history.getByRole('button')).toHaveCount(0); // no reopen, no delete
  expect(
    await count('SELECT count(*) AS n FROM program_work_locations WHERE work_location_id = $1', [
      old.id,
    ]),
  ).toBe(1);

  // 10: an overlapping link is refused by the API and explained.
  await (await addLocation(`Old ${t}`, '2025-06-01')).getByText(/overlap/i).waitFor();
  await expect(dialog(page, 'Add a work location').getByRole('alert')).toBeVisible();
  await page.keyboard.press('Escape');
  // A later, non-overlapping link is accepted.
  await (await addLocation(`Old ${t}`, '2025-07-01')).waitFor({ state: 'hidden' });

  // 12: a program in use cannot be deactivated; the API's explanation is shown and nothing
  // is removed automatically.
  await page.getByRole('button', { name: 'Deactivate' }).click();
  const off = dialog(page, /^Deactivate/);
  await off.getByLabel('Reason').fill('Trying to close the program');
  await off.getByRole('button', { name: 'Deactivate' }).click();
  await expect(off.getByRole('alert')).toContainText('still in use');
  await expect(off.getByRole('alert')).toContainText('open work-location link');
  await page.keyboard.press('Escape');
  expect(
    await count(
      'SELECT count(*) AS n FROM program_work_locations WHERE program_id = $1 AND end_date IS NULL',
      [program.id],
    ),
  ).toBe(3);
  void east;
  void west;

  // A work location in use is refused the same way.
  await page.goto(`/organization/work-locations?q=East ${t}`);
  await page
    .locator('table')
    .getByRole('button', { name: `Deactivate East ${t}` })
    .click();
  const offLoc = dialog(page, /^Deactivate/);
  await offLoc.getByLabel('Reason').fill('Trying to close the site');
  await offLoc.getByRole('button', { name: 'Deactivate' }).click();
  await expect(offLoc.getByRole('alert')).toContainText('still in use');
});

// 13 -------------------------------------------------------------------------------
test('a stale version produces a reload notice instead of overwriting', async ({ page }) => {
  const t = tag();
  const position = await create(owner.session, '/organization/positions', { title: `Imam ${t}` });
  await open(page, admin, `/organization/positions?q=${t}`);
  await page
    .locator('table')
    .getByRole('button', { name: `Edit Imam ${t}` })
    .click();
  const edit = dialog(page, 'Edit position');
  await edit.getByLabel('Category (optional)').fill('Religious services');

  // Someone else saves first.
  const other = await apiAs(owner.session, 'PATCH', `/organization/positions/${position.id}`, {
    version: position.version,
    title: `Lead Imam ${t}`,
  });
  expect(other.status).toBe(200);

  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit.getByText('Someone else changed this record')).toBeVisible();
  // What was typed is kept.
  await expect(edit.getByLabel('Category (optional)')).toHaveValue('Religious services');
  await edit.getByRole('button', { name: 'Load latest details' }).click();
  await expect(edit).toBeHidden();
  await expect(page.locator('table').getByText(`Lead Imam ${t}`)).toBeVisible();
  const row = await db().query<{ category: string | null }>(
    'SELECT category FROM positions WHERE id = $1',
    [position.id],
  );
  expect(row.rows[0]?.category).toBeNull();
});

// 14 -------------------------------------------------------------------------------
test('users without the organization permissions cannot manage organization data', async ({
  page,
}) => {
  const employee = await passwordSession(`Org Employee ${tag()}`);
  const payroll = await signedInAccount(['PAYROLL_STAFF'], { displayName: `Org Payroll ${tag()}` });
  for (const who of [employee, payroll]) {
    await page.context().clearCookies();
    await open(page, who, '/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    for (const label of [
      'Organization',
      'Programs',
      'Positions',
      'Work Locations',
      'Legal Employer',
    ]) {
      await expect(nav.getByRole('link', { name: label, exact: true })).toHaveCount(0);
    }
    for (const path of [
      '/organization',
      '/organization/programs',
      '/organization/positions',
      '/organization/work-locations',
      '/organization/legal-employer',
      `/organization/programs/${randomUUID()}`,
    ]) {
      await page.goto(path);
      await expect(page.getByText("You don't have access to this page")).toBeVisible();
    }
    // The API refuses too (the frontend check is for usability only).
    expect((await apiAs(who.session, 'GET', '/organization/programs')).status).toBe(403);
    expect(
      (await apiAs(who.session, 'POST', '/organization/programs', { name: `Nope ${tag()}` }))
        .status,
    ).toBe(403);
  }

  // A read-only role (organization.read only) sees the pages but no management actions.
  const roleRes = await apiAs(owner.session, 'POST', '/access/roles', {
    name: `Organization viewer ${tag()}`,
    permissionKeys: ['organization.read'],
    grantableScopes: ['ORGANIZATION'],
  });
  expect(roleRes.status).toBe(201);
  const role = (await roleRes.json()) as { id: string };
  // Any organization-wide grant makes the account privileged, so it enrols MFA first.
  const reader = await createAccount(['EMPLOYEE'], { displayName: `Org Reader ${tag()}` });
  await db().query(
    `INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
     VALUES ($1, $2, $3, 'ORGANIZATION'::scope_type, now() - interval '1 day', now() - interval '1 day')`,
    [randomUUID(), reader.id, role.id],
  );
  const enrolled = await enrollViaApi(reader);
  const readerSession = {
    session: enrolled.session,
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
  await page.context().clearCookies();
  await open(page, readerSession, '/organization/programs');
  await expect(page.getByRole('heading', { level: 1, name: 'Programs' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New program' })).toHaveCount(0);
  await page.goto('/organization');
  await expect(page.getByRole('button', { name: 'Edit details' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change legal name' })).toHaveCount(0);
  await page.goto('/organization/positions');
  await expect(page.getByRole('button', { name: 'New position' })).toHaveCount(0);
  expect(
    (await apiAs(readerSession.session, 'POST', '/organization/positions', { title: 'No' })).status,
  ).toBe(403);
});

// 15 -------------------------------------------------------------------------------
test('program list pagination works', async ({ page }) => {
  const t = tag();
  for (let i = 0; i < 26; i += 1) {
    await create(owner.session, '/organization/programs', {
      name: `Pager ${t} ${String(i).padStart(2, '0')}`,
    });
  }
  await open(page, admin, `/organization/programs?q=Pager ${t}`);
  await expect(page.getByText('Showing 1–25 of 26')).toBeVisible();
  await expect(page.locator('table').getByRole('link', { name: `Pager ${t} 00` })).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByText('Showing 26–26 of 26')).toBeVisible();
  await expect(page.locator('table').getByRole('link', { name: `Pager ${t} 25` })).toBeVisible();
  await page.getByLabel('Sort by').selectOption('name:desc');
  await expect(page).not.toHaveURL(/page=2/);
  await expect(page.locator('tbody tr').first()).toContainText(`Pager ${t} 25`);
});

// 17, 18 ---------------------------------------------------------------------------
test('a failed create keeps the form and a retry is replayed, not duplicated', async ({ page }) => {
  const t = tag();
  const name = `Retry Program ${t}`;
  await open(page, admin, '/organization/programs');
  await page.getByRole('button', { name: 'New program' }).first().click();
  const d = dialog(page, 'New program');
  await d.getByLabel('Name', { exact: true }).fill(name);
  await d.getByLabel('Description (optional)').fill('Kept after a failure');

  // The server creates the program but the response is lost on the way back.
  const keys: string[] = [];
  let first = true;
  await page.route('**/api/v1/organization/programs', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (first) {
      first = false;
      await route.fetch();
      return route.abort('connectionreset');
    }
    return route.fallback();
  });
  await d.getByRole('button', { name: 'Create program' }).click();
  await expect(d.getByRole('alert')).toContainText('Cannot reach the server');
  await expect(d.getByLabel('Name', { exact: true })).toHaveValue(name);
  await expect(d.getByLabel('Description (optional)')).toHaveValue('Kept after a failure');

  // The user tries again: same key, the API replays the original result.
  const replayed = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/organization/programs') && r.request().method() === 'POST',
  );
  await d.getByRole('button', { name: 'Create program' }).click();
  const response = await replayed;
  expect(response.headers()['idempotency-replayed']).toBe('true');
  await expect(d).toBeHidden();
  await expect(page.getByText('Program created')).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(await count('SELECT count(*) AS n FROM programs WHERE name = $1', [name])).toBe(1);

  // A new logical create gets a new key.
  await page.getByRole('button', { name: 'New program' }).first().click();
  await d.getByLabel('Name', { exact: true }).fill(`${name} Two`);
  await d.getByRole('button', { name: 'Create program' }).click();
  await expect(d).toBeHidden();
  expect(keys).toHaveLength(3);
  expect(keys[2]).not.toBe(keys[0]);
  await page.unroute('**/api/v1/organization/programs');

  // A server error on a list is shown safely with a retry, without internal detail.
  await page.route('**/api/v1/organization/positions?*', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'urn:iok-hrms:problem:SERVICE_UNAVAILABLE',
        title: 'Service unavailable',
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        detail: 'The service is temporarily unavailable. Please try again shortly.',
        correlationId: 'synthetic-correlation',
      }),
    }),
  );
  await page.goto('/organization/positions');
  await expect(appAlert(page)).toContainText('could not be loaded');
  await page.unroute('**/api/v1/organization/positions?*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('search', { name: 'Filter positions' })).toBeVisible();
  await expect(appAlert(page)).toHaveCount(0);
});

// 19 -------------------------------------------------------------------------------
test('navigation is consistent and permission-aware', async ({ page }) => {
  await open(page, owner, '/organization');
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const label of [
    'Organization',
    'Programs',
    'Positions',
    'Work Locations',
    'Legal Employer',
  ]) {
    await expect(nav.getByRole('link', { name: label, exact: true })).toBeVisible();
  }
  await expect(nav.getByRole('link', { name: /Departments/ })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: /People|Person/ })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Organization', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );

  await nav.getByRole('link', { name: 'Programs', exact: true }).click();
  await expect(page).toHaveURL(/\/organization\/programs$/);
  await expect(nav.getByRole('link', { name: 'Programs', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // Only the exact item is current (Organization is a prefix of every sub-page).
  await expect(nav.getByRole('link', { name: 'Organization', exact: true })).not.toHaveAttribute(
    'aria-current',
    'page',
  );
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(crumbs).toContainText('Organization');
  await expect(crumbs).toContainText('Programs');

  await page.locator('table').getByRole('link').first().click();
  await expect(crumbs).toContainText('Program');
  await expect(nav.getByRole('link', { name: 'Programs', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await page.getByRole('link', { name: 'All programs' }).click();
  await expect(page).toHaveURL(/\/organization\/programs$/);

  for (const [label, heading] of [
    ['Positions', 'Positions'],
    ['Work Locations', 'Work locations'],
    ['Legal Employer', 'Legal employer'],
  ] as const) {
    await nav.getByRole('link', { name: label, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  }

  // Mobile: the same items in the navigation drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer.getByRole('link', { name: 'Programs', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Programs' })).toBeVisible();
  // Cards replace the table on small screens.
  await expect(page.locator('table')).toBeHidden();
});

// 20 -------------------------------------------------------------------------------
test('Phase 1 administration pages still work', async ({ page }) => {
  await open(page, owner, '/users');
  await expect(page.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
  await page.goto('/invitations');
  await expect(page.getByRole('heading', { level: 1, name: 'Invitations' })).toBeVisible();
  await page.goto('/roles');
  await expect(page.getByRole('heading', { level: 1, name: 'Roles & Permissions' })).toBeVisible();
  await page.goto('/audit');
  await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
  // Organization changes appear in the audit log with readable labels.
  await page.getByLabel('Area').selectOption({ label: 'Organization' });
  await expect(
    page.getByText('Program created', { exact: true }).filter({ visible: true }).first(),
  ).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Users', exact: true })).toBeVisible();
});

// Accessibility --------------------------------------------------------------------
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const;

async function audit(browser: Browser, viewport: keyof typeof VIEWPORTS): Promise<string[]> {
  const failures: string[] = [];
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport] });
  const page = await context.newPage();
  await useSession(page, owner.cookieValue);
  const check = async (label: string) => {
    await page.waitForLoadState('networkidle');
    const result = await new AxeBuilder({ page: await settled(page) }).withTags(TAGS).analyze();
    for (const v of result.violations) {
      failures.push(
        `${viewport} ${label}: [${v.impact ?? 'n/a'}] ${v.id} — ${v.help} (${v.nodes
          .slice(0, 3)
          .map((n) => n.target.join(' '))
          .join(' | ')})`,
      );
    }
  };
  const t = tag();
  const program = await create(owner.session, '/organization/programs', {
    name: `A11y Program ${t}`,
    code: `A-${t}`,
  });
  const location = await create(owner.session, '/organization/work-locations', {
    name: `A11y Site ${t}`,
  });
  await apiAs(owner.session, 'POST', `/organization/programs/${program.id}/work-locations`, {
    workLocationId: location.id,
    startDate: '2025-01-06',
  });

  await page.goto('/organization');
  await check('organization');
  await page.getByRole('button', { name: 'Edit details' }).click();
  await check('organization edit dialog');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Change legal name' }).click();
  await page.getByRole('button', { name: 'Review change' }).click();
  await check('identity dialog with errors');
  await page.keyboard.press('Escape');

  await page.goto('/organization/programs');
  await check('programs');
  await page.getByRole('button', { name: 'New program' }).first().click();
  await page.getByRole('button', { name: 'Create program' }).click();
  await check('new program dialog with errors');
  await page.keyboard.press('Escape');

  await page.goto(`/organization/programs/${program.id}`);
  await expect(page.getByText(`A11y Site ${t}`)).toBeVisible();
  await check('program detail');
  await page.getByRole('button', { name: 'Add location' }).first().click();
  await check('add location dialog');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: `End A11y Site ${t}` }).click();
  await check('end link dialog');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Deactivate' }).click();
  await check('deactivate dialog');
  await page.keyboard.press('Escape');

  await page.goto('/organization/positions');
  await check('positions');
  await page.goto('/organization/work-locations');
  await check('work locations');
  await page.goto('/organization/legal-employer');
  await check('legal employer');
  await page.getByRole('button', { name: 'Edit operating name' }).click();
  await check('operating name dialog');
  await page.keyboard.press('Escape');

  if (viewport === 'mobile') {
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await check('navigation drawer');
    await page.keyboard.press('Escape');
    // Reflow (WCAG 1.4.10): no horizontal scrolling at 320 CSS px.
    await page.setViewportSize({ width: 320, height: 800 });
    for (const path of [
      '/organization',
      '/organization/programs',
      `/organization/programs/${program.id}`,
    ]) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (overflow > 0) failures.push(`320px ${path}: horizontal overflow ${overflow}px`);
    }
  }
  await context.close();
  return failures;
}

for (const viewport of Object.keys(VIEWPORTS) as (keyof typeof VIEWPORTS)[]) {
  test(`organization pages and dialogs are accessible (${viewport})`, async ({ browser }) => {
    test.setTimeout(180_000);
    const failures = await audit(browser, viewport);
    expect(failures, failures.join('\n')).toEqual([]);
  });
}
