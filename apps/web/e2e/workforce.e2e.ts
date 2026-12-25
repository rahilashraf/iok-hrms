import AxeBuilder from '@axe-core/playwright';
import { randomInt } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  db,
  grantCustomPermissions,
  loginViaApi,
  signedInAccount,
  tag,
  nextEmployeeId,
} from './support/fixtures';
import { appAlert, useSession, settled } from './support/ui';

/**
 * Phase 2, Batch 2.6: the workforce frontend against the real API (Batches 2.3–2.5) and a
 * disposable database. Synthetic people only. Setup data goes through the real API; the
 * workflows under test go through the browser. Every refusal comes from the API.
 */
test.afterAll(async () => {
  await closeDb();
});

type Signed = Awaited<ReturnType<typeof signedInAccount>>;
let owner: Signed;
let admin: Signed;
let payroll: Signed;
let safeguarding: Signed;
let hr: Signed;
let programA: { id: string; name: string };
let programB: { id: string; name: string };
let teacher: { id: string; title: string };
let helper: { id: string; title: string };

const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const past = addDays(today, -60);
/** Random letters for synthetic surnames (duplicate detection matches exact legal names). */
function letters(n = 8): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function api<T = Record<string, unknown>>(
  who: Signed,
  method: string,
  path: string,
  body?: unknown,
  expected = [200, 201],
): Promise<T> {
  const res = await apiAs(who.session, method, path, body);
  const text = await res.text();
  expect(expected, `${method} ${path}: ${res.status} ${text.slice(0, 300)}`).toContain(res.status);
  return JSON.parse(text) as T;
}

async function open(page: Page, who: { cookieValue: string }, path: string) {
  await useSession(page, who.cookieValue);
  await page.goto(path);
}

async function person(
  who: Signed,
  body: Record<string, unknown> = {},
): Promise<{ id: string; name: string }> {
  const family = `Work${letters()}`;
  const created = await api<{ id: string }>(who, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: 'Amina',
    legalFamilyName: family,
    ageCategory: 'KNOWN_ADULT',
    ...body,
  });
  return { id: created.id, name: `Amina ${family}` };
}

function dialog(page: Page, name: string | RegExp) {
  return page.getByRole('dialog', { name });
}

