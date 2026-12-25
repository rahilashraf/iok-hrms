import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { closeDb, createAccount, db, loginViaApi, tag, nextEmployeeId } from './support/fixtures';
import {
  addDays,
  call,
  customRole,
  link,
  scopedAccount,
  type Signed,
  today,
} from './support/scoped-world';
import { buildScheduleWorld, duty, publish, type ScheduleWorld } from './support/schedule-world';
import { appAlert, useSession, settled } from './support/ui';

/**
 * Phase 3, Batch 3.7: Coverage Board, candidate picker, overlaps, workforce-impact resolution,
 * the awaiting-other-publisher queue, My Schedule and notifications, against the real API on a
 * disposable database. Every refusal and every filtered list comes from the API. Scenario
 * numbers refer to the Batch 3.7 brief §13 (BATCH-3.7-NOTES §6). Synthetic data only.
 */

let w: ScheduleWorld;
let paid: {
  P: Person;
  S1: Person;
  S2: Person;
  V: Person;
  K: Person;
};
let employeeH: Signed;
let offset = 40;
const nextDate = () => addDays(today, (offset += 2));

interface Person {
  id: string;
  name: string;
  assignments: Record<string, string>;
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

/** A Person with one engagement and assignments (paid or volunteer), through the API. */
async function person(
  given: string,
  kind: 'EMPLOYMENT' | 'TEMPORARY_PAID' | 'VOLUNTEER',
  work: { key: string; program: string; position: string; supply?: boolean }[],
): Promise<Person> {
  const family = `Cover${letters()}`;
  const created = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory: 'KNOWN_ADULT',
  });
  const engagement = await call<{ id: string }>(
    w.owner,
    'POST',
    `/people/${created.id}/engagements`,
    { kind, startDate: addDays(today, -120) },
  );
  const assignments: Record<string, string> = {};
  for (const x of work) {
    const a = await call<{ id: string }>(
      w.owner,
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

async function requirement(
  who: Signed,
  occurrenceId: string,
  releaseState: 'EXPLORING' | 'RELEASED',
): Promise<{ id: string; version: number }> {
  return call(
    who,
    'POST',
    `/schedules/occurrences/${occurrenceId}/coverage-requirements`,
    { reasonCategory: 'TRAINING', releaseState },
    { key: true },
  );
}

async function cover(
  who: Signed,
  requirementId: string,
  substituteAssignmentId: string,
  from: string,
  to: string,
): Promise<{ id: string; version: number }> {
  return call(
    who,
    'POST',
    `/schedules/coverage-requirements/${requirementId}/assignments`,
    {
      substituteAssignmentId,
      localStartTime: from,
      localEndTime: to,
      payArrangement: 'SEPARATELY_PAID',
    },
    { key: true },
  );
}

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildScheduleWorld();
  const school = w.programs.school.id;
  const masjid = w.programs.masjid.id;
  const teacher = w.positions.teacher;
  paid = {
    P: await person('Parveen', 'EMPLOYMENT', [
      { key: 'school', program: school, position: teacher },
    ]),
    S1: await person('Sami', 'TEMPORARY_PAID', [
      { key: 'school', program: school, position: teacher, supply: true },
    ]),
    S2: await person('Sara', 'TEMPORARY_PAID', [
      { key: 'school', program: school, position: teacher, supply: true },
    ]),
    V: await person('Vali', 'VOLUNTEER', [{ key: 'school', program: school, position: teacher }]),
    K: await person('Karim', 'TEMPORARY_PAID', [
      { key: 'school', program: school, position: teacher, supply: true },
      { key: 'masjid', program: masjid, position: w.positions.imam },
    ]),
  };
  // An Employee account linked to Huda (SELF schedules.read; signs in with a password).
  const account = await createAccount(['EMPLOYEE'], { displayName: `Huda Account ${tag()}` });
  await link(account.id, w.people.H.id);
  const session = await loginViaApi(account);
  employeeH = { account, session, cookieValue: session.cookie.replace(/^iok_session=/, '') };
});

test.afterAll(async () => {
  await closeDb();
});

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
        `${v.id}: ${v.help} ${v.nodes.map((n) => `${n.target.join(' ')} ${n.failureSummary ?? ''} ${n.html.slice(0, 120)}`).join(' | ')}`,
    ),
  ).toEqual([]);
}

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

const boardUrl = (program: string, date: string, extra = '') =>
  `/scheduling/coverage?program=${program}&from=${date}&to=${date}${extra}`;

/** One request card on the board, by its holder's name. */
const requestCard = (page: Page, name: string) =>
  page
    .getByRole('listitem')
    .filter({ hasText: name })
    .filter({ has: page.getByText(/Cover|No substitute yet/) })
    .first();

// ---------------------------------------------------------------------------------------
// Coverage Board
// ---------------------------------------------------------------------------------------

