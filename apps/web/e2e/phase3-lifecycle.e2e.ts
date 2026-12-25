import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  db,
  loginViaApi,
  signedInAccount,
  tag,
  nextEmployeeId,
} from './support/fixtures';
import {
  addDays,
  call,
  customRole,
  link,
  scopedAccount,
  type Signed,
  today,
} from './support/scoped-world';
import { duty, previewToken, publish } from './support/schedule-world';
import { useSession, settled } from './support/ui';

/**
 * Phase 3, Batch 3.8: one operational IOK scheduling lifecycle across every Phase 3 module,
 * through the real browser and the real API on a disposable database (brief §3, steps 1–20).
 * Nothing is mocked: every success and refusal comes from the API, and the final published
 * state is checked in the database, the API and the browser. Synthetic data only.
 *
 * World: IOK Foundation office, Islamic School, Weekend School, Masjid and Full-Time Hifdh;
 * Yasmin (School and Hifdh teacher, with an Employee account), Idris (Imam and office),
 * Sana (School supply teacher, linked to a self-involved scheduler), Omar (Weekend volunteer);
 * a School scheduler, a Hifdh scheduler and the Owner (organization-wide, overlap approver).
 */

interface Person {
  id: string;
  name: string;
  assignments: Record<string, string>;
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

const TZ = 'America/Toronto';
const localTime = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

/** The first Monday at least `days` from today (local calendar). */
function mondayAfter(days: number): string {
  let d = addDays(today, days);
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1);
  return d;
}

let owner: Signed;
let schoolManager: Signed;
let hifdhManager: Signed;
let selfManager: Signed;
let yasminAccount: Signed;
const programs: Record<
  'office' | 'school' | 'weekend' | 'masjid' | 'hifdh',
  { id: string; name: string }
> = {} as never;
const people: Record<'yasmin' | 'idris' | 'sana' | 'omar', Person> = {} as never;
const D = mondayAfter(150);

async function person(
  given: string,
  kind: 'EMPLOYMENT' | 'TEMPORARY_PAID' | 'VOLUNTEER',
  work: { key: string; program: string; position: string; supply?: boolean }[],
): Promise<Person> {
  const family = `Life${letters()}`;
  const created = await call<{ id: string }>(owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory: 'KNOWN_ADULT',
  });
  const engagement = await call<{ id: string }>(
    owner,
    'POST',
    `/people/${created.id}/engagements`,
    { kind, startDate: addDays(today, -120) },
  );
  const assignments: Record<string, string> = {};
  for (const x of work) {
    const a = await call<{ id: string }>(
      owner,
      'POST',
      `/engagements/${engagement.id}/assignments`,
      {
        positionId: x.position,
        programId: x.program,
        startDate: addDays(today, -90),
        ...(x.supply ? { kind: 'SUPPLY_POOL' } : {}),
      },
    );
    assignments[x.key] = a.id;
  }
  return { id: created.id, name: `${given} ${family}`, assignments };
}

const as = (p: Person, key: string): string => {
  const id = p.assignments[key];
  if (!id) throw new Error(`${p.name} has no ${key} assignment`);
  return id;
};

async function open(page: Page, who: Signed, path: string) {
  await page.context().clearCookies();
  await useSession(page, who.cookieValue);
  await page.goto(path);
}

async function axe(page: Page) {
  const results = await new AxeBuilder({ page: await settled(page) })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    results.violations.map(
      (v) =>
        `${v.id}: ${v.help} ${v.nodes.map((n) => `${n.target.join(' ')} ${n.failureSummary ?? ''}`).join(' | ')}`,
    ),
  ).toEqual([]);
}

async function choose(select: Locator, text: string | RegExp) {
  const value = await select
    .locator('option')
    .filter({ hasText: text })
    .first()
    .getAttribute('value');
  await select.selectOption(value ?? '');
}