async function axe(page: Page) {
  const results = await new AxeBuilder({ page: await settled(page) })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

test.beforeAll(async () => {
  owner = await signedInAccount(['OWNER'], { displayName: `Workforce Owner ${tag()}` });
  admin = await signedInAccount(['ADMIN'], { displayName: `Workforce Admin ${tag()}` });
  payroll = await signedInAccount(['PAYROLL_STAFF'], { displayName: `Workforce Payroll ${tag()}` });
  safeguarding = await signedInAccount(['ADMIN'], { displayName: `Safeguarding ${tag()}` });
  await grantCustomPermissions(safeguarding.account.id, ['workforce.read_minors']);
  hr = await signedInAccount(['ADMIN'], { displayName: `HR Officer ${tag()}` });
  await grantCustomPermissions(hr.account.id, ['workforce.read_protected']);
  programA = await api(owner, 'POST', '/organization/programs', {
    name: `Synthetic School ${tag()}`,
  });
  programB = await api(owner, 'POST', '/organization/programs', {
    name: `Synthetic Weekend ${tag()}`,
  });
  teacher = await api(owner, 'POST', '/organization/positions', { title: `Teacher ${tag()}` });
  helper = await api(owner, 'POST', '/organization/positions', { title: `Helper ${tag()}` });
});

// ---------------------------------------------------------------------------------------
test('navigation follows permissions; the API refuses what the menu hides', async ({ page }) => {
  await open(page, owner, '/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const name of ['Directory', 'Engagements & Assignments', 'My Record']) {
    await expect(nav.getByRole('link', { name })).toBeVisible();
  }

  // Employee: My Record only; no directory, and the API refuses the directory too.
  const employee = await createAccount(['EMPLOYEE'], { displayName: `Nav Employee ${tag()}` });
  const session = await loginViaApi(employee);
  await useSession(page, session.cookie.replace(/^iok_session=/, ''));
  await page.goto('/');
  await expect(nav.getByRole('link', { name: 'My Record' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Directory' })).toHaveCount(0);
  await page.goto('/workforce');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();
  // The API lists only Persons the caller's grants cover: none for a SELF-only Employee.
  const people = await apiAs(session, 'GET', '/people');
  expect(people.status).toBe(200);
  expect(((await people.json()) as { total: number }).total).toBe(0);
  // Unlinked: My Record explains, without internal detail.
  await page.goto('/my-record');
  await expect(
    page.getByText('No personnel record is currently linked to your account.'),
  ).toBeVisible();

  // Payroll Staff: reads the directory, no Add person, and no management controls.
  const subject = await person(owner);
  await open(page, payroll, '/workforce');
  await expect(page.getByRole('heading', { level: 1, name: 'Workforce directory' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add person' })).toHaveCount(0);
  await page.goto(`/workforce/people/${subject.id}`);
  await expect(page.getByRole('heading', { level: 1, name: subject.name })).toBeVisible();
  for (const name of ['Deactivate', 'Edit names', 'Add engagement', 'Link account']) {
    await expect(page.getByRole('button', { name })).toHaveCount(0);
  }
  await expect(page.getByRole('heading', { name: 'Protected personal details' })).toHaveCount(0);
  expect(
    (
      await apiAs(payroll.session, 'POST', '/people', {
        employeeId: await nextEmployeeId(),
        legalGivenNames: 'X',
        ageCategory: 'KNOWN_ADULT',
      })
    ).status,
  ).toBe(403);
});

// ---------------------------------------------------------------------------------------
test('Add person: validation, explicit age category, creation and the profile', async ({
  page,
}) => {
  await open(page, admin, '/workforce');
  await page.getByRole('link', { name: 'Add person' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Add person' })).toBeVisible();
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByText('Enter the legal given name(s).')).toBeVisible();
  await expect(page.getByText('Choose an age category.')).toBeVisible();
  await expect(
    page.getByText('Enter the employee ID: 5 to 10 digits (0-9), not all zeros.'),
  ).toBeVisible();
  // No radio is pre-selected (no silent default).
  for (const label of ['Known adult', 'Known minor', 'Unknown']) {
    await expect(page.getByRole('radio', { name: new RegExp(label) })).not.toBeChecked();
  }
  const family = `Create${letters()}`;
  await page.getByLabel('Legal given name(s) (required)').fill('Bilal');
  await page.getByLabel('Legal family name (optional)').fill(family);
  await page.getByLabel('Employee ID (required)').fill(await nextEmployeeId());
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByLabel('Work email (optional)').fill('not-an-email');
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByText(/valid email/)).toBeVisible();
  await page.getByLabel('Work email (optional)').fill(`bilal.${family.toLowerCase()}@example.test`);
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByRole('heading', { level: 1, name: `Bilal ${family}` })).toBeVisible();
  await expect(page.getByText('Person added.')).toBeVisible();
  await expect(page).toHaveURL(/\/workforce\/people\/[0-9a-f-]{36}/);
  // Exactly one record.
  const rows = await db().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM persons WHERE legal_family_name = $1',
    [family],
  );
  expect(rows.rows[0]?.n).toBe(1);
});

// ---------------------------------------------------------------------------------------
test('employee ID: entered at creation as typed, shown in the directory, found by exact ID', async ({
  page,
}) => {
  // A 7-digit ID entered with a leading zero: kept exactly as typed (ID-4).
  const typed = `0${await nextEmployeeId(7)}`;
  const family = `Empid${letters()}`;
  await open(page, admin, '/workforce/new');
  await page.getByLabel('Legal given name(s) (required)').fill('Yusuf');
  await page.getByLabel('Legal family name (optional)').fill(family);
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByLabel('Employee ID (required)').fill('1234');
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(
    page.getByText('Enter the employee ID: 5 to 10 digits (0-9), not all zeros.'),
  ).toBeVisible();
  // All zeros is never an ID (Owner decision 2026-12-25), even with the right length.
  await page.getByLabel('Employee ID (required)').fill('0000000');
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(
    page.getByText('Enter the employee ID: 5 to 10 digits (0-9), not all zeros.'),
  ).toBeVisible();
  await page.getByLabel('Employee ID (required)').fill(typed);
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(page.getByText('Person added.')).toBeVisible();
  const profileUrl = page.url();
  const identity = page.getByRole('term').filter({ hasText: /^Employee ID$/ });
  await expect(identity).toBeVisible();
  await expect(page.getByText(typed, { exact: true })).toBeVisible();
  // Only an Owner corrects an existing ID; an Admin is not offered it.
  await expect(page.getByRole('button', { name: 'Correct' })).toHaveCount(0);

  // The directory shows the ID in its own column; an exact ID finds the person, with or
  // without the leading zero (zero-equivalent IDs are the same ID); a partial ID does not.
  await page.goto('/workforce');
  await expect(page.getByRole('columnheader', { name: 'Employee ID' })).toBeVisible();
  for (const q of [typed, typed.slice(1)]) {
    await page.goto(`/workforce?q=${q}`);
    const row = page.getByRole('row', { name: new RegExp(`Yusuf ${family}`) });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(typed);
  }
  await page.goto(`/workforce?q=${typed.slice(1, 5)}`);
  await expect(page.getByRole('link', { name: `Yusuf ${family}` })).toHaveCount(0);

  // A zero-equivalent ID is refused for anyone else, and nothing is created (ID-4).
  const other = `Empid${letters()}`;
  await page.goto('/workforce/new');
  await page.getByLabel('Legal given name(s) (required)').fill('Zaid');
  await page.getByLabel('Legal family name (optional)').fill(other);
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByLabel('Employee ID (required)').fill(`00${typed.slice(1)}`);
  await page.getByRole('button', { name: 'Add person' }).click();
  const refusal = page.getByRole('alert').filter({ hasText: 'The person was not added' });
  await expect(refusal).toContainText('differs from such an ID only by leading zeros');
  await expect(refusal).not.toContainText(typed); // never says who holds it
  const rows = await db().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM persons WHERE legal_family_name = $1',
    [other],
  );
  expect(rows.rows[0]?.n).toBe(0);
  await axe(page);

  // ID-2: an Owner corrects it with a reason; the old ID is retired, history shows both.
  const corrected = await nextEmployeeId(7);
  await open(page, owner, new URL(profileUrl).pathname);
  await page.getByRole('button', { name: 'Correct' }).click();
  const fix = dialog(page, 'Correct employee ID');
  await expect(fix.getByText(`The current ID ${typed} will be retired permanently`)).toBeVisible();
  await fix.getByLabel('New employee ID (required)').fill(corrected);
  await fix.getByRole('button', { name: 'Correct employee ID' }).click();
  await expect(fix.getByText('Enter a reason.')).toBeVisible();
  await fix.getByLabel('Reason (required)').fill('Synthetic: typing error at creation');
  await fix.getByRole('button', { name: 'Correct employee ID' }).click();
  await expect(page.getByText('Employee ID corrected.')).toBeVisible();
  await expect(page.getByText(corrected, { exact: true }).first()).toBeVisible();
  const retired = await db().query<{ attendance_number: string; retired: boolean }>(
    `SELECT attendance_number, retired_at IS NOT NULL AS retired
       FROM attendance_number_reservations WHERE attendance_number IN ($1, $2)
      ORDER BY attendance_number`,
    [typed, corrected],
  );
  expect(retired.rows).toEqual(
    [
      { attendance_number: typed, retired: true },
      { attendance_number: corrected, retired: false },
    ].sort((a, b) => a.attendance_number.localeCompare(b.attendance_number)),
  );
});

// ---------------------------------------------------------------------------------------
test('duplicate confirmation: visible candidates, token and reason; hidden matches stop it', async ({
  page,
}) => {
  const existing = await person(owner);
  const family = existing.name.split(' ')[1] ?? '';
  await open(page, admin, '/workforce/new');
  await page.getByLabel('Legal given name(s) (required)').fill('Amina');
  await page.getByLabel('Legal family name (optional)').fill(family);
  await page.getByLabel('Employee ID (required)').fill(await nextEmployeeId());
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByRole('button', { name: 'Add person' }).click();
  const step = page.getByRole('status').filter({ hasText: 'already recorded' });
  await expect(step).toBeVisible();
  await expect(step.getByText(existing.name)).toBeVisible();
  await expect(step.getByText('Same legal name')).toBeVisible();
  await expect(step.getByRole('link', { name: /Open record/ })).toHaveAttribute(
    'href',
    `/workforce/people/${existing.id}`,
  );
  // The form keeps what was typed.
  await expect(page.getByLabel('Legal family name (optional)')).toHaveValue(family);
  await page.getByRole('button', { name: 'Add as a different person' }).click();
  await expect(page.getByText('Explain why this is a different person.')).toBeVisible();
  await page
    .getByLabel('Why is this a different person? (required)')
    .fill('Different date of birth confirmed (synthetic)');
  await page.getByRole('button', { name: 'Add as a different person' }).click();
  await expect(page.getByText('Person added.')).toBeVisible();
  const rows = await db().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM persons WHERE legal_family_name = $1',
    [family],
  );
  expect(rows.rows[0]?.n).toBe(2);

  // A protected match the Admin cannot see: told it exists, never who, and cannot confirm.
  const minor = await person(owner, { ageCategory: 'KNOWN_MINOR' });
  const minorFamily = minor.name.split(' ')[1] ?? '';
  await page.goto('/workforce/new');
  await page.getByLabel('Legal given name(s) (required)').fill('Amina');
  await page.getByLabel('Legal family name (optional)').fill(minorFamily);
  await page.getByLabel('Employee ID (required)').fill(await nextEmployeeId());
  await page.getByRole('radio', { name: /Known adult/ }).check();
  await page.getByRole('button', { name: 'Add person' }).click();
  await expect(
    page.getByText('A possible match exists that you cannot see.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add as a different person' })).toHaveCount(0);
  await expect(page.getByText(minor.id)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------
test('A1–A3, A20: one engagement, assignments in two programs and positions; directory filter', async ({
  page,
}) => {
  const subject = await person(owner);
  await open(page, admin, `/workforce/people/${subject.id}`);
  await page.getByRole('button', { name: 'Add engagement' }).click();
  const add = dialog(page, 'Add engagement');
  await add.getByLabel('Kind (required)').selectOption('EMPLOYMENT');
  await add.getByLabel('Employment category (optional)').selectOption('PART_TIME');
  await add.getByLabel('Start date (required)').fill(past);
  await expect(
    add.getByText('Dates use the America/Toronto calendar. End dates are inclusive.'),
  ).toBeVisible();
  await add.getByRole('button', { name: 'Add engagement' }).click();
  await expect(page.getByText('Employment added.')).toBeVisible();
  // A20: the sole legal employer is used by default (no picker).
  await expect(page.getByText('Institute of Knowledge Foundation')).toBeVisible();

  for (const [program, position] of [
    [programA, teacher],
    [programB, helper],
  ] as const) {
    await page.getByRole('button', { name: 'Add assignment to Employment engagement' }).click();
    const a = dialog(page, 'Add assignment');
    await a.getByLabel('Program (required)').selectOption(program.id);
    await a.getByLabel('Position (required)').selectOption(position.id);
    await a.getByLabel('Start date (required)').fill(past);
    await a.getByRole('button', { name: 'Add assignment' }).click();
    await expect(page.getByText('Assignment added.')).toBeVisible();
  }
  const grouped = page.getByRole('region', { name: 'Program assignments' });
  await expect(grouped.getByRole('heading', { name: programA.name })).toBeVisible();
  await expect(grouped.getByRole('heading', { name: programB.name })).toBeVisible();

  // The directory lists the person once, with both program/position relationships.
  await page.goto(
    `/workforce?programId=${programA.id}&q=${encodeURIComponent(subject.name.split(' ')[1] ?? '')}`,
  );
  const row = page.getByRole('row', { name: new RegExp(subject.name) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(`${programA.name} · ${teacher.title}`);
  await expect(row).toContainText(`${programB.name} · ${helper.title}`);
  await page.goto(`/workforce?programId=${programB.id}`);
  await expect(page.getByRole('link', { name: subject.name })).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('A4–A6: volunteer alongside employment, supply pool, and a confirmed same-kind overlap', async ({
  page,
}) => {
  const subject = await person(owner);
  await api(admin, 'POST', `/people/${subject.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: past,
  });
  await open(page, admin, `/workforce/people/${subject.id}`);
  // A4: a volunteer engagement at the same time is not a warning.
  await page.getByRole('button', { name: 'Add engagement' }).click();
  let add = dialog(page, 'Add engagement');
  await add.getByLabel('Kind (required)').selectOption('VOLUNTEER');
  await expect(add.getByLabel('Employment category (optional)')).toHaveCount(0);
  await add.getByLabel('Start date (required)').fill(past);
  await add.getByRole('button', { name: 'Add engagement' }).click();
  await expect(page.getByText('Volunteer added.')).toBeVisible();

  // A5: supply-pool work under a temporary paid engagement.
  await page.getByRole('button', { name: 'Add engagement' }).click();
  add = dialog(page, 'Add engagement');
  await add.getByLabel('Kind (required)').selectOption('TEMPORARY_PAID');
  await add.getByLabel('Start date (required)').fill(today);
  await add.getByRole('button', { name: 'Add engagement' }).click();
  await expect(page.getByText('Temporary paid added.')).toBeVisible();
  await page.getByRole('button', { name: 'Add assignment to Temporary paid engagement' }).click();
  const a = dialog(page, 'Add assignment');
  await a.getByLabel('Program (required)').selectOption(programA.id);
  await a.getByLabel('Position (required)').selectOption(teacher.id);
  await a.getByLabel('Assignment kind (required)').selectOption('SUPPLY_POOL');
  await a.getByRole('button', { name: 'Add assignment' }).click();
  await expect(page.getByText('Assignment added.')).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Program assignments' }).getByText('Supply pool'),
  ).toBeVisible();

  // A6: a second, overlapping employment needs a justification; the data is kept.
  await page.getByRole('button', { name: 'Add engagement' }).click();
  add = dialog(page, 'Add engagement');
  await add.getByLabel('Kind (required)').selectOption('EMPLOYMENT');
  await add.getByLabel('Start date (required)').fill(today);
  await add.getByRole('button', { name: 'Add engagement' }).click();
  await expect(add.getByText('This overlaps another engagement of the same kind')).toBeVisible();
  await expect(add.getByLabel('Start date (required)')).toHaveValue(today);
  await add.getByRole('button', { name: 'Confirm and save' }).click();
  await expect(add.getByText('Enter a justification.')).toBeVisible();
  await add
    .getByLabel('Concurrent engagement justification (required)')
    .fill('Two contracts during a handover (synthetic)');
  await add.getByRole('button', { name: 'Confirm and save' }).click();
  await expect(page.getByText('Employment added.')).toBeVisible();
  const rows = await db().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM engagements WHERE person_id = $1 AND kind = 'EMPLOYMENT'",
    [subject.id],
  );
  expect(rows.rows[0]?.n).toBe(2);
});

// ---------------------------------------------------------------------------------------
test('A7: an unlinked volunteer with an assignment; directory account filter', async ({ page }) => {
  const volunteer = await person(owner);
  const e = await api<{ id: string }>(admin, 'POST', `/people/${volunteer.id}/engagements`, {
    kind: 'VOLUNTEER',
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: helper.id,
    programId: programB.id,
    startDate: past,
  });
  await open(page, admin, `/workforce/people/${volunteer.id}`);
  await expect(
    page.getByRole('region', { name: 'Linked account' }).getByText('No account linked.'),
  ).toBeVisible();
  await expect(page.getByText('No legal employer', { exact: false })).toHaveCount(0);
  await page.goto(
    `/workforce?hasAccount=false&q=${encodeURIComponent(volunteer.name.split(' ')[1] ?? '')}`,
  );
  await expect(page.getByRole('link', { name: volunteer.name })).toBeVisible();
  await page.goto(
    `/workforce?hasAccount=true&q=${encodeURIComponent(volunteer.name.split(' ')[1] ?? '')}`,
  );
  await expect(page.getByText('No one matches these filters')).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('end, cancel and transfer: distinct workflows with the API rules', async ({ page }) => {
  const subject = await person(owner);
  const e = await api<{ id: string }>(admin, 'POST', `/people/${subject.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: teacher.id,
    programId: programA.id,
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: helper.id,
    programId: programA.id,
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: helper.id,
    programId: programB.id,
    startDate: addDays(today, 30),
  });
  await open(page, admin, `/workforce/people/${subject.id}`);

  // Transfer: a program change.
  await page
    .getByRole('button', { name: `Correct or transfer ${programA.name} ${teacher.title}` })
    .click();
  let d = dialog(page, 'Correct or transfer assignment');
  await d.getByLabel('Program (required)').selectOption(programB.id);
  await expect(d.getByText('Changing the program transfers the assignment.')).toBeVisible();
  await d.getByLabel('Reason (required)').fill('Moved to the weekend program (synthetic)');
  await d.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Assignment transferred.')).toBeVisible();

  // End an assignment.
  await page.getByRole('button', { name: `End ${programA.name} ${helper.title}` }).click();
  d = dialog(page, 'End assignment');
  await d.getByLabel('Last day (required)').fill(today);
  await d.getByLabel('Why it ends (required)').selectOption('COMPLETED');
  await d.getByLabel('Reason (required)').fill('Term finished (synthetic)');
  await d.getByRole('button', { name: 'End' }).click();
  await expect(page.getByText('Assignment ended.')).toBeVisible();

  // Ending the engagement before the upcoming assignment starts is refused, nothing cancelled.
  await page.getByRole('button', { name: 'End Employment engagement' }).click();
  d = dialog(page, 'End engagement');
  await d.getByLabel('Last day (required)').fill(addDays(today, 5));
  await d.getByLabel('Why it ends (required)').selectOption('RESIGNED');
  await d.getByLabel('Reason (required)').fill('Resigned (synthetic)');
  await d.getByRole('button', { name: 'End' }).click();
  await expect(d.getByText('This change was not saved')).toBeVisible();
  await d.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Cancel the upcoming assignment (entered in error), then end the engagement: cascade.
  await page.getByRole('button', { name: `Cancel ${programB.name} ${helper.title}` }).click();
  d = dialog(page, 'Cancel assignment');
  await d.getByLabel('Reason (required)').fill('Entered in error (synthetic)');
  await d.getByRole('button', { name: 'Cancel record' }).click();
  await expect(page.getByText('Assignment cancelled.')).toBeVisible();
  await page.getByRole('button', { name: 'End Employment engagement' }).click();
  d = dialog(page, 'End engagement');
  await d.getByLabel('Last day (required)').fill(addDays(today, 5));
  await d.getByLabel('Why it ends (required)').selectOption('RESIGNED');
  await d.getByLabel('Reason (required)').fill('Resigned (synthetic)');
  await d.getByRole('button', { name: 'End' }).click();
  await expect(
    page.getByText(/Engagement ended\. 1 assignment ended on the same day\./),
  ).toBeVisible();

  // An engagement with a started assignment cannot be cancelled.
  await page.getByRole('button', { name: 'Cancel Employment engagement' }).click();
  d = dialog(page, 'Cancel engagement');
  await d.getByLabel('Reason (required)').fill('Try (synthetic)');
  await d.getByRole('button', { name: 'Cancel record' }).click();
  await expect(d.getByText('This change was not saved')).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('a stale edit is not saved and offers the latest record', async ({ page }) => {
  const subject = await person(owner);
  await open(page, admin, `/workforce/people/${subject.id}`);
  await page.getByRole('button', { name: 'Edit names' }).click();
  const d = dialog(page, 'Edit names');
  await d.getByLabel('Preferred name (optional)').fill('Mina');
  // Another administrator saves first.
  await api(owner, 'PATCH', `/people/${subject.id}`, { version: 1, preferredName: 'Ami' });
  await d.getByRole('button', { name: 'Save names' }).click();
  await expect(d.getByText('This change was not saved')).toBeVisible();
  await expect(d.getByLabel('Preferred name (optional)')).toHaveValue('Mina');
  await d.getByRole('button', { name: 'Load the latest record' }).click();
  await expect(
    page.getByRole('region', { name: 'Identity' }).getByText('Ami', { exact: true }),
  ).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('protected details: hidden by default, audited reveal, concealed again; no access without permission', async ({
  page,
}) => {
  const subject = await person(owner);
  await api(owner, 'POST', `/people/${subject.id}/emergency-contacts`, {
    name: 'Synthetic Contact',
    relationship: 'Sibling',
    phone: '+16135550188',
  });
  await open(page, hr, `/workforce/people/${subject.id}`);
  const section = page.getByRole('region', { name: 'Protected personal details' });
  await expect(section.getByText('Synthetic Contact')).toHaveCount(0);
  const before = await db().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM audit_events WHERE action = 'workforce.person.protected_viewed' AND subject_id = $1",
    [subject.id],
  );
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await expect(section.getByText('Synthetic Contact')).toBeVisible();
  const after = await db().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM audit_events WHERE action = 'workforce.person.protected_viewed' AND subject_id = $1",
    [subject.id],
  );
  expect(after.rows[0]?.n).toBe((before.rows[0]?.n ?? 0) + 1);
  // Nothing protected in the URL, title or storage.
  expect(page.url()).not.toContain('Synthetic');
  expect(await page.title()).not.toContain('Synthetic Contact');
  const storage = await page.evaluate(
    () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
  );
  expect(storage).not.toContain('Synthetic Contact');
  await section.getByRole('button', { name: 'Hide protected details' }).click();
  await expect(section.getByText('Synthetic Contact')).toHaveCount(0);

  // An Admin without read_protected sees no section, and the API refuses.
  await open(page, admin, `/workforce/people/${subject.id}`);
  await expect(page.getByRole('heading', { name: 'Protected personal details' })).toHaveCount(0);
  expect(
    (await apiAs(admin.session, 'GET', `/people/${subject.id}/protected-details`)).status,
  ).toBe(403);
});

// ---------------------------------------------------------------------------------------
test('A12: minors and unknown-age people are hidden from an Admin; safeguarding sees them', async ({
  page,
}) => {
  const minor = await person(owner, { ageCategory: 'KNOWN_MINOR' });
  const unknown = await person(owner, { ageCategory: 'UNKNOWN' });
  await open(page, admin, `/workforce?q=${encodeURIComponent(minor.name.split(' ')[1] ?? '')}`);
  await expect(page.getByText('No one matches these filters')).toBeVisible();
  for (const p of [minor, unknown]) {
    await page.goto(`/workforce/people/${p.id}`);
    await expect(page.getByText('This person is not available')).toBeVisible();
    await expect(page.getByText(p.name)).toHaveCount(0);
  }
  await open(page, safeguarding, `/workforce/people/${minor.id}`);
  await expect(page.getByRole('heading', { level: 1, name: minor.name })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Identity' }).getByText('Known minor'),
  ).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('A8: link through a suggestion, My Record, deactivation warning and unlink', async ({
  page,
}) => {
  const email = `linked.${tag()
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()}@example.test`;
  const employee = await createAccount(['EMPLOYEE'], {
    displayName: 'Synthetic Linked Employee',
    email,
  });
  const subject = await person(owner, { workEmail: email.toUpperCase() });
  const e = await api<{ id: string }>(admin, 'POST', `/people/${subject.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: teacher.id,
    programId: programA.id,
    startDate: past,
  });

  // B13-1: an ordinary Administrator is not offered linking (the API refuses it too); the HR
  // Officer (ADMIN + organization-wide workforce.read_protected) links.
  await open(page, admin, `/workforce/people/${subject.id}`);
  await expect(page.getByRole('heading', { name: 'Linked account' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Link account' })).toHaveCount(0);
  await open(page, hr, `/workforce/people/${subject.id}`);
  await page.getByRole('button', { name: 'Link account' }).click();
  const d = dialog(page, /Link an account/);
  await expect(d.getByText('Work email matches')).toBeVisible();
  await d.getByRole('radio', { name: /Synthetic Linked Employee/ }).check();
  await d.getByLabel('Reason (required)').fill('Identity confirmed in person (synthetic)');
  await d.getByRole('button', { name: 'Link account' }).click();
  await expect(
    page.getByText('Synthetic Linked Employee is now linked to this person.'),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: 'Linked account' })
      .getByRole('link', { name: 'Synthetic Linked Employee' }),
  ).toBeVisible();

  // The Employee sees their own record and assignments, read-only.
  const session = await loginViaApi(employee);
  const employeePage = await page.context().browser()!.newPage();
  await useSession(employeePage, session.cookie.replace(/^iok_session=/, ''));
  await employeePage.goto('/my-record');
  await expect(employeePage.getByRole('heading', { level: 1, name: 'My record' })).toBeVisible();
  await expect(employeePage.getByText(subject.name).first()).toBeVisible();
  await expect(employeePage.getByText(`${programA.name} · ${teacher.title}`)).toBeVisible();
  await expect(employeePage.getByRole('button', { name: /Edit|Save/ })).toHaveCount(0);
  await employeePage.getByRole('button', { name: 'Show personal details' }).click();
  await expect(employeePage.getByText('Date of birth')).toBeVisible();
  // SELF stays on /me/*: the profile route is not opened to the Employee.
  expect((await apiAs(session, 'GET', `/people/${subject.id}`)).status).toBe(404);

  // Unlink: the account keeps working; My Record says nothing is linked.
  await page.getByRole('button', { name: 'Unlink account' }).click();
  const u = dialog(page, /Unlink/);
  await expect(u.getByText('it is not deactivated', { exact: false })).toBeVisible();
  await u.getByLabel('Reason (required)').fill('Linked in error (synthetic)');
  await u.getByRole('button', { name: 'Unlink account' }).click();
  await expect(page.getByText('Account unlinked. The account itself is unchanged.')).toBeVisible();
  await employeePage.reload();
  await expect(
    employeePage.getByText('No personnel record is currently linked to your account.'),
  ).toBeVisible();
  await employeePage.close();
});

// ---------------------------------------------------------------------------------------
test('B13-7/B13-8: recovering a linked account asks how identity was verified; Admins are not offered it', async ({
  page,
}) => {
  const account = await createAccount(['EMPLOYEE'], { displayName: 'Synthetic Recovery Holder' });
  const subject = await person(owner);
  const user = await api<{ version: number }>(owner, 'GET', `/users/${account.id}`);
  await api(hr, 'POST', `/people/${subject.id}/account-link`, {
    userId: account.id,
    personVersion: 1,
    userVersion: user.version,
    reason: 'Fixture link (synthetic)',
  });
  // An ordinary Administrator is not offered recovery of a linked account (B13-6).
  await open(page, admin, `/users/${account.id}`);
  await expect(page.getByRole('heading', { level: 1, name: account.displayName })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset password' })).toHaveCount(0);
  // The HR Officer must record how the holder's identity was verified first (B13-7).
  await open(page, hr, `/users/${account.id}`);
  await page.getByRole('button', { name: 'Reset password' }).click();
  const d = page.getByRole('dialog', { name: /Reset the password/ });
  const method = d.getByLabel('How did you verify the account holder’s identity?');
  await expect(method).toBeVisible();
  await d.getByLabel('Reason').fill('Verified in person (synthetic)');
  await d.getByRole('button', { name: 'Create reset link' }).click();
  await expect(d.getByText('Choose how you verified the account holder’s identity.')).toBeVisible();
  await method.selectOption('IN_PERSON');
  await d.getByRole('button', { name: 'Create reset link' }).click();
  await expect(page.getByRole('dialog', { name: 'Password reset link created' })).toBeVisible();
  const event = await db().query<{ details: { identityVerification?: string } }>(
    `SELECT details FROM audit_events WHERE action = 'identity.password_reset.issued'
       AND subject_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
    [account.id],
  );
  expect(event.rows[0]?.details.identityVerification).toBe('IN_PERSON');
});

// ---------------------------------------------------------------------------------------
test('deactivation needs a reason, warns about a linked account, and reactivation works', async ({
  page,
}) => {
  const account = await createAccount(['EMPLOYEE'], { displayName: 'Synthetic Warned Account' });
  const subject = await person(owner);
  const user = await api<{ version: number }>(owner, 'GET', `/users/${account.id}`);
  await api(owner, 'POST', `/people/${subject.id}/account-link`, {
    userId: account.id,
    personVersion: 1,
    userVersion: user.version,
    reason: 'Fixture link (synthetic)',
  });
  await open(page, admin, `/workforce/people/${subject.id}`);
  await page.getByRole('button', { name: 'Deactivate' }).click();
  const d = page.getByRole('dialog', { name: /Deactivate/ });
  await d.getByRole('button', { name: 'Deactivate' }).click();
  await expect(d.getByText('Enter a reason.')).toBeVisible();
  await d.getByLabel('Reason').fill('Left IOK (synthetic)');
  await d.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByText(/linked account is still active and was not changed/)).toBeVisible();
  const status = await db().query<{ status: string }>('SELECT status FROM users WHERE id = $1', [
    account.id,
  ]);
  expect(status.rows[0]?.status).toBe('ACTIVE');
  await page.getByRole('button', { name: 'Reactivate' }).click();
  const r = page.getByRole('dialog', { name: /Reactivate/ });
  await r.getByLabel('Reason').fill('Returned (synthetic)');
  await r.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText('Person reactivated.')).toBeVisible();
});

// ---------------------------------------------------------------------------------------
test('assignment list filters by program and phase; loading errors offer retry', async ({
  page,
}) => {
  const subject = await person(owner);
  const e = await api<{ id: string }>(admin, 'POST', `/people/${subject.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: teacher.id,
    programId: programA.id,
    startDate: addDays(today, 10),
  });
  await open(page, admin, `/workforce/assignments?programId=${programA.id}&phase=upcoming`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Engagements & assignments' }),
  ).toBeVisible();
  const row = page.getByRole('row', { name: new RegExp(subject.name) });
  await expect(row).toContainText('Upcoming');
  await row.getByRole('link', { name: subject.name }).click();
  await expect(page.getByRole('heading', { level: 1, name: subject.name })).toBeVisible();

  // A 503 from the list is shown with Try again, which recovers.
  let fail = true;
  await page.route('**/api/v1/assignments?*', async (route) => {
    if (fail) {
      fail = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          type: 'x',
          title: 'Unavailable',
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'The service is temporarily unavailable.',
          correlationId: 'c',
        }),
      });
      return;
    }
    await route.continue();
  });
  await page.goto('/workforce/assignments');
  // The client retries a GET once on 503; the second attempt here succeeds.
  await expect(
    page.getByRole('heading', { level: 1, name: 'Engagements & assignments' }),
  ).toBeVisible();
  await page.unroute('**/api/v1/assignments?*');
  await page.route('**/api/v1/people?*', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'x',
        title: 'Unavailable',
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        detail: 'The service is temporarily unavailable.',
        correlationId: 'c',
      }),
    }),
  );
  await page.goto('/workforce');
  await expect(appAlert(page)).toContainText('The service is temporarily unavailable.');
  await page.unroute('**/api/v1/people?*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(appAlert(page)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------
test('accessibility: workforce pages and dialogs (desktop, tablet, mobile, 320 px)', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const subject = await person(owner);
  const e = await api<{ id: string }>(admin, 'POST', `/people/${subject.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: past,
  });
  await api(admin, 'POST', `/engagements/${e.id}/assignments`, {
    positionId: teacher.id,
    programId: programA.id,
    startDate: past,
  });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
    { width: 320, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    for (const path of [
      '/workforce',
      '/workforce/new',
      `/workforce/people/${subject.id}`,
      '/workforce/assignments',
      '/my-record',
    ]) {
      await open(page, hr, path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await axe(page);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow, `${path} at ${viewport.width}px`).toBe(false);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, hr, `/workforce/people/${subject.id}`);
  for (const [button, name] of [
    ['Add engagement', 'Add engagement'],
    ['Add assignment to Employment engagement', 'Add assignment'],
    ['End Employment engagement', 'End engagement'],
    ['Link account', /Link an account/],
    ['Edit names', 'Edit names'],
  ] as const) {
    await page.getByRole('button', { name: button }).click();
    const d = dialog(page, name);
    await expect(d).toBeVisible();
    await axe(page);
    await page.keyboard.press('Escape');
    await expect(d).toHaveCount(0);
  }
  // Protected section revealed.
  await page.getByRole('button', { name: 'Show protected details' }).click();
  await expect(page.getByRole('button', { name: 'Hide protected details' })).toBeVisible();
  await axe(page);
});

// ---------------------------------------------------------------------------------------
test('keyboard: open a dialog with the keyboard, focus stays inside, Escape returns focus', async ({
  page,
}) => {
  const subject = await person(owner);
  await open(page, admin, `/workforce/people/${subject.id}`);
  const opener = page.getByRole('button', { name: 'Add engagement' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const d = dialog(page, 'Add engagement');
  await expect(d).toBeVisible();
  // Focus starts inside the dialog and Tab stays there (the native modal makes the page inert).
  await expect(d.locator(':focus')).toHaveCount(1);
  for (let i = 0; i < 8; i += 1) await page.keyboard.press('Tab');
  await expect(d.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(d).toHaveCount(0);
  await expect(opener).toBeFocused();
});

// ---------------------------------------------------------------------------------------
// Protected details: a response still in flight can never re-display hidden data.
// ---------------------------------------------------------------------------------------

/**
 * Hold the next matching request in the browser until released, so a test can act while it is
 * in flight. `delivered` settles once the held request has been passed on (or was aborted).
 */
async function holdNext(page: Page, pattern: string) {
  let release!: () => void;
  let started!: () => void;
  let delivered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inFlight = new Promise<void>((resolve) => (started = resolve));
  const done = new Promise<void>((resolve) => (delivered = resolve));
  await page.route(
    pattern,
    async (route) => {
      started();
      await gate;
      // The page may have aborted the request meanwhile; passing it on then fails harmlessly.
      await route.continue().catch(() => undefined);
      delivered();
    },
    { times: 1 },
  );
  return { inFlight, release, done };
}

/** Let any late response settle before asserting that nothing re-appeared. */
async function settle(page: Page, held: { release: () => void; done: Promise<void> }) {
  held.release();
  await held.done;
  await page.waitForTimeout(500);
}

test('protected details: hiding during a request discards the late response (profile)', async ({
  page,
}) => {
  const subject = await person(owner);
  await api(owner, 'POST', `/people/${subject.id}/emergency-contacts`, {
    name: 'Late Response Contact',
    phone: '+16135550133',
  });
  await open(page, hr, `/workforce/people/${subject.id}`);
  const section = page.getByRole('region', { name: 'Protected personal details' });

  // 1. Hidden while the first reveal is still in flight.
  let held = await holdNext(page, '**/api/v1/people/*/protected-details');
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await held.inFlight;
  await section.getByRole('button', { name: 'Hide protected details' }).click();
  await settle(page, held);
  await expect(section.getByText('Late Response Contact')).toHaveCount(0);
  await expect(section.getByText('Hidden. Show them only when you need them.')).toBeVisible();

  // 2. Hidden while the re-read after an edit is in flight.
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await expect(section.getByText('Late Response Contact')).toBeVisible();
  await section.getByRole('button', { name: 'Add emergency contact' }).click();
  const d = dialog(page, 'Add an emergency contact');
  await d.getByLabel('Name (required)').fill('Second Synthetic Contact');
  await d.getByLabel('Phone (required)').fill('+16135550134');
  held = await holdNext(page, '**/api/v1/people/*/protected-details');
  await d.getByRole('button', { name: 'Add contact' }).click();
  await held.inFlight;
  await section.getByRole('button', { name: 'Hide protected details' }).click();
  await expect(section.getByText('Late Response Contact')).toHaveCount(0);
  await settle(page, held);
  for (const text of ['Late Response Contact', 'Second Synthetic Contact']) {
    await expect(section.getByText(text)).toHaveCount(0);
  }
  await expect(section.getByText('Hidden. Show them only when you need them.')).toBeVisible();

  // 3. Another Person opened (client-side navigation) while a reveal is in flight.
  const other = await person(owner);
  held = await holdNext(page, '**/api/v1/people/*/protected-details');
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await held.inFlight;
  await page.getByRole('link', { name: 'Workforce directory' }).first().click();
  await page.getByLabel('Search').fill(other.name.split(' ')[1] ?? '');
  await page.getByRole('link', { name: other.name }).click();
  await expect(page.getByRole('heading', { level: 1, name: other.name })).toBeVisible();
  await settle(page, held);
  const otherSection = page.getByRole('region', { name: 'Protected personal details' });
  await expect(otherSection.getByText('Late Response Contact')).toHaveCount(0);
  await expect(otherSection.getByText('Hidden. Show them only when you need them.')).toBeVisible();
});

test('protected details: My record hides reliably, including during a request', async ({
  page,
}) => {
  const email = `self.${letters()}@example.test`;
  const employee = await createAccount(['EMPLOYEE'], {
    displayName: 'Synthetic Self Viewer',
    email,
  });
  const subject = await person(owner);
  await api(owner, 'POST', `/people/${subject.id}/emergency-contacts`, {
    name: 'Own Emergency Contact',
    phone: '+16135550135',
  });
  const user = await api<{ version: number }>(owner, 'GET', `/users/${employee.id}`);
  await api(owner, 'POST', `/people/${subject.id}/account-link`, {
    userId: employee.id,
    personVersion: 1,
    userVersion: user.version,
    reason: 'Fixture link (synthetic)',
  });
  const session = await loginViaApi(employee);
  await useSession(page, session.cookie.replace(/^iok_session=/, ''));
  await page.goto('/my-record');
  const section = page.getByRole('region', { name: 'My personal details' });

  // Shown, then hidden: the values are gone from the page.
  await section.getByRole('button', { name: 'Show personal details' }).click();
  await expect(section.getByText('Own Emergency Contact', { exact: false })).toBeVisible();
  await section.getByRole('button', { name: 'Hide personal details' }).click();
  await expect(section.getByText('Own Emergency Contact', { exact: false })).toHaveCount(0);

  // Hidden while the request is in flight: the late response is discarded.
  const held = await holdNext(page, '**/api/v1/me/person/protected-details');
  await section.getByRole('button', { name: 'Show personal details' }).click();
  await held.inFlight;
  await section.getByRole('button', { name: 'Hide personal details' }).click();
  await settle(page, held);
  await expect(section.getByText('Own Emergency Contact', { exact: false })).toHaveCount(0);
  await expect(section.getByText('Hidden.')).toBeVisible();
  const storage = await page.evaluate(
    () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
  );
  expect(storage).not.toContain('Own Emergency Contact');
});

test('protected details: a save completing after Hide never reopens the section', async ({
  page,
}) => {
  const subject = await person(owner);
  await api(owner, 'POST', `/people/${subject.id}/emergency-contacts`, {
    name: 'Before Save Contact',
    phone: '+16135550142',
  });
  await open(page, hr, `/workforce/people/${subject.id}`);
  const section = page.getByRole('region', { name: 'Protected personal details' });
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await expect(section.getByText('Before Save Contact')).toBeVisible();
  await section.getByRole('button', { name: 'Add emergency contact' }).click();
  const d = dialog(page, 'Add an emergency contact');
  await d.getByLabel('Name (required)').fill('Saved After Hide Contact');
  await d.getByLabel('Phone (required)').fill('+16135550143');

  // The save (the mutation itself) is held in flight.
  const save = await holdNext(page, '**/api/v1/people/*/emergency-contacts');
  await d.getByRole('button', { name: 'Add contact' }).click();
  await save.inFlight;
  const hide = section.getByRole('button', { name: 'Hide protected details' });
  // Through the UI the page behind the modal dialog is inert: Hide cannot be clicked mid-save.
  await expect(hide.click({ timeout: 1000 })).rejects.toThrow();
  await expect(d).toBeVisible();
  // Hide still reaching the section during the save (forced here) must stay final: the
  // completed save's background re-read must not fetch or reveal anything.
  let reads = 0;
  page.on('request', (r) => {
    if (r.method() === 'GET' && r.url().endsWith('/protected-details')) reads += 1;
  });
  await hide.evaluate((el) => (el as HTMLButtonElement).click());
  await expect(section.getByText('Before Save Contact')).toHaveCount(0);
  await settle(page, save);
  // Nothing was re-read or re-displayed (the save itself completed: see the Show below).
  expect(reads).toBe(0);
  for (const text of [
    'Before Save Contact',
    'Saved After Hide Contact',
    'Emergency contact added.',
  ]) {
    await expect(section.getByText(text)).toHaveCount(0);
  }
  await expect(section.getByText('Hidden. Show them only when you need them.')).toBeVisible();
  // Only an explicit Show reveals again (with the saved contact, and no stale notice).
  await section.getByRole('button', { name: 'Show protected details' }).click();
  await expect(section.getByText('Saved After Hide Contact')).toBeVisible();
  await expect(section.getByText('Emergency contact added.')).toHaveCount(0);
});