test('1–3, 5, 11–13: the board shows states, partial and multiple cover, hides pay without permission', async ({
  page,
}) => {
  const date = nextDate();
  const d = await duty(w.owner, as(paid.P, 'school'), date, '09:00', '12:00', `Board ${tag()}`);
  await publish(w.owner, w.programs.school.id, date, date);
  const q = await requirement(w.owner, d.id, 'RELEASED');
  await cover(w.owner, q.id, as(paid.S1, 'school'), '09:00', '10:00');
  await publish(w.owner, w.programs.school.id, date, date);
  await cover(w.owner, q.id, as(paid.S2, 'school'), '10:00', '11:00');

  // 1–2: an authorized program manager loads the board for the program and date.
  await open(page, w.schoolManager, boardUrl(w.programs.school.id, date));
  await expect(page.getByRole('heading', { name: 'Coverage Board' })).toBeVisible();
  const card = requestCard(page, paid.P.name);
  // 5, 11: released and published; 11:00–12:00 is uncovered (the draft is not cover yet).
  await expect(card.getByText('Released', { exact: true })).toBeVisible();
  await expect(card.getByText('Partly covered')).toBeVisible();
  await expect(card.getByText(/Uncovered:/)).toBeVisible();
  await expect(card.getByText('10:00–12:00').first()).toBeVisible();
  // 12: two substitutes, each with its own state; the draft is never "Confirmed".
  await expect(card.getByText(paid.S1.name)).toBeVisible();
  await expect(card.getByText(paid.S2.name)).toBeVisible();
  await expect(card.getByText('Confirmed', { exact: true })).toHaveCount(1);
  await expect(card.getByText('Draft — not confirmed')).toBeVisible();
  // 13: no pay arrangement without schedules.read_coverage_terms; the Owner sees it.
  await expect(card.getByText('Paid separately')).toHaveCount(0);
  await axe(page);
  await open(page, w.owner, boardUrl(w.programs.school.id, date));
  await expect(requestCard(page, paid.P.name).getByText('Paid separately').first()).toBeVisible();

  // 2: the state filter narrows to fully covered requests (none here).
  await open(page, w.schoolManager, boardUrl(w.programs.school.id, date, '&state=COVERED'));
  await expect(page.getByText('No cover requests')).toBeVisible();

  // 3: a program the manager cannot manage is not offered, and the API refuses it.
  await open(page, w.schoolManager, '/scheduling/coverage');
  const options = await page.getByLabel('Program').locator('option').allTextContents();
  expect(options).not.toContain(w.programs.masjid.name);
  await open(page, w.schoolManager, boardUrl(w.programs.masjid.id, date));
  await expect(appAlert(page)).toBeVisible();
  await expect(page.getByText(paid.P.name)).toHaveCount(0);
});

test('4, 6–9, 14: explore, pick a candidate, release, stage and publish; a draft is not confirmed', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  await duty(w.owner, as(paid.P, 'school'), date, '09:00', '12:00', `Explore ${tag()}`);
  // K is busy in the Masjid (another program) during the duty: published 10:00–11:00.
  await duty(w.owner, as(paid.K, 'masjid'), date, '10:00', '11:00', `Masjid ${tag()}`);
  await publish(w.owner, school, date, date);
  await publish(w.owner, w.programs.masjid.id, date, date);

  // 4: the duty drawer requests cover by exploring; the holder stays responsible.
  await open(page, w.schoolManager, `/scheduling/calendar?view=day&date=${date}&program=${school}`);
  await page
    .getByRole('button', { name: /Explore/ })
    .first()
    .click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('button', { name: 'Request cover' }).click();
  const request = page.getByRole('dialog', { name: 'Request cover' });
  await request.getByLabel('Reason (required)').selectOption('TRAINING');
  await request.getByRole('button', { name: 'Start exploring' }).click();
  await expect(drawer.getByText('Exploring cover')).toBeVisible();
  await expect(drawer.getByText(/holder is still responsible/).first()).toBeVisible();

  // 6–7: the picker classifies candidates; a volunteer cannot cover paid work.
  await drawer.getByRole('button', { name: 'Propose a substitute' }).click();
  const picker = page.getByRole('dialog', { name: 'Propose a substitute' });
  const row = (name: string) => picker.getByRole('listitem').filter({ hasText: name });
  await expect(row(paid.S1.name).getByText('Eligible', { exact: true })).toBeVisible();
  await expect(row(paid.V.name).getByText('Not eligible')).toBeVisible();
  await expect(row(paid.V.name).getByRole('radio')).toBeDisabled();
  // 14: K is busy elsewhere: a time range only, never the other program or duty.
  await expect(row(paid.K.name).getByText('Needs overlap approval')).toBeVisible();
  await expect(row(paid.K.name).getByText(/Busy elsewhere 10:00–11:00/)).toBeVisible();
  await expect(picker.getByText(w.programs.masjid.name)).toHaveCount(0);
  await expect(picker.getByText(/Masjid \w+/)).toHaveCount(0);
  await axe(page);
  await row(paid.S1.name).getByRole('radio').check();
  await picker.getByLabel('Pay arrangement (required)').selectOption('SEPARATELY_PAID');
  await picker.getByRole('button', { name: 'Propose' }).click();
  await expect(drawer.getByText('Proposed', { exact: true })).toBeVisible();

  // Release the holder: still not effective until published.
  await drawer.getByRole('button', { name: 'Release the holder' }).click();
  const release = page.getByRole('dialog', { name: 'Release the holder' });
  await release.getByRole('button', { name: 'Prepare release' }).click();
  await expect(drawer.getByText('Release not yet published')).toBeVisible();
  // 8: staged as draft — not confirmed.
  await drawer.getByRole('button', { name: 'Make draft' }).click();
  await page
    .getByRole('dialog', { name: 'Make it draft cover' })
    .getByRole('button', { name: 'Make draft' })
    .click();
  await expect(drawer.getByText('Draft — not confirmed')).toBeVisible();
  await expect(drawer.getByText('Confirmed', { exact: true })).toHaveCount(0);

  // 9: publishing (G7 token) confirms it; the board then shows it as confirmed.
  await publish(w.schoolManager, school, date, date);
  await open(page, w.schoolManager, boardUrl(school, date));
  const card = requestCard(page, paid.P.name);
  await expect(card.getByText('Confirmed', { exact: true })).toBeVisible();
  await expect(card.getByText('Released', { exact: true })).toBeVisible();
  await expect(card.getByText('Covered', { exact: true })).toBeVisible();
});