/** Preview a program's range in the Publication Centre, acknowledge warnings, publish. */
async function publishInCentre(
  page: Page,
  who: Signed,
  programId: string,
  from: string,
  to: string,
  count: number,
) {
  await open(page, who, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(programId);
  await page.getByLabel('From').fill(from);
  await page.getByLabel('To').fill(to);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  const button = page.getByRole('button', {
    name: new RegExp(`^Publish ${count} change${count === 1 ? '' : 's'}`),
  });
  await expect(button).toBeVisible();
  // Warnings that this preview lists each need their own acknowledgement (never blocks).
  for (const box of await page.getByRole('checkbox').all()) {
    if (!(await box.isChecked())) await box.check();
  }
  await expect(button).toBeEnabled();
  await button.click();
  await expect(
    page.getByText(new RegExp(`${count} change${count === 1 ? ' was' : 's were'} published`)),
  ).toBeVisible();
}

const segments = async (personId: string, from: string, to: string) =>
  (
    await call<{
      items: {
        role: string;
        programId: string;
        occurrenceId: string;
        startAt: string;
        endAt: string;
        overlapAuthorizationIds: string[];
        coverSought: boolean;
      }[];
    }>(owner, 'GET', `/schedules/expected-segments?personId=${personId}&from=${from}&to=${to}`)
  ).items.map((x) => ({ ...x, from: localTime(x.startAt), to: localTime(x.endAt) }));

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(300_000);
  owner = await signedInAccount(['OWNER'], { displayName: `Life Owner ${tag()}` });
  for (const [key, name] of [
    ['office', 'Synthetic IOK Foundation Office'],
    ['school', 'Synthetic Islamic School'],
    ['weekend', 'Synthetic Weekend School'],
    ['masjid', 'Synthetic Masjid'],
    ['hifdh', 'Synthetic Full-Time Hifdh'],
  ] as const) {
    programs[key] = await call<{ id: string; name: string }>(
      owner,
      'POST',
      '/organization/programs',
      {
        name: `${name} ${tag()}`,
      },
    );
  }
  const position = async (title: string) =>
    (
      await call<{ id: string }>(owner, 'POST', '/organization/positions', {
        title: `${title} ${tag()}`,
      })
    ).id;
  const teacher = await position('Teacher');
  const imam = await position('Imam');
  const officer = await position('Office Coordinator');
  people.yasmin = await person('Yasmin', 'EMPLOYMENT', [
    { key: 'school', program: programs.school.id, position: teacher },
    { key: 'hifdh', program: programs.hifdh.id, position: teacher },
  ]);
  people.idris = await person('Idris', 'EMPLOYMENT', [
    { key: 'masjid', program: programs.masjid.id, position: imam },
    { key: 'office', program: programs.office.id, position: officer },
  ]);
  people.sana = await person('Sana', 'TEMPORARY_PAID', [
    { key: 'school', program: programs.school.id, position: teacher, supply: true },
  ]);
  people.omar = await person('Omar', 'VOLUNTEER', [
    { key: 'weekend', program: programs.weekend.id, position: teacher },
  ]);
  const manager = await customRole(
    'Lifecycle program scheduler',
    ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
    ['PROGRAM'],
  );
  schoolManager = await scopedAccount('School Scheduler', [
    { roleId: manager, scopeType: 'PROGRAM', scopeId: programs.school.id },
  ]);
  hifdhManager = await scopedAccount('Hifdh Scheduler', [
    { roleId: manager, scopeType: 'PROGRAM', scopeId: programs.hifdh.id },
  ]);
  // A School scheduler who is also the supply teacher (R6 self-involvement).
  selfManager = await scopedAccount(
    'Supply Scheduler',
    [{ roleId: manager, scopeType: 'PROGRAM', scopeId: programs.school.id }],
    people.sana.id,
  );
  const account = await createAccount(['EMPLOYEE'], { displayName: `Yasmin Account ${tag()}` });
  await link(account.id, people.yasmin.id);
  const session = await loginViaApi(account);
  yasminAccount = { account, session, cookieValue: session.cookie.replace(/^iok_session=/, '') };
});

test.afterAll(async () => {
  await closeDb();
});

