import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { closeDb, createAccount, db, loginViaApi, tag, nextEmployeeId } from './support/fixtures';
import {
  addDays,
  buildScopedWorld,
  call,
  customRole,
  insertGrant,
  link,
  type ScopedWorld,
  scopedAccount,
  today,
} from './support/scoped-world';
import { useSession, settled } from './support/ui';

/**
 * Phase 2, Batch 2.9: the supervision and scoped-access frontend against the real API
 * (Batches 2.7 and 2.8) and a disposable database. Acceptance A9–A11 through the browser,
 * cross-program isolation, supervisor visibility (R7), age protection, oversight without
 * access, scoped grants, role-editor scope preservation, refusals, empty states, mobile
 * layout, keyboard use and axe. Every refusal and every filtered list comes from the API.
 */

let w: ScopedWorld;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  w = await buildScopedWorld();
});

test.afterAll(async () => {
  await closeDb();
});

async function open(page: Page, who: { cookieValue: string }, path: string) {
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

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const supervisors = (page: Page) =>
  page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Supervisors', exact: true }) });

/** Choose the role whose name starts with `prefix` (fixture roles carry a random tag). */
async function chooseRole(dialog: ReturnType<Page['getByRole']>, prefix: string) {
  const select = dialog.getByLabel('Role');
  const value = await select
    .locator('option')
    .filter({ hasText: new RegExp(`^${prefix}`) })
    .first()
    .getAttribute('value');
  await select.selectOption(value ?? '');
}

async function sessionOf(account: Parameters<typeof loginViaApi>[0]) {
  const session = await loginViaApi(account);
  return { cookieValue: session.cookie.replace(/^iok_session=/, '') };
}

// ---------------------------------------------------------------------------------------
test.describe('A9: program-scoped isolation', () => {
  test('the School manager’s team and profiles show only School work and School supervisors', async ({
    page,
  }) => {
    const { T, S, W, M } = w.people;
    await open(page, w.schoolManager, '/');
    await expect(nav(page).getByRole('link', { name: 'My Team' })).toBeVisible();
    await expect(nav(page).getByRole('link', { name: 'Directory' })).toHaveCount(0);

    await page.getByRole('link', { name: 'My Team' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'My team' })).toBeVisible();
    await expect(page.getByText(`· ${w.programs.school.name}`)).toBeVisible();
    const tRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('link', { name: T.name }) });
    await expect(tRow.getByText(w.programs.school.name, { exact: false })).toBeVisible();
    // The Weekend assignment of the same person never reaches a School manager.
    await expect(page.getByText(w.programs.weekend.name)).toHaveCount(0);
    // Age protection: the minor is not listed without read_minors.
    await expect(page.getByRole('link', { name: M.name })).toHaveCount(0);
    await axe(page);

    await tRow.getByRole('link', { name: T.name }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(T.name);
    await expect(page.getByRole('heading', { name: 'Supervisors', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: S.name })).toBeVisible();
    // R7: the Weekend supervisor is neither named nor linked, and Weekend work is absent.
    await expect(page.getByText(W.name)).toHaveCount(0);
    await expect(page.getByText(w.programs.weekend.name)).toHaveCount(0);
    // The back link and the breadcrumb both lead to My Team.
    await expect(page.getByRole('link', { name: 'My team', exact: true })).toHaveCount(2);
    await axe(page);
  });

  test('the Weekend manager sees the other half: Weekend work and its supervisor only', async ({
    page,
  }) => {
    const { T, S, W } = w.people;
    await open(page, w.weekendManager, `/workforce/people/${T.id}`);
    await expect(page.getByRole('heading', { name: 'Supervisors', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: W.name })).toBeVisible();
    await expect(page.getByText(S.name)).toHaveCount(0);
    await expect(page.getByText(w.programs.school.name)).toHaveCount(0);
  });

  test('a person outside the program is "not available", exactly like an unknown id', async ({
    page,
  }) => {
    await open(page, w.schoolManager, `/workforce/people/${w.people.G.id}`);
    await expect(page.getByText('This person is not available')).toBeVisible();
    await open(page, w.schoolManager, `/workforce/people/${crypto.randomUUID()}`);
    await expect(page.getByText('This person is not available')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------
test('A10: an ASSIGNED_PEOPLE supervisor sees the people they supervise, and no one else', async ({
  page,
}) => {
  const { G, T } = w.people;
  await open(page, w.supervisor, '/team');
  await expect(page.getByText('People they supervise').first()).toBeVisible();
  await expect(page.getByRole('link', { name: G.name })).toBeVisible();
  await expect(page.getByRole('link', { name: T.name })).toHaveCount(0);
  await page.getByRole('link', { name: G.name }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(G.name);
  await open(page, w.supervisor, `/workforce/people/${T.id}`);
  await expect(page.getByText('This person is not available')).toBeVisible();
});

test('A11: cancelling the only School work removes the person from the School team', async ({
  page,
}) => {
  const { F } = w.people;
  await open(page, w.schoolManager, '/team');
  await page.getByLabel('Search').fill(F.name.split(' ')[1] ?? F.name);
  await expect(page.getByRole('link', { name: F.name })).toBeVisible();
  await expect(
    page.getByRole('listitem').filter({ hasText: F.name }).getByText('Upcoming'),
  ).toBeVisible();
  await call(w.admin, 'POST', `/assignments/${F.assignments.school}/cancel`, {
    version: 1,
    reason: 'Synthetic: entered in error',
  });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('link', { name: F.name })).toHaveCount(0);
  await expect(page.getByText('No one in your team matches these filters.')).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test.describe('supervision through the UI', () => {
  test('an administrator adds, conflicts, ends and cancels general supervision', async ({
    page,
  }) => {
    const { C, Q, S } = w.people;
    await open(page, w.admin, `/workforce/people/${C.id}`);
    await page.getByRole('button', { name: 'Add general supervisor' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a general supervisor' });
    await dialog.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(dialog.getByText('Choose the supervisor.')).toBeVisible();
    await expect(dialog.getByText('Enter a reason.')).toBeVisible();
    await dialog.getByLabel('Supervisor (required)').fill(S.name.split(' ')[1] ?? '');
    await dialog.getByRole('button', { name: new RegExp(S.name) }).click();
    await dialog.getByLabel('Reason (required)').fill('Synthetic: weekend lead');
    await dialog.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(page.getByText(`${S.name} added as primary supervisor.`)).toBeVisible();
    const card = supervisors(page);
    await expect(card.getByRole('link', { name: S.name })).toBeVisible();

    // A second overlapping PRIMARY is refused by the API, with its explanation.
    await page.getByRole('button', { name: 'Add general supervisor' }).click();
    const again = page.getByRole('dialog', { name: 'Add a general supervisor' });
    await again.getByLabel('Supervisor (required)').fill(Q.name.split(' ')[1] ?? '');
    await again.getByRole('button', { name: new RegExp(Q.name) }).click();
    await again.getByLabel('Reason (required)').fill('Synthetic: second primary');
    await again.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(again.getByRole('alert')).toBeVisible();
    await expect(again.getByRole('alert')).toContainText(/primary/i);
    await axe(page);
    // Make it secondary instead.
    await again.getByLabel('Secondary').check();
    await again.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(page.getByText(`${Q.name} added as secondary supervisor.`)).toBeVisible();

    // End the primary today; cancel the secondary.
    await page.getByRole('button', { name: `End supervision by ${S.name}` }).click();
    const end = page.getByRole('dialog', { name: 'End supervision' });
    await end.getByLabel('Reason (required)').fill('Synthetic: lead changed');
    await end.getByRole('button', { name: 'End' }).click();
    await expect(page.getByText('Supervision ended.')).toBeVisible();
    await page.getByRole('button', { name: `Cancel supervision by ${Q.name}` }).click();
    const cancel = page.getByRole('dialog', { name: 'Cancel supervision' });
    await cancel.getByLabel('Reason (required)').fill('Synthetic: entered in error');
    await cancel.getByRole('button', { name: 'Cancel record' }).click();
    await expect(page.getByText('Supervision cancelled.')).toBeVisible();
    await expect(card.getByRole('link', { name: Q.name })).toHaveCount(0);
    await page.getByLabel('Show cancelled relationships').check();
    await expect(card.getByRole('link', { name: Q.name })).toBeVisible();
    await expect(card.getByText('Cancelled', { exact: true })).toBeVisible();
  });

  test('a general supervisor for fixed-term or upcoming work is not bound by an assignment’s dates (review H1)', async ({
    page,
  }) => {
    const person = await call<{ id: string }>(w.owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: 'Hana',
      legalFamilyName: `Fixed${tag()}`,
      ageCategory: 'KNOWN_ADULT',
    });
    const engagement = await call<{ id: string }>(
      w.admin,
      'POST',
      `/people/${person.id}/engagements`,
      { kind: 'VOLUNTEER', startDate: today },
    );
    // Upcoming and fixed-term: starts in ten days, ends in a hundred.
    await call(w.admin, 'POST', `/engagements/${engagement.id}/assignments`, {
      positionId: w.positions.helper,
      programId: w.programs.school.id,
      startDate: addDays(today, 10),
      endDate: addDays(today, 100),
    });
    await open(page, w.admin, `/workforce/people/${person.id}`);
    await page.getByRole('button', { name: 'Add general supervisor' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a general supervisor' });
    await dialog.getByLabel('Supervisor (required)').fill(w.people.Q.name.split(' ')[1] ?? '');
    await dialog.getByRole('button', { name: new RegExp(w.people.Q.name) }).click();
    await dialog.getByLabel('Reason (required)').fill('Synthetic: open-ended general supervision');
    await dialog.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(page.getByText(`${w.people.Q.name} added as primary supervisor.`)).toBeVisible();
  });

  test('a School manager adds assignment supervision with School people only; no general controls', async ({
    page,
  }) => {
    const { T, Q, W } = w.people;
    await open(page, w.schoolManager, `/workforce/people/${T.id}`);
    await expect(page.getByRole('button', { name: 'Add general supervisor' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Add assignment supervisor' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an assignment supervisor' });
    // The picker only searches people the manager may see: the Weekend-only W is not found.
    await dialog.getByLabel('Supervisor (required)').fill(W.name.split(' ')[1] ?? '');
    await expect(dialog.getByText(/No one you can see matches/)).toBeVisible();
    await dialog.getByLabel('Supervisor (required)').fill(Q.name.split(' ')[1] ?? '');
    await dialog.getByRole('button', { name: new RegExp(Q.name) }).click();
    await dialog.getByLabel('Secondary').check();
    await dialog.getByRole('button', { name: 'Add supervisor' }).click();
    await expect(page.getByText(`${Q.name} added as secondary supervisor.`)).toBeVisible();
    await expect(supervisors(page).getByRole('link', { name: Q.name })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------
test('protected minor: visible to the safeguarding officer, not available to a School manager', async ({
  page,
}) => {
  const { M } = w.people;
  await open(page, w.safeguarding, `/workforce/people/${M.id}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(M.name);
  await expect(page.getByRole('heading', { name: 'Supervisors', exact: true })).toBeVisible();
  await open(page, w.schoolManager, `/workforce/people/${M.id}`);
  await expect(page.getByText('This person is not available')).toBeVisible();
  await expect(page.getByText(M.name)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------
test('program oversight is informational: a designated person without a grant gets no access', async ({
  page,
}) => {
  const { C } = w.people;
  const cAccount = await createAccount(['EMPLOYEE'], { displayName: `Cyrus Account ${tag()}` });
  await link(cAccount.id, C.id);
  await open(page, w.admin, `/organization/programs/${w.programs.school.id}`);
  await expect(page.getByRole('heading', { name: 'Program oversight' })).toBeVisible();
  await expect(page.getByText(/Designations are informational only/)).toBeVisible();
  await page.getByRole('button', { name: 'Designate a person' }).click();
  const dialog = page.getByRole('dialog', { name: 'Designate a person' });
  await dialog.getByLabel('Person (required)').fill(C.name.split(' ')[1] ?? '');
  await dialog.getByRole('button', { name: new RegExp(C.name) }).click();
  await dialog.getByLabel('Reason (required)').fill('Synthetic coordinator');
  await dialog.getByRole('button', { name: 'Designate' }).click();
  const coordinators = page.getByRole('region', { name: 'Coordinators' });
  await expect(coordinators.getByRole('link', { name: C.name })).toBeVisible();
  await expect(coordinators.getByText('No program grant')).toBeVisible();
  await axe(page);

  // The designated person's own account: no team, no profiles.
  await open(page, await sessionOf(cAccount), '/');
  await expect(nav(page).getByRole('link', { name: 'My Team' })).toHaveCount(0);
  await page.goto('/team');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
});

test('oversight shows when the designated person independently holds a program grant', async ({
  page,
}) => {
  const { Q } = w.people;
  // Q's account holds ASSIGNED_PEOPLE only; give a second account linked to S a PROGRAM grant.
  const holder = await scopedAccount(
    'Program Holder',
    [{ roleId: w.roles.programManager, scopeType: 'PROGRAM', scopeId: w.programs.school.id }],
    w.people.S.id,
  );
  await call(
    w.admin,
    'POST',
    `/organization/programs/${w.programs.school.id}/oversight`,
    {
      personId: w.people.S.id,
      role: 'SUPERVISOR',
      startDate: today,
      reason: 'Synthetic program supervisor',
    },
    { key: true },
  );
  await open(page, w.admin, `/organization/programs/${w.programs.school.id}`);
  const supervisorsGroup = page.getByRole('region', { name: 'Program supervisors' });
  await expect(supervisorsGroup.getByRole('link', { name: w.people.S.name })).toBeVisible();
  await expect(supervisorsGroup.getByText('Holds a program grant')).toBeVisible();
  // Review M1: the School manager sees School oversight on My Team (read-only); the
  // Weekend-only coordinator designated earlier is not named to them (R7).
  await open(page, w.schoolManager, '/team');
  const oversight = page.locator('section').filter({
    has: page.getByRole('heading', { name: 'Program oversight' }),
  });
  await expect(oversight.getByRole('link', { name: w.people.S.name })).toBeVisible();
  await expect(oversight.getByText(w.people.C.name)).toHaveCount(0);
  await expect(oversight.getByRole('button', { name: 'Designate a person' })).toHaveCount(0);
  await expect(oversight.getByText(/never give access/)).toBeVisible();
  expect(holder.account.id).toBeTruthy();
  expect(Q.id).toBeTruthy();
});

// ---------------------------------------------------------------------------------------
test.describe('scoped grants', () => {
  test('PROGRAM grant with the program picker; supervisor scope disabled without a linked person', async ({
    page,
  }) => {
    const target = await createAccount(['EMPLOYEE'], { displayName: `Grant Target ${tag()}` });
    await open(page, w.admin, `/users/${target.id}`);
    await page.getByRole('button', { name: 'Assign role' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Assign a role' });
    await chooseRole(dialog, 'Program manager');
    await expect(dialog.getByLabel(/A program/)).toBeVisible();
    await dialog.getByLabel(/A program/).check();
    await dialog.getByRole('button', { name: 'Review' }).click();
    await expect(dialog.getByText('Choose an active program.')).toBeVisible();
    await dialog
      .getByLabel('Program', { exact: true })
      .selectOption({ label: w.programs.school.name });
    // Review M2: a double click on Review stops at the review; nothing is granted yet.
    await dialog.getByRole('button', { name: 'Review' }).dblclick();
    await expect(dialog.getByText(`Program: ${w.programs.school.name}`)).toBeVisible();
    await expect(dialog.getByText('Check before assigning')).toBeVisible();
    const before = await call<{ grants: { scopeType: string }[] }>(
      w.admin,
      'GET',
      `/access/users/${target.id}/grants`,
    );
    expect(before.grants.some((g) => g.scopeType === 'PROGRAM')).toBe(false);
    await axe(page);
    await dialog.getByRole('button', { name: 'Assign role' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page
        .getByRole('listitem')
        .filter({ hasText: `Program: ${w.programs.school.name}` })
        .first(),
    ).toBeVisible();
    const grants = await call<{ grants: { scopeType: string; scopeId: string | null }[] }>(
      w.admin,
      'GET',
      `/access/users/${target.id}/grants`,
    );
    expect(
      grants.grants.some((g) => g.scopeType === 'PROGRAM' && g.scopeId === w.programs.school.id),
    ).toBe(true);
    expect(grants.grants.some((g) => g.scopeType === 'DEPARTMENT')).toBe(false);
  });

  test('supervisor scope: disabled for an unlinked account, granted for a linked one, then revoked', async ({
    page,
  }) => {
    const unlinked = await createAccount(['EMPLOYEE'], { displayName: `Unlinked ${tag()}` });
    await open(page, w.admin, `/users/${unlinked.id}`);
    await page.getByRole('button', { name: 'Assign role' }).first().click();
    let dialog = page.getByRole('dialog', { name: 'Assign a role' });
    await chooseRole(dialog, 'Supervisor');
    await expect(dialog.getByRole('radio', { name: /People they supervise/ })).toBeDisabled();
    await expect(dialog.getByText(/Available only when this account is linked/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    const linked = await createAccount(['EMPLOYEE'], { displayName: `Linked ${tag()}` });
    await link(linked.id, w.people.W.id);
    await open(page, w.admin, `/users/${linked.id}`);
    await page.getByRole('button', { name: 'Assign role' }).first().click();
    dialog = page.getByRole('dialog', { name: 'Assign a role' });
    await chooseRole(dialog, 'Supervisor');
    await expect(dialog.getByRole('radio', { name: /People they supervise/ })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Review' }).click();
    await expect(dialog.getByText(/Covers the people .* currently supervises/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Assign role' }).click();
    const current = page.getByRole('listitem').filter({ hasText: 'People they supervise' }).first();
    await expect(current).toBeVisible();
    await current.getByRole('button', { name: /Revoke/ }).click();
    const revoke = page.getByRole('dialog', { name: /Revoke/ });
    await revoke.getByLabel(/Reason/).fill('Synthetic: no longer supervising');
    await revoke.getByRole('button', { name: 'Revoke role' }).click();
    await expect(page.getByText(/ revoked$/)).toBeVisible();
  });

  test('revoked and expired grants: the next page load has no team', async ({ page }) => {
    const expiring = await scopedAccount('Expiring Manager', [
      { roleId: w.roles.programManager, scopeType: 'PROGRAM', scopeId: w.programs.school.id },
    ]);
    await open(page, expiring, '/team');
    await expect(page.getByRole('heading', { level: 1, name: 'My team' })).toBeVisible();
    await db().query(
      `UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1`,
      [expiring.account.id],
    );
    await page.reload();
    await expect(page.getByText("You don't have access to this page")).toBeVisible();

    const expired = await createAccount([], { displayName: `Expired Manager ${tag()}` });
    await insertGrant(expired.id, w.roles.programManager, 'PROGRAM', w.programs.school.id, {
      validUntil: new Date(Date.now() - 60_000).toISOString(),
    });
    await open(page, await sessionOf(expired), '/team');
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------
test('role editor: saving a name keeps program and supervisor scopes; permission changes are confirmed', async ({
  page,
}) => {
  const roleId = await customRole(
    'Mixed scope role',
    ['workforce.read'],
    ['PROGRAM', 'ASSIGNED_PEOPLE'],
  );
  await open(page, w.owner, `/roles/${roleId}`);
  await page.getByRole('button', { name: 'Edit role' }).click();
  await expect(page.getByRole('checkbox', { name: /A program/ })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: /People they supervise/ })).toBeChecked();
  await page.getByLabel('Description (optional)').fill('Synthetic description');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  let role = await call<{ grantableScopes: string[]; permissions: string[] }>(
    w.owner,
    'GET',
    `/access/roles/${roleId}`,
  );
  expect(role.grantableScopes.sort()).toEqual(['ASSIGNED_PEOPLE', 'PROGRAM']);

  await page.getByRole('button', { name: 'Edit role' }).click();
  await page.locator('[id="perm-workforce.read_minors"]').check();
  await page.getByRole('button', { name: 'Save changes' }).click();
  const confirm = page.getByRole('dialog', { name: /Change access for/ });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByText('Permissions added')).toBeVisible();
  await axe(page);
  await confirm.getByRole('button', { name: 'Save changes' }).click();
  await expect(confirm).toHaveCount(0);
  role = await call(w.owner, 'GET', `/access/roles/${roleId}`);
  expect(role.permissions.sort()).toEqual(['workforce.read', 'workforce.read_minors']);
  expect(role.grantableScopes.sort()).toEqual(['ASSIGNED_PEOPLE', 'PROGRAM']);
});

// ---------------------------------------------------------------------------------------
test('navigation and refusals for Employee and Payroll Staff', async ({ page }) => {
  await open(page, w.payroll, '/');
  await expect(nav(page).getByRole('link', { name: 'My Team' })).toHaveCount(0);
  await page.goto('/team');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  await open(page, w.employee, '/');
  await expect(nav(page).getByRole('link', { name: 'My Team' })).toHaveCount(0);
  await expect(nav(page).getByRole('link', { name: 'My Record' })).toBeVisible();
  await page.goto(`/workforce/people/${w.people.T.id}`);
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  // Self-service still names the worker's supervisors.
  await page.goto('/my-record');
  await expect(
    page.getByText(new RegExp(`Supervised by ${w.people.S.name} \\(primary\\)`)),
  ).toBeVisible();
});

test('empty state: a supervisor who supervises no one', async ({ page }) => {
  const lonely = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: 'Lina',
    legalFamilyName: `Empty${tag()}`,
    ageCategory: 'KNOWN_ADULT',
  });
  const account = await scopedAccount(
    'Lonely Supervisor',
    [{ roleId: w.roles.supervisor, scopeType: 'ASSIGNED_PEOPLE', scopeId: lonely.id }],
    lonely.id,
  );
  await open(page, account, '/team');
  await expect(page.getByText('No one to show')).toBeVisible();
  await expect(
    page.getByText('Your access does not cover anyone with current or upcoming work right now.'),
  ).toBeVisible();
  await axe(page);
});

test('mobile: My Team, a profile and a dialog fit a phone without horizontal scrolling', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
  });
  const page = await context.newPage();
  await open(page, w.schoolManager, '/team');
  await expect(page.getByRole('heading', { level: 1, name: 'My team' })).toBeVisible();
  const overflow = () =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(1);
  await page.goto(`/workforce/people/${w.people.T.id}`);
  await expect(page.getByRole('heading', { name: 'Supervisors', exact: true })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Add assignment supervisor' }).click();
  await expect(page.getByRole('dialog', { name: 'Add an assignment supervisor' })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(1);
  await context.close();
});

test('keyboard: open a dialog with Enter, focus stays inside, Escape closes and returns focus', async ({
  page,
}) => {
  await open(page, w.admin, `/workforce/people/${w.people.G.id}`);
  const button = page.getByRole('button', { name: 'Add general supervisor' });
  await button.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Add a general supervisor' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Tab');
  expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  // Review M3: choosing a person by keyboard moves focus to "Change", and back to the search.
  await dialog.getByLabel('Supervisor (required)').focus();
  await page.keyboard.type(w.people.Q.name.split(' ')[1] ?? '');
  const result = dialog.getByRole('button', { name: new RegExp(w.people.Q.name) });
  await expect(result).toBeVisible();
  await result.focus();
  await page.keyboard.press('Enter');
  const change = dialog.getByRole('button', {
    name: new RegExp(`Change supervisor: ${w.people.Q.name}`),
  });
  await expect(change).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('Supervisor (required)')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});