test('10: releasing confirmed cover is staged, then reopens the interval when published', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  const d = await duty(w.owner, as(paid.P, 'school'), date, '09:00', '12:00', `Reopen ${tag()}`);
  await publish(w.owner, school, date, date);
  const q = await requirement(w.owner, d.id, 'RELEASED');
  await cover(w.owner, q.id, as(paid.S1, 'school'), '09:00', '12:00');
  await publish(w.owner, school, date, date);

  await open(page, w.schoolManager, boardUrl(school, date));
  const card = requestCard(page, paid.P.name);
  await expect(card.getByText('Covered', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Release substitute' }).click();
  const dialog = page.getByRole('dialog', { name: 'Release the substitute' });
  await dialog.getByLabel('Reason (required)').selectOption('UNAVAILABLE');
  await dialog.getByRole('button', { name: 'Prepare release' }).click();
  await expect(page.getByText(/stays assigned until it is published/)).toBeVisible();
  await expect(card.getByText('Release pending')).toBeVisible();
  // "Review and publish" opens the Publication Centre on that program and day.
  await card.getByRole('link', { name: 'Review and publish' }).click();
  await expect(page.getByRole('heading', { name: 'Publication Centre' })).toBeVisible();
  await expect(page.getByText(/pending change/).first()).toBeVisible();
  await publish(w.schoolManager, school, date, date);
  await open(page, w.schoolManager, boardUrl(school, date));
  await expect(card.getByText('Uncovered', { exact: true })).toBeVisible();
  await expect(card.getByText('Substitute released')).toBeVisible();
  await expect(card.getByText('09:00–12:00').first()).toBeVisible();
});

test('33: an age-protected holder never appears on the board for a manager without read_minors', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  const d = await duty(w.owner, as(w.people.M, 'school'), date, '09:00', '10:00', `Minor ${tag()}`);
  await publish(w.owner, school, date, date);
  await requirement(w.owner, d.id, 'EXPLORING');
  await open(page, w.owner, boardUrl(school, date));
  await expect(page.getByText(w.people.M.name).first()).toBeVisible();
  await open(page, w.schoolManager, boardUrl(school, date));
  await expect(page.getByText('No cover requests')).toBeVisible();
  await expect(page.getByText(w.people.M.name)).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------
// Overlaps
// ---------------------------------------------------------------------------------------

test('15–18: unapproved overlaps block, approval works, revocation lists affected duties, self-approval is refused', async ({
  page,
}) => {
  const date = nextDate();
  // A fresh person in both programs (each Person may be linked to one account only).
  const T = await person('Yusuf', 'VOLUNTEER', [
    { key: 'school', program: w.programs.school.id, position: w.positions.teacher },
    { key: 'masjid', program: w.programs.masjid.id, position: w.positions.imam },
  ]);
  await duty(w.owner, as(T, 'school'), date, '09:00', '11:00', `Teach ${tag()}`);
  await duty(w.owner, as(T, 'masjid'), date, '10:00', '12:00', `Imam ${tag()}`);
  await publish(w.owner, w.programs.masjid.id, date, date);

  // 18: an approver linked to T (the subject) is refused by the API.
  const approverRole = await customRole(
    'Overlap approver',
    ['schedules.read', 'schedules.approve_overlap', 'workforce.read'],
    ['PROGRAM'],
  );
  const selfApprover = await scopedAccount(
    'Self Approver',
    [
      { roleId: approverRole, scopeType: 'PROGRAM', scopeId: w.programs.school.id },
      { roleId: approverRole, scopeType: 'PROGRAM', scopeId: w.programs.masjid.id },
    ],
    T.id,
  );
  const url = `/scheduling/overlaps?person=${T.id}&from=${date}&to=${date}&view=PUBLISHED`;
  // The school duty is still a draft: use the working view as the Owner.
  const working = `/scheduling/overlaps?person=${T.id}&from=${date}&to=${date}`;
  await open(page, selfApprover, url);
  await expect(page.getByRole('heading', { name: 'Overlaps', exact: true })).toBeVisible();

  // 15: the Owner sees it as not approved and blocking.
  await open(page, w.owner, working);
  const item = page.getByRole('listitem').filter({ hasText: 'Not approved — blocks publishing' });
  await expect(item).toHaveCount(1);
  await axe(page);

  // 18 (continued): T's own approval attempt is refused by the API (S10).
  const refused = await call<{ code: string }>(
    selfApprover,
    'POST',
    '/schedules/overlap-authorizations',
    {
      personId: T.id,
      assignmentAId: as(T, 'school'),
      assignmentBId: as(T, 'masjid'),
      kind: 'STANDING',
      compatibilityStatement: 'Synthetic',
      reason: 'Synthetic self approval',
    },
    { key: true, expected: [403] },
  );
  expect(refused.code).toBe('FORBIDDEN');

  // 16: the Owner approves it (standing).
  await item.getByRole('button', { name: 'Approve overlap' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve the overlap' });
  await dialog.getByLabel('Standing').check();
  await dialog
    .getByLabel('Why both duties are compatible (required)')
    .fill('Synthetic: same room.');
  await dialog.getByLabel('Reason (required)').fill('Synthetic approval');
  await dialog.getByRole('button', { name: 'Approve overlap' }).click();
  await expect(page.getByText(/Overlap approved/)).toBeVisible();
  await expect(page.locator('li').getByText('Approved', { exact: true }).first()).toBeVisible();
  await publish(w.owner, w.programs.school.id, date, date);

  // 17: revoking lists the published overlaps it covers, then the affected ones.
  await open(page, w.owner, url);
  const approval = page
    .getByRole('listitem')
    .filter({ hasText: 'Standing' })
    .filter({ hasText: 'Active' })
    .first();
  await approval.getByRole('button', { name: 'Revoke' }).click();
  const revoke = page.getByRole('dialog', { name: 'Revoke the overlap approval' });
  await expect(revoke.getByText(/Published overlaps it covers now/)).toBeVisible();
  await expect(revoke.getByText(/None that you can see/)).toHaveCount(0);
  await revoke.getByLabel('Reason (required)').fill('Synthetic revocation');
  await revoke.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText(/1 published overlap is now unauthorized/)).toBeVisible();
});

// ---------------------------------------------------------------------------------------
// Workforce impact
// ---------------------------------------------------------------------------------------

test('19–22: ending an assignment with published duties needs a resolution; a stale preview refreshes', async ({
  page,
}) => {
  const school = w.programs.school.id;
  const X = await person('Xena', 'VOLUNTEER', [
    { key: 'school', program: school, position: w.positions.teacher },
  ]);
  const first = nextDate();
  await duty(w.owner, as(X, 'school'), first, '09:00', '10:00', `Future ${tag()}`);
  await publish(w.owner, school, first, first);

  await open(page, w.owner, `/workforce/people/${X.id}`);
  await page.getByRole('button', { name: new RegExp(`^End .*${w.programs.school.name}`) }).click();
  const dialog = page.getByRole('dialog', { name: 'End assignment' });
  await dialog.getByLabel('Last day (required)').fill(today);
  await dialog.getByLabel('Why it ends (required)').selectOption({ index: 1 });
  await dialog.getByLabel('Reason (required)').fill('Synthetic end');
  await dialog.getByRole('button', { name: 'End' }).click();
  // 19: the impact preview appears with the choices this impact allows.
  await expect(
    dialog.getByRole('heading', { name: 'This change affects scheduled duties' }),
  ).toBeVisible();
  await expect(dialog.getByText('Duties nobody covers')).toBeVisible();
  await expect(dialog.getByText('Fully covered duties')).toHaveCount(0);

  // 21: another duty is published meanwhile; the stale token is refused and refreshed.
  const second = nextDate();
  await duty(w.owner, as(X, 'school'), second, '09:00', '10:00', `Later ${tag()}`);
  await publish(w.owner, school, second, second);
  await dialog.getByLabel('Cancel them').check();
  await dialog.getByLabel(/will not see the in-app notice/).check();
  await dialog.getByRole('button', { name: 'End and resolve duties' }).click();
  await expect(dialog.getByText(/changed since the preview/)).toBeVisible();
  // The choices were reset; choose again (22: the undeliverable acknowledgement too).
  await expect(dialog.getByLabel('Cancel them')).not.toBeChecked();
  await dialog.getByLabel('Cancel them').check();
  await dialog.getByLabel(/will not see the in-app notice/).check();
  await axe(page);
  // 20: the resolution completes.
  await dialog.getByRole('button', { name: 'End and resolve duties' }).click();
  await expect(page.getByText(/Assignment ended\. Affected duties were resolved/)).toBeVisible();
  const remaining = await call<{ items: { status: string }[] }>(
    w.owner,
    'GET',
    `/schedules/occurrences?assignmentId=${as(X, 'school')}&from=${first}&to=${second}`,
  );
  expect(remaining.items.every((o) => o.status === 'CANCELLED')).toBe(true);
});

test('22b (P38C-T2 = B): a transfer combined with an end date moves the duties within the dates and cancels those after it', async ({
  page,
}) => {
  const school = w.programs.school.id;
  const X = await person('Xavi', 'EMPLOYMENT', [
    { key: 'school', program: school, position: w.positions.teacher },
  ]);
  const inside = nextDate();
  const end = addDays(inside, 3);
  const outside = addDays(end, 4);
  const a = await duty(w.owner, as(X, 'school'), inside, '09:00', '10:00', `Within ${tag()}`);
  const b = await duty(w.owner, as(X, 'school'), outside, '09:00', '10:00', `After ${tag()}`);
  await publish(w.owner, school, inside, outside);

  await open(page, w.owner, `/workforce/people/${X.id}`);
  await page
    .getByRole('button', { name: new RegExp(`^Correct or transfer ${w.programs.school.name}`) })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Correct or transfer assignment' });
  await dialog.getByLabel('Program (required)').selectOption(w.programs.masjid.id);
  await dialog.getByLabel('End date (optional)').fill(end);
  await dialog.getByLabel('Reason (required)').fill('Synthetic transfer for the rest of term');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(
    dialog.getByRole('heading', { name: 'This change affects scheduled duties' }),
  ).toBeVisible();
  // Each choice names the duties it affects.
  const transfer = dialog.getByRole('group', {
    name: 'Duties within the new dates, affected only by the transfer (1)',
  });
  await transfer.getByLabel('Move them with the assignment').check();
  const outsideChoice = dialog.getByRole('group', { name: 'Duties outside the new dates (1)' });
  await expect(outsideChoice).toBeVisible();
  await expect(
    dialog.getByText('The choices below apply only to the duties outside the new dates.', {
      exact: false,
    }),
  ).toBeVisible();
  // A missing choice is explained and focused, not sent.
  await dialog.getByLabel(/will not see the in-app notice/).check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(
    dialog.getByText('Choose what happens to the duties outside the new dates.'),
  ).toBeVisible();
  // The missing choice moves focus to the panel that explains it.
  await expect(dialog.locator('section[aria-labelledby="impact-title"]')).toBeFocused();
  await outsideChoice.getByLabel('Cancel them').check();
  await axe(page);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Assignment transferred.')).toBeVisible();
  const rows = await db().query<{
    id: string;
    status: string;
    program_id: string;
    succeeds: string | null;
  }>(
    `SELECT id, status::text AS status, program_id, succeeds_occurrence_id AS succeeds
       FROM shift_occurrences WHERE succeeds_occurrence_id = ANY($1::uuid[]) OR id = ANY($1::uuid[])`,
    [[a.id, b.id]],
  );
  const byId = (id: string) => rows.rows.find((r) => r.id === id);
  expect(byId(a.id)?.status).toBe('CANCELLED');
  expect(byId(b.id)?.status).toBe('CANCELLED');
  const successors = rows.rows.filter((r) => r.succeeds !== null);
  expect(successors.map((r) => [r.succeeds, r.program_id])).toEqual([[a.id, w.programs.masjid.id]]);
});

test('P38D-R6: after a stale-preview refusal, focus reaches the explanation even when the next frame runs before React renders it', async ({
  page,
}) => {
  const school = w.programs.school.id;
  const date = nextDate();
  await duty(w.owner, as(w.people.H, 'school'), date, '15:00', '16:00', `Focus ${tag()}`);
  await open(page, w.owner, '/scheduling/publication');
  await page.getByLabel('Program').selectOption(school);
  await page.getByLabel('From', { exact: true }).fill(date);
  await page.getByLabel('To', { exact: true }).fill(date);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  const publishButton = page.getByRole('button', { name: /^Publish \d+ change/ });
  await expect(publishButton).toBeVisible();
  for (const box of await page.getByRole('checkbox').all()) {
    if (!(await box.isChecked())) await box.check();
  }
  // Deterministic: the API answers 409 PUBLICATION_PREVIEW_STALE, and an animation-frame callback
  // runs at once (before React commits), which is when the earlier implementation lost focus.
  await page.route('**/api/v1/schedules/publications', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 409,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'about:blank',
            title: 'Conflict',
            status: 409,
            code: 'PUBLICATION_PREVIEW_STALE',
            detail: 'The pending changes changed since the preview.',
            correlationId: 'synthetic-e2e-stale',
          }),
        })
      : route.continue(),
  );
  await page.evaluate(() => {
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(performance.now());
      return 0;
    };
  });
  await publishButton.click();
  await expect(page.getByText('The pending changes changed since you reviewed them')).toBeVisible();
  await expect(page.locator(':focus')).toContainText('Nothing was published');
  await expect(publishButton).toBeDisabled();
  await page.unroute('**/api/v1/schedules/publications');
});