test('Phase 3 lifecycle: templates to publication, coverage, overlaps, impact, awaiting queue and history', async ({
  page,
}) => {
  test.setTimeout(420_000);
  const label = `Grade 5 homeroom ${tag()}`;
  const lastMonday = addDays(D, 14);
  const school = programs.school.id;
  let dutyId = '';

  await test.step('1. eligible assignments: one Person, School and Hifdh assignments', async () => {
    await open(page, owner, `/workforce/people/${people.yasmin.id}`);
    await expect(page.getByText(programs.school.name).first()).toBeVisible();
    await expect(page.getByText(programs.hifdh.name).first()).toBeVisible();
  });

  await test.step('2–3. a recurring template is previewed, activated and seen on the calendar', async () => {
    await open(page, schoolManager, '/scheduling/templates');
    await page.getByRole('button', { name: 'New template' }).click();
    const form = page.getByRole('dialog', { name: 'New recurring template' });
    await choose(form.getByLabel('Program'), programs.school.name);
    await choose(form.getByLabel('Person and position'), people.yasmin.name);
    await form.getByRole('checkbox', { name: 'Monday' }).check();
    await form.getByLabel('First date').fill(D);
    await form.getByLabel('Last date (optional)').fill(lastMonday);
    await form.getByLabel('Start time').fill('08:30');
    await form.getByLabel('End time').fill('15:30');
    await form.getByLabel('Label (optional)').fill(label);
    await form.getByRole('button', { name: 'Save draft and preview' }).click();
    const preview = page.getByRole('dialog', { name: 'Check the dates, then activate' });
    await expect(
      preview.getByRole('table', { name: 'Dates the template will generate' }).getByRole('row'),
    ).toHaveCount(4); // header + 3 Mondays
    await preview.getByRole('button', { name: 'Activate template' }).click();
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: /3 draft duties created/ })
        .first(),
    ).toBeAttached();
    // Draft duties exist in the working view only.
    const working = await call<{
      items: { id: string; status: string; publishedRevision: number | null }[];
    }>(
      owner,
      'GET',
      `/schedules/occurrences?assignmentId=${as(people.yasmin, 'school')}&from=${D}&to=${lastMonday}`,
    );
    expect(working.items).toHaveLength(3);
    expect(working.items.every((o) => o.publishedRevision === null)).toBe(true);
    dutyId = working.items.find((o) => o)?.id ?? '';
    await open(page, schoolManager, `/scheduling/calendar?date=${D}`);
    await expect(page.getByRole('button', { name: new RegExp(label) }).first()).toBeVisible();
  });

  await test.step('15a, 6. an unapproved overlap blocks; the Owner approves it; publication needs the G7 token', async () => {
    // Hifdh (another program and scheduler) publishes 11:00–13:00 on the first Monday.
    await duty(
      hifdhManager,
      as(people.yasmin, 'hifdh'),
      D,
      '11:00',
      '13:00',
      `Hifdh revision ${tag()}`,
    );
    await publish(hifdhManager, programs.hifdh.id, D, D);
    // Publishing the School duties would create an unapproved overlap: blocked.
    const blocked = await call<{ code: string; publicationProblems: { code: string }[] }>(
      schoolManager,
      'POST',
      '/schedules/publications',
      {
        programId: school,
        from: D,
        to: lastMonday,
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
        previewToken: await previewToken(schoolManager, school, D, lastMonday),
      },
      { key: true, expected: [422] },
    );
    expect(blocked.publicationProblems.map((p) => p.code)).toContain('OVERLAP_UNAUTHORIZED');
    // The School scheduler sees only "busy" for the Hifdh side in Overlaps; the Owner approves.
    await open(page, owner, `/scheduling/overlaps?person=${people.yasmin.id}&from=${D}&to=${D}`);
    const item = page.getByRole('listitem').filter({ hasText: 'Not approved — blocks publishing' });
    await expect(item).toHaveCount(1);
    await item.getByRole('button', { name: 'Approve overlap' }).click();
    const dialog = page.getByRole('dialog', { name: 'Approve the overlap' });
    await dialog.getByLabel('Standing').check();
    await dialog
      .getByLabel('Why both duties are compatible (required)')
      .fill('Synthetic: the Hifdh revision is held in the homeroom.');
    await dialog.getByLabel('Reason (required)').fill('Synthetic approval');
    await dialog.getByRole('button', { name: 'Approve overlap' }).click();
    await expect(page.getByText(/Overlap approved/)).toBeVisible();
    // The School scheduler publishes the three duties in the Publication Centre (G7).
    await publishInCentre(page, schoolManager, school, D, lastMonday, 3);
    await axe(page);
  });

  await test.step('5. editing a published duty creates a pending revision; employees keep the published one', async () => {
    await open(page, schoolManager, `/scheduling/calendar?view=day&date=${D}&program=${school}`);
    await page
      .getByRole('button', { name: new RegExp(label) })
      .first()
      .click();
    const drawer = page.getByRole('dialog', { name: new RegExp(label) });
    await drawer.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit duty' });
    await edit.getByLabel('End time').fill('15:00');
    await edit.getByLabel('Reason for the change').fill('Synthetic early finish');
    await edit.getByRole('button', { name: 'Save pending change' }).click();
    await expect(drawer.getByText('Pending change', { exact: true }).first()).toBeVisible();
    const row = drawer
      .getByRole('table', { name: /Pending change/ })
      .getByRole('row', { name: /Time/ });
    await expect(row.getByRole('cell').nth(0)).toHaveText('08:30–15:30');
    await expect(row.getByRole('cell').nth(1)).toContainText('08:30–15:00');
    // 7 (before): Yasmin still sees the published 08:30–15:30.
    await open(page, yasminAccount, `/my-schedule?from=${D}&to=${D}`);
    await expect(page.getByText(/08:30–15:30/).first()).toBeVisible();
    await publishInCentre(page, schoolManager, school, D, D, 1);
  });

  await test.step('7. My Schedule shows both programs, published only', async () => {
    await open(page, yasminAccount, `/my-schedule?from=${D}&to=${D}`);
    await expect(page.getByText(/08:30–15:00/).first()).toBeVisible();
    await expect(page.getByText(/11:00–13:00/).first()).toBeVisible();
    await expect(page.getByText(programs.hifdh.name).first()).toBeVisible();
    await axe(page);
  });

  const before = await segments(people.yasmin.id, D, D);
  const plain = (xs: typeof before) => xs.map(({ coverSought: _c, ...x }) => x);
  await test.step('8–9. an EXPLORING request changes nothing for the holder; the picker classifies Sana', async () => {
    expect(before.filter((x) => x.programId === school).map((x) => [x.role, x.from, x.to])).toEqual(
      [['ORIGINAL', '08:30', '15:00']],
    );
    await open(page, schoolManager, `/scheduling/calendar?view=day&date=${D}&program=${school}`);
    await page
      .getByRole('button', { name: new RegExp(label) })
      .first()
      .click();
    const drawer = page.getByRole('dialog', { name: new RegExp(label) });
    await drawer.getByRole('button', { name: 'Request cover' }).click();
    const request = page.getByRole('dialog', { name: 'Request cover' });
    await request.getByLabel('Only part of the duty').check();
    await request.getByLabel('From').fill('08:30');
    await request.getByLabel('To').fill('11:00');
    await request.getByLabel('Reason (required)').selectOption('TRAINING');
    await request.getByRole('button', { name: 'Start exploring' }).click();
    await expect(drawer.getByText('Exploring cover')).toBeVisible();
    // SA91 with the Revision 3 `coverSought` flag (Batch 3.5): exploring changes no interval,
    // role or assignment of the holder's expected work; only the School segment is flagged.
    const exploring = await segments(people.yasmin.id, D, D);
    expect(plain(exploring)).toEqual(plain(before));
    expect(exploring.find((x) => x.programId === school)?.coverSought).toBe(true);
    await drawer.getByRole('button', { name: 'Propose a substitute' }).click();
    const picker = page.getByRole('dialog', { name: 'Propose a substitute' });
    await picker.getByLabel('From').fill('08:30');
    await picker.getByLabel('To').fill('10:00');
    const check = picker.getByRole('button', { name: 'Check candidates' });
    if (await check.isVisible()) await check.click();
    const row = picker.getByRole('listitem').filter({ hasText: people.sana.name });
    await expect(row.getByText('Eligible', { exact: true })).toBeVisible();
    await axe(page);
    await row.getByRole('radio').check();
    await picker.getByLabel('Pay arrangement (required)').selectOption('SEPARATELY_PAID');
    await picker.getByRole('button', { name: 'Propose' }).click();
    await expect(drawer.getByText('Proposed', { exact: true })).toBeVisible();
  });

  await test.step('10–11. release part of the duty, prepare Sana as draft cover and publish', async () => {
    const drawer = page.getByRole('dialog', { name: new RegExp(label) });
    await drawer.getByRole('button', { name: 'Release the holder' }).click();
    await page
      .getByRole('dialog', { name: 'Release the holder' })
      .getByRole('button', { name: 'Prepare release' })
      .click();
    await expect(drawer.getByText('Release not yet published')).toBeVisible();
    await drawer.getByRole('button', { name: 'Make draft' }).click();
    await page
      .getByRole('dialog', { name: 'Make it draft cover' })
      .getByRole('button', { name: 'Make draft' })
      .click();
    await expect(drawer.getByText('Draft — not confirmed')).toBeVisible();
    // Still unpublished: the holder's expected intervals are unchanged (R12.6).
    expect(plain(await segments(people.yasmin.id, D, D))).toEqual(plain(before));
    await publishInCentre(page, schoolManager, school, D, D, 2);
  });

  await test.step('12–13. expected work for holder and substitute; the uncovered interval', async () => {
    const holder = await segments(people.yasmin.id, D, D);
    // SA36 (r3): the holder works 11:00–15:00; 10:00–11:00 is an UNCOVERED segment.
    expect(
      holder
        .filter((x) => x.programId === school)
        .map((x) => [x.role, x.from, x.to])
        .sort((a, b) => (a[1] ?? '').localeCompare(b[1] ?? '')),
    ).toEqual([
      ['UNCOVERED', '10:00', '11:00'],
      ['ORIGINAL', '11:00', '15:00'],
    ]);
    // The authorized Hifdh overlap is carried on the Hifdh segment.
    const hifdh = holder.find((x) => x.programId === programs.hifdh.id);
    expect(hifdh?.overlapAuthorizationIds.length).toBe(1);
    const sub = await segments(people.sana.id, D, D);
    expect(sub.map((x) => [x.role, x.from, x.to])).toEqual([['COVERAGE', '08:30', '10:00']]);
    await open(page, schoolManager, `/scheduling/coverage?program=${school}&from=${D}&to=${D}`);
    const card = page
      .getByRole('listitem')
      .filter({ hasText: people.yasmin.name })
      .filter({ has: page.getByText(/Cover/) })
      .first();
    await expect(card.getByText('Confirmed', { exact: true })).toBeVisible();
    await expect(card.getByText('Uncovered:', { exact: true })).toBeVisible();
    await expect(card.getByText('10:00–11:00').first()).toBeVisible();
    await axe(page);
  });

  await test.step('14. notifications: Yasmin sees her duties and the cover in the bell and centre', async () => {
    const mine = await call<{ items: { kind: string; link: { from: string } | null }[] }>(
      yasminAccount,
      'GET',
      '/me/notifications?limit=50',
    );
    const kinds = mine.items.filter((n) => n.link?.from === D).map((n) => n.kind);
    expect(kinds).toContain('DUTY_PUBLISHED');
    expect(kinds).toContain('DUTY_CHANGED');
    expect(kinds).toContain('DUTY_COVERED');
    await open(page, yasminAccount, '/notifications');
    await expect(page.getByText('Your duty is covered').first()).toBeVisible();
    await page.getByRole('button', { name: /^Notifications/ }).click();
    const popover = page.getByRole('region', { name: 'Recent notifications' });
    await expect(popover).toBeVisible();
    await axe(page);
    await page.keyboard.press('Escape');
  });

  await test.step('18–19. self-prepared changes wait for another publisher; self-publication is refused', async () => {
    const tuesday = addDays(D, 1);
    await duty(
      selfManager,
      as(people.sana, 'school'),
      tuesday,
      '13:00',
      '14:00',
      `Own cover ${tag()}`,
    );
    const refused = await call<{ code: string; publicationProblems: { code: string }[] }>(
      selfManager,
      'POST',
      '/schedules/publications',
      {
        programId: school,
        from: tuesday,
        to: tuesday,
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS', 'SELF_PREPARED'],
        previewToken: await previewToken(selfManager, school, tuesday, tuesday),
      },
      { key: true, expected: [422] },
    );
    expect(refused.code).toBe('PUBLICATION_BLOCKED');
    expect(refused.publicationProblems.map((p) => p.code)).toContain('SELF_INVOLVED');
    await open(page, schoolManager, '/scheduling/publication');
    await expect(page.getByText(/Waiting for a different publisher/)).toBeVisible();
    await page
      .getByRole('button', { name: new RegExp(`^Review and publish: ${programs.school.name}`) })
      .first()
      .click();
    const button = page.getByRole('button', { name: /^Publish 1 change/ });
    await expect(button).toBeVisible();
    for (const box of await page.getByRole('checkbox').all()) {
      if (!(await box.isChecked())) await box.check();
    }
    await button.click();
    await expect(page.getByText(/1 change was published/)).toBeVisible();
  });

  await test.step('16. a workforce impact is resolved in the End assignment dialog', async () => {
    const saturday = addDays(D, 5);
    await duty(
      owner,
      as(people.omar, 'weekend'),
      saturday,
      '10:00',
      '12:00',
      `Weekend class ${tag()}`,
    );
    await publish(owner, programs.weekend.id, saturday, saturday);
    await open(page, owner, `/workforce/people/${people.omar.id}`);
    await page.getByRole('button', { name: new RegExp(`^End .*${programs.weekend.name}`) }).click();
    const dialog = page.getByRole('dialog', { name: 'End assignment' });
    await dialog.getByLabel('Last day (required)').fill(today);
    await dialog.getByLabel('Why it ends (required)').selectOption({ index: 1 });
    await dialog.getByLabel('Reason (required)').fill('Synthetic end of term');
    await dialog.getByRole('button', { name: 'End' }).click();
    await expect(
      dialog.getByRole('heading', { name: 'This change affects scheduled duties' }),
    ).toBeVisible();
    await dialog.getByLabel('Cancel them').check();
    await dialog.getByLabel(/will not see the in-app notice/).check();
    await dialog.getByRole('button', { name: 'End and resolve duties' }).click();
    await expect(page.getByText(/Assignment ended\. Affected duties were resolved/)).toBeVisible();
    const after = await call<{ items: { status: string; publishedRevision: number | null }[] }>(
      owner,
      'GET',
      `/schedules/occurrences?assignmentId=${as(people.omar, 'weekend')}&from=${saturday}&to=${saturday}`,
    );
    expect(after.items.map((o) => o.status)).toEqual(['CANCELLED']);
  });

  await test.step('15b. revoking the approval lists the affected published overlap', async () => {
    await open(
      page,
      owner,
      `/scheduling/overlaps?person=${people.yasmin.id}&from=${D}&to=${D}&view=PUBLISHED`,
    );
    const approval = page
      .getByRole('listitem')
      .filter({ hasText: 'Standing' })
      .filter({ hasText: 'Active' })
      .first();
    await approval.getByRole('button', { name: 'Revoke' }).click();
    const revoke = page.getByRole('dialog', { name: 'Revoke the overlap approval' });
    await expect(revoke.getByText(/Published overlaps it covers now/)).toBeVisible();
    await revoke.getByLabel('Reason (required)').fill('Synthetic: the Hifdh revision moved rooms');
    await revoke.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText(/1 published overlap is now unauthorized/)).toBeVisible();
  });

  await test.step('17, 20. history and the final published state agree in the database, API and browser', async () => {
    const revisions = await call<{ items: { revision: number; changeReason: string }[] }>(
      owner,
      'GET',
      `/schedules/occurrences/${dutyId}/revisions`,
    );
    expect(revisions.items.length).toBeGreaterThanOrEqual(3);
    const published = await call<{
      items: {
        localDate: string;
        localStartTime: string;
        localEndTime: string;
        programId: string;
      }[];
    }>(yasminAccount, 'GET', `/me/schedule?from=${D}&to=${lastMonday}`);
    // Three published School Mondays (the first now ends 15:00) and the Hifdh duty.
    expect(published.items.filter((x) => x.programId === school)).toHaveLength(3);
    expect(published.items.filter((x) => x.programId === programs.hifdh.id)).toHaveLength(1);
    const dbRows = await db().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM shift_occurrences
       WHERE assignment_id = $1 AND published_live AND published_revision IS NOT NULL`,
      [as(people.yasmin, 'school')],
    );
    expect(dbRows.rows[0]?.n).toBe(3);
    const violations = await db().query('SELECT invariant FROM schedule_invariant_violations');
    expect(violations.rows).toEqual([]);
    await open(page, yasminAccount, `/my-schedule?from=${D}&to=${lastMonday}`);
    await expect(page.getByText(new RegExp(label))).toHaveCount(3);
    await expect(page.getByText(/08:30–15:00/).first()).toBeVisible();
  });
});