// ---------------------------------------------------------------------------------------
// Awaiting other publisher; G7
// ---------------------------------------------------------------------------------------

test('23–24: the awaiting queue never lists one’s own changes; publishing still needs the G7 token', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  // The self manager (linked to T) prepares their own duty.
  await duty(w.selfManager, as(w.people.T, 'school'), date, '13:00', '14:00', `Self ${tag()}`);
  await open(page, w.selfManager, '/scheduling/publication');
  await expect(page.getByText('Waiting for a different publisher')).toHaveCount(0);

  await open(page, w.schoolManager, '/scheduling/publication');
  const queue = page
    .getByRole('listitem')
    .filter({ hasText: 'Prepared by the person involved' })
    .first();
  await expect(queue).toBeVisible();
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/schedules/publications')) {
      requests.push(r.postData() ?? '');
    }
  });
  await queue.getByRole('button', { name: /Review and publish/ }).click();
  await expect(page.getByRole('heading', { name: /pending change/ })).toBeVisible();
  // UX review #5: focus moves to the loaded preview (not left on the queue button).
  await expect(page.locator(':focus')).toContainText(/pending change/);
  await page
    .getByRole('checkbox', { name: /Prepared by the person|Some people cannot see/ })
    .first()
    .check();
  for (const box of await page.getByRole('checkbox').all()) {
    if (!(await box.isChecked())) await box.check();
  }
  await page.getByRole('button', { name: /^Publish \d+ change/ }).click();
  await expect(page.getByText(/^Published \d+ change/).first()).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0] ?? '{}')).toMatchObject({
    previewToken: expect.stringMatching(/^pp2\./),
  });
  expect(school).toBeTruthy();
});

// ---------------------------------------------------------------------------------------
// My Schedule and notifications
// ---------------------------------------------------------------------------------------

test('25–28: My Schedule shows published duties only, coverage both ways and several assignments', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  const T = w.people.T;
  // T: a published School duty covered 09:00–10:00 by Huda, a published Masjid duty, a draft.
  const d = await duty(w.owner, as(T, 'school'), date, '09:00', '11:00', `Covered ${tag()}`);
  await duty(w.owner, as(T, 'masjid'), date, '13:00', '14:00', `Imam ${tag()}`);
  await publish(w.owner, school, date, date);
  await publish(w.owner, w.programs.masjid.id, date, date);
  const draftLabel = `Draft ${tag()}`;
  await duty(w.owner, as(T, 'school'), date, '15:00', '16:00', draftLabel);
  const q = await requirement(w.owner, d.id, 'RELEASED');
  await call(
    w.owner,
    'POST',
    `/schedules/coverage-requirements/${q.id}/assignments`,
    {
      substituteAssignmentId: as(w.people.H, 'school'),
      localStartTime: '09:00',
      localEndTime: '10:00',
      payArrangement: 'UNPAID_VOLUNTEER',
    },
    { key: true },
  );
  await call(
    w.owner,
    'POST',
    '/schedules/publications',
    {
      programId: school,
      from: date,
      to: date,
      acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      previewToken: (
        await call<{ previewToken: string }>(
          w.owner,
          'GET',
          `/schedules/publications/preview?programId=${school}&from=${date}&to=${date}`,
        )
      ).previewToken,
      occurrenceIds: [d.id],
    },
    { key: true },
  );

  // 25–27: T's own view (selfManager is linked to T): both programs, covered part, no draft.
  await open(page, w.selfManager, `/my-schedule?from=${date}&to=${date}`);
  await expect(page.getByRole('heading', { name: 'My Schedule' })).toBeVisible();
  await expect(page.getByText(w.programs.school.name).first()).toBeVisible();
  await expect(page.getByText(w.programs.masjid.name).first()).toBeVisible();
  await expect(
    page.getByText(new RegExp(`09:00–10:00 covered by ${w.people.H.name}`)),
  ).toBeVisible();
  await expect(page.getByText(draftLabel)).toHaveCount(0);
  await axe(page);
  // 26: Huda's view: covering for Tahir.
  await open(page, employeeH, `/my-schedule?from=${date}&to=${date}`);
  await expect(page.getByText(new RegExp(`Covering for ${T.name}`))).toBeVisible();
  // 28: Huda has a notification about it.
  await open(page, employeeH, '/notifications');
  await expect(page.getByText('You are covering a duty').first()).toBeVisible();
});

test('28–32: the bell, read and read-all, relinking and withheld details', async ({ page }) => {
  const date = nextDate();
  const school = w.programs.school.id;
  await duty(w.owner, as(w.people.H, 'school'), date, '08:00', '09:00', `Bell ${tag()}`);
  await duty(
    w.owner,
    as(w.people.H, 'school'),
    addDays(date, 1),
    '08:00',
    '09:00',
    `Bell ${tag()}`,
  );
  await publish(w.owner, school, date, addDays(date, 1));

  await open(page, employeeH, '/my-schedule');
  const bell = page.getByRole('button', { name: /^Notifications, \d+ unread$/ });
  await expect(bell).toBeVisible();
  // Keyboard: open, the first item gets focus, Escape returns to the bell.
  await bell.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('region', { name: 'Recent notifications' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('New duty').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(bell).toBeFocused();

  // 29: mark one as read; 30: mark all as read.
  await open(page, employeeH, '/notifications');
  await expect(page.getByRole('button', { name: /^Mark as read:/ }).first()).toBeVisible();
  const before = await page.getByRole('button', { name: /^Mark as read:/ }).count();
  expect(before).toBeGreaterThan(1);
  await page
    .getByRole('button', { name: /^Mark as read:/ })
    .first()
    .click();
  await expect(page.getByRole('button', { name: /^Mark as read:/ })).toHaveCount(before - 1);
  await page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(page.getByText('0 unread')).toBeVisible();
  await axe(page);

  // 31: the inbox follows the linked Person. Unlinked: no inbox; linked to another Person: none
  // of Huda's; linked back: Huda's again.
  await db().query('UPDATE users SET person_id = NULL WHERE id = $1', [employeeH.account.id]);
  await page.reload();
  await expect(page.getByText('No personal inbox')).toBeVisible();
  const Z = await person('Zara', 'VOLUNTEER', [
    { key: 'school', program: school, position: w.positions.teacher },
  ]);
  await link(employeeH.account.id, Z.id);
  await page.reload();
  await expect(page.getByText('No notifications yet')).toBeVisible();
  await expect(page.getByText('New duty')).toHaveCount(0);
  await db().query('UPDATE users SET person_id = NULL WHERE id = $1', [employeeH.account.id]);
  await link(employeeH.account.id, w.people.H.id);
  await page.reload();
  await expect(page.getByText('New duty').first()).toBeVisible();

  // 32: an account without schedules.read on its own Person gets neutral notifications.
  const Q = await person('Qasim', 'VOLUNTEER', [
    { key: 'school', program: school, position: w.positions.teacher },
  ]);
  const qDate = nextDate();
  await duty(w.owner, as(Q, 'school'), qDate, '08:00', '09:00', `Withheld ${tag()}`);
  const bare = await createAccount([], { displayName: `Bare Account ${tag()}` });
  await link(bare.id, Q.id);
  await publish(w.owner, school, qDate, qDate);
  const bareSession = await loginViaApi(bare);
  const signed: Signed = {
    account: bare,
    session: bareSession,
    cookieValue: bareSession.cookie.replace(/^iok_session=/, ''),
  };
  await open(page, signed, '/notifications');
  await expect(page.getByText(/There is an update to your schedule/).first()).toBeVisible();
  await expect(page.getByText(w.programs.school.name)).toHaveCount(0);
});

test('7 (move future duties, D-2): review the preview, survive a stale review, then move duties and templates', async ({
  page,
}) => {
  const school = w.programs.school.id;
  const R = await person('Rania', 'VOLUNTEER', [
    { key: 'from', program: school, position: w.positions.teacher },
    { key: 'to', program: school, position: w.positions.imam },
  ]);
  const date = nextDate();
  await duty(w.owner, as(R, 'from'), date, '09:00', '10:00', `Move ${tag()}`);
  await publish(w.owner, school, date, date);
  const template = await call<{ template: { id: string; version: number } }>(
    w.owner,
    'POST',
    '/schedules/templates',
    {
      assignmentId: as(R, 'from'),
      weekdays: [3],
      startDate: addDays(date, 1),
      endDate: addDays(date, 60),
      localStartTime: '15:00',
      localEndTime: '16:00',
      label: `Recurring ${tag()}`,
    },
  );
  await open(page, w.owner, `/workforce/people/${R.id}`);
  await page
    .getByRole('button', { name: new RegExp(`^Move duties of ${w.programs.school.name}`) })
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Move future duties' });
  await dialog.getByLabel('From this day (required)').fill(date);
  await dialog.getByRole('button', { name: 'Review the move' }).click();
  // The review step: focus moves to its heading; nothing has changed yet.
  await expect(dialog.getByRole('heading', { name: 'Review the move' })).toBeFocused();
  await expect(dialog.getByText('Duties (1): 1 published at once, 0 as drafts')).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Recurring templates (1)' })).toBeVisible();
  await expect(
    dialog.getByText(/A draft copy starts .* on the new assignment\. It is not activated/),
  ).toBeVisible();
  await axe(page);
  // Someone edits the template before the manager confirms: the move is refused as stale.
  await call(w.owner, 'PATCH', `/schedules/templates/${template.template.id}`, {
    version: template.template.version,
    label: `Renamed ${tag()}`,
    reason: 'Synthetic concurrent edit',
  });
  // Confirming without a reason takes focus to the reason (UX review D3).
  await dialog.getByRole('button', { name: 'Confirm: move 1 duty and 1 template' }).click();
  await expect(dialog.getByLabel('Reason (required)')).toBeFocused();
  await dialog.getByLabel('Reason (required)').fill('Synthetic position change');
  // Rania has no account: the notice cannot be delivered, so the acknowledgement is required.
  await dialog.getByLabel(/Some people will not see the in-app notice/).check();
  await dialog.getByRole('button', { name: 'Confirm: move 1 duty and 1 template' }).click();
  await expect(dialog.getByText('The schedule changed since this review')).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Confirm: move 1 duty and 1 template' }),
  ).toBeDisabled();
  expect(
    (
      await call<{ items: unknown[] }>(
        w.owner,
        'GET',
        `/schedules/occurrences?assignmentId=${as(R, 'to')}&from=${date}&to=${date}`,
      )
    ).items,
  ).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Review again' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review the move' })).toBeFocused();
  await dialog.getByLabel(/Some people will not see the in-app notice/).check();
  await dialog.getByRole('button', { name: 'Confirm: move 1 duty and 1 template' }).click();
  await expect(
    page.getByText(
      /1 duty moved and published where allowed\. 1 template ended or cancelled on the current assignment\. 1 draft template created/,
    ),
  ).toBeVisible();
  const moved = await call<{ items: { assignmentId: string; status: string }[] }>(
    w.owner,
    'GET',
    `/schedules/occurrences?assignmentId=${as(R, 'to')}&from=${date}&to=${date}`,
  );
  expect(moved.items).toHaveLength(1);
  const drafts = await call<{ items: { status: string; label: string | null }[] }>(
    w.owner,
    'GET',
    `/schedules/templates?assignmentId=${as(R, 'to')}`,
  );
  expect(drafts.items).toEqual([
    expect.objectContaining({ status: 'DRAFT', label: expect.stringMatching(/^Renamed /) }),
  ]);
});

test('7b (move future duties, D-2): a blocked move explains why, offers no confirmation, and fits a phone', async ({
  page,
}) => {
  const school = w.programs.school.id;
  const R = await person('Samira', 'VOLUNTEER', [
    { key: 'from', program: school, position: w.positions.teacher },
    { key: 'to', program: school, position: w.positions.imam },
  ]);
  const date = nextDate();
  const d = await duty(w.owner, as(R, 'from'), date, '09:00', '10:00', `Blocked ${tag()}`);
  await publish(w.owner, school, date, date);
  await requirement(w.owner, d.id, 'EXPLORING');
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, w.owner, `/workforce/people/${R.id}`);
  await page
    .getByRole('button', { name: new RegExp(`^Move duties of ${w.programs.school.name}`) })
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Move future duties' });
  await dialog.getByLabel('From this day (required)').fill(date);
  await dialog.getByRole('button', { name: 'Review the move' }).click();
  await expect(
    dialog.getByRole('alert').filter({ hasText: 'cannot be moved, so nothing will be moved' }),
  ).toBeVisible();
  await expect(dialog.getByText(/Duties with coverage requests \(1\)/)).toBeVisible();
  await expect(dialog.getByText('Duties in this range (1)')).toBeVisible();
  await expect(
    dialog.getByRole('cell', { name: /^Cannot move: duties with coverage requests/ }),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cannot move' })).toBeDisabled();
  await expect(dialog.getByLabel('Reason (required)')).toHaveCount(0);
  await noHorizontalScroll(page);
  await axe(page);
  await dialog.getByRole('button', { name: 'Change destination or day' }).click();
  await expect(dialog.getByRole('button', { name: 'Review the move' })).toBeVisible();
  await expect(dialog.getByLabel('Move to (required)')).toBeFocused();
});

test('34–36: mobile layouts at 390 and 320 px, keyboard focus and axe on the new views', async ({
  page,
}) => {
  const date = nextDate();
  const school = w.programs.school.id;
  const d = await duty(w.owner, as(paid.P, 'school'), date, '09:00', '12:00', `Mobile ${tag()}`);
  await publish(w.owner, school, date, date);
  await requirement(w.owner, d.id, 'EXPLORING');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await open(page, w.schoolManager, boardUrl(school, date));
    await expect(requestCard(page, paid.P.name)).toBeVisible();
    await noHorizontalScroll(page);
    await open(page, employeeH, '/my-schedule');
    await expect(page.getByRole('heading', { name: 'My Schedule' })).toBeVisible();
    await noHorizontalScroll(page);
    // UX review #1: the bell's popover stays on screen on phones.
    await page.getByRole('button', { name: /^Notifications/ }).click();
    const box = await page.getByRole('region', { name: 'Recent notifications' }).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    await page.keyboard.press('Escape');
    await open(page, employeeH, '/notifications');
    await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();
    await noHorizontalScroll(page);
    await open(page, w.owner, `/scheduling/overlaps?from=${date}&to=${date}`);
    await expect(page.getByRole('heading', { name: 'Overlaps', exact: true })).toBeVisible();
    // Loaded (the submit button is busy, and therefore disabled, while it loads).
    await expect(page.getByRole('button', { name: 'Show overlaps' })).toBeEnabled();
    await noHorizontalScroll(page);
  }
  await axe(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Keyboard: the board's first action button is reachable and opens a named dialog.
  await open(page, w.schoolManager, boardUrl(school, date));
  const propose = requestCard(page, paid.P.name).getByRole('button', {
    name: 'Propose a substitute',
  });
  await propose.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Propose a substitute' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(propose).toBeFocused();
  await axe(page);
});

test('3.8 accessibility: the open notification popover and the My Schedule week view pass axe', async ({
  page,
}) => {
  // Batch 3.7 left these two states unscanned (BATCH-3.7-UX-REVIEW); Batch 3.8 closes the gap.
  const date = nextDate();
  await duty(
    w.owner,
    w.people.H.assignments.school as string,
    date,
    '09:00',
    '10:00',
    `Week ${tag()}`,
  );
  await publish(w.owner, w.programs.school.id, date, date);
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await open(page, employeeH, `/my-schedule?view=week&date=${date}`);
    await expect(page.getByRole('heading', { name: 'My Schedule' })).toBeVisible();
    await expect(page.getByText(/09:00–10:00/).first()).toBeVisible();
    await noHorizontalScroll(page);
    await axe(page);
    const bell = page.getByRole('button', { name: /^Notifications/ });
    await bell.click();
    await expect(page.getByRole('region', { name: 'Recent notifications' })).toBeVisible();
    await axe(page);
    // Escape closes it and returns focus to the bell.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Recent notifications' })).toHaveCount(0);
    await expect(bell).toBeFocused();
  }
});
