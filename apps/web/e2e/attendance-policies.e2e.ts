import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Request, test } from '@playwright/test';
import { closeDb, db, tag } from './support/fixtures';
import {
  approvalsFor,
  buildPolicyWorld,
  drainDerivation,
  type PolicyWorld,
} from './support/policy-world';
import { correctClock } from './support/approval-world';
import { addDays, call, type Signed, today } from './support/scoped-world';
import { appAlert, settled, useSession } from './support/ui';

/**
 * Phase 4.8 F4: attendance policy and recalculation screens against the real API, the production
 * web build and a disposable database. Synthetic people, accounts and policies only
 * (policy-world.ts).
 *
 * Covers: navigation and read-only behaviour by permission; policy creation, a prospective
 * revision and the next-revision rule, binding and replacing a binding (prospective only, one per
 * target); MFA required for a password-only session; the API as the authority after a grant is
 * revoked mid-session; the effective-policy tool with historical program scope and age protection;
 * age-protected bindings hidden; the recalculation limits, estimates, explicit confirmation, a
 * tampered token, a server-side change, an expired preview, session rules refused by the API, an
 * unknown network outcome resolved by resending with the same Idempotency-Key (replayed once),
 * recalculation pending and unsettled approvals, and the next-eligible-revision constraint;
 * keyboard use; axe (WCAG 2.0–2.2 A/AA) at desktop, tablet, phone and 320 CSS px with no
 * horizontal scrolling.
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

let w: PolicyWorld;
const created = { name: `F4 Synthetic policy ${tag()}`, id: '' };
const tomorrow = addDays(today, 1);

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildPolicyWorld();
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

async function recalculations(policyId: string): Promise<number> {
  const r = await db().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM attendance_recalculations WHERE policy_id = $1',
    [policyId],
  );
  return r.rows[0]?.n ?? 0;
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

/** Fills the recalculation proposal (yesterday, 10-minute late grace) and previews it. */
async function previewRecalculation(page: Page, reason = 'Synthetic grace correction') {
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}/recalculate`);
  await page.getByLabel('Takes effect on').fill(w.yesterday);
  await page.getByLabel('Late-start grace (minutes)').fill('10');
  await page.getByLabel('Reason for this change').fill(reason);
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/attendance/recalculations/preview') && r.status() === 200,
  );
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const body = (await (await response).json()) as {
    counts: {
      affectedPersonDays: number;
      changedPersonDays: number;
      approvalsInvalidated: { approved: number; rejected: number };
    };
  };
  await expect(page.getByRole('heading', { name: 'Preview: estimates' })).toBeVisible();
  return body;
}

test('navigation: policies for organization-wide readers, read only without manage', async ({
  page,
}) => {
  await as(page, w.reader);
  await page.goto('/attendance');
  await expect(nav(page).getByRole('link', { name: 'Policies' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Recalculations' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Policies' }).click();
  await expect(page.getByRole('heading', { name: 'Attendance policies' })).toBeVisible();
  await expect(page.getByText('Read only')).toBeVisible();
  await expect(page.getByRole('link', { name: 'New policy' })).toHaveCount(0);
  const policies = page.getByRole('list', { name: 'Policies' });
  await policies.getByRole('link', { name: w.recalcPolicy.name }).click();
  await expect(page.getByRole('heading', { name: w.recalcPolicy.name })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Revisions' }).getByRole('listitem')).toHaveCount(1);
  for (const name of ['New revision', 'Recalculate past attendance']) {
    await expect(page.getByRole('link', { name })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: /Bind this policy|Replace/ })).toHaveCount(0);
  await page.goto('/attendance/policies/new');
  await expect(page.getByText("You don't have access to this page")).toBeVisible();

  // A program-scoped reader: no policy pages (the API reads them organization-wide only).
  await as(page, w.programReader);
  await page.goto('/attendance');
  await expect(nav(page).getByRole('link', { name: 'Approvals' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Policies' })).toHaveCount(0);
  for (const path of ['/attendance/policies', '/attendance/recalculations']) {
    await page.goto(path);
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
  }
});

test('create a policy and a prospective revision; the next revision must start later', async ({
  page,
}) => {
  await as(page, w.manager);
  await page.goto('/attendance/policies');
  await page.getByRole('link', { name: 'New policy' }).click();
  await expect(page.getByRole('heading', { name: 'New attendance policy' })).toBeVisible();
  await page.getByRole('button', { name: 'Create policy' }).click();
  await expect(page.getByText('Enter a name.')).toBeVisible();
  await expect(page.getByText('Choose a mode.')).toBeVisible();
  await expect(page.getByText('Give a reason for this change.')).toBeVisible();

  await page.getByLabel('Name').fill(created.name);
  await page.getByLabel('Attendance mode').selectOption('TIMED');
  await page.getByLabel('Takes effect on').fill(today);
  await page.getByLabel('Entered by authorized staff').check();
  await page.getByLabel('Reason for this change').fill('Synthetic policy for the F4 browser tests');
  await page.getByRole('button', { name: 'Create policy' }).click();
  // Today is refused (changes for today or earlier need a recalculation); no default is invented.
  await expect(page.getByText(/Choose a date after today/)).toBeVisible();
  await expect(page.getByText('Enter whole minutes from 60 to 1440.')).toBeVisible();
  await expect(page.getByText('Choose whether breaks are paid or unpaid.')).toBeVisible();

  await page.getByLabel('Takes effect on').fill(tomorrow);
  await page.getByLabel('Maximum session (minutes)').fill('960');
  await page.getByLabel('Breaks are').selectOption('UNPAID');
  await page.getByRole('button', { name: 'Create policy' }).click();
  await expect(page).toHaveURL(/\/attendance\/policies\/[0-9a-f-]{36}\?saved=policy$/);
  created.id = page.url().split('/attendance/policies/')[1]?.split('?')[0] ?? '';
  await expect(page.getByText('Policy created. It applies only where it is bound.')).toBeVisible();
  await expect(page.getByText('No revision of this policy is in force today.')).toBeVisible();
  const revisions = page.getByRole('list', { name: 'Revisions' }).getByRole('listitem');
  await expect(revisions).toHaveCount(1);
  await expect(revisions.first()).toContainText('Upcoming');

  await page.getByRole('link', { name: 'New revision' }).click();
  await expect(page.getByRole('heading', { name: `New revision: ${created.name}` })).toBeVisible();
  // Prefilled from revision 1 (explicit values, shown as saved).
  await expect(page.getByLabel('Maximum session (minutes)')).toHaveValue('960');
  await page.getByLabel('Takes effect on').fill(tomorrow);
  await page.getByLabel('Late-start grace (minutes)').fill('5');
  await page.getByLabel('Reason for this change').fill('Synthetic grace from the day after');
  await page.getByRole('button', { name: 'Save revision' }).click();
  await expect(page.getByText(`Choose a date after ${tomorrow}`)).toBeVisible();
  await page.getByLabel('Takes effect on').fill(addDays(today, 2));
  await page.getByRole('button', { name: 'Save revision' }).click();
  await expect(page.getByText(/^Revision saved\./)).toBeVisible();
  await expect(revisions).toHaveCount(2);
  await expect(revisions.first()).toContainText('Revision 2');
  const stored = await db().query<{ revision: number; effective_from: string }>(
    `SELECT revision, effective_from::text FROM attendance_policy_revisions
     WHERE policy_id = $1 ORDER BY revision`,
    [created.id],
  );
  expect(stored.rows).toEqual([
    { revision: 1, effective_from: tomorrow },
    { revision: 2, effective_from: addDays(today, 2) },
  ]);
});

test('settings that are recorded but not enforced are read-only and kept in a new revision', async ({
  page,
}) => {
  // C2 (Phase 1-4 closure): approval required, exceptions that block approval and employee
  // correction requests are stored with each revision, but nothing reads them. The editor
  // shows them read-only, says so, and a new revision keeps the stored values unchanged.
  const stored = {
    required: true,
    blockingExceptionTypes: ['MISSING_CLOCK_OUT'],
    employeeRequestsEnabled: true,
  };
  const policy = await call<{ id: string; name: string }>(
    w.manager,
    'POST',
    '/attendance/policies',
    {
      name: `C2 Synthetic recorded settings ${tag()}`,
      reason: 'Synthetic policy for the recorded-not-enforced check',
      revision: {
        mode: 'TIMED',
        effectiveFrom: tomorrow,
        rules: {
          rounding: 'NONE',
          approval: {
            required: stored.required,
            blockingExceptionTypes: stored.blockingExceptionTypes,
          },
          corrections: { employeeRequestsEnabled: stored.employeeRequestsEnabled },
          recordingMethods: ['MANUAL'],
          kioskActions: [],
          timed: {
            graceLateMinutes: null,
            graceEarlyDepartureMinutes: null,
            earlyArrival: 'UNSCHEDULED',
            unscheduledTimed: 'FLAG',
          },
          breaks: { kioskBreaksEnabled: false, classification: 'UNPAID' },
          session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
        },
      },
    },
    { key: true },
  );

  await as(page, w.manager);
  await page.goto(`/attendance/policies/${policy.id}`);
  // The summary marks each of the three as not enforced.
  await page.getByText('Rules of revision 1', { exact: true }).click();
  await expect(page.getByText('Required (recorded, not enforced)')).toBeVisible();
  await expect(page.getByText('Allowed (recorded, not enforced)')).toBeVisible();

  await page.getByRole('link', { name: 'New revision' }).click();
  await expect(page.getByRole('heading', { name: `New revision: ${policy.name}` })).toBeVisible();
  const section = page.getByRole('group', { name: /Approval and corrections/ });
  await expect(section.getByText('Recorded, not enforced').first()).toBeVisible();
  const required = section.getByLabel('Approval required');
  const requests = section.getByLabel('Employees may request corrections');
  await expect(required).toBeDisabled();
  await expect(required).toBeChecked();
  await expect(requests).toBeDisabled();
  await expect(requests).toBeChecked();
  const blocking = section.getByRole('group', { name: 'Exceptions that block approval' });
  const boxes = blocking.getByRole('checkbox');
  const count = await boxes.count();
  expect(count).toBeGreaterThan(1);
  for (let i = 0; i < count; i += 1) await expect(boxes.nth(i)).toBeDisabled();
  await expect(blocking.getByRole('checkbox', { checked: true })).toHaveCount(1);

  await page.getByLabel('Takes effect on').fill(addDays(today, 3));
  await page.getByLabel('Late-start grace (minutes)').fill('3');
  await page
    .getByLabel('Reason for this change')
    .fill('Synthetic grace; recorded settings unchanged');
  await page.getByRole('button', { name: 'Save revision' }).click();
  await expect(page.getByText(/^Revision saved\./)).toBeVisible();
  const revisions = await db().query<{
    revision: number;
    approval: unknown;
    corrections: unknown;
  }>(
    `SELECT revision, rules->'approval' AS approval, rules->'corrections' AS corrections
       FROM attendance_policy_revisions WHERE policy_id = $1 ORDER BY revision`,
    [policy.id],
  );
  expect(revisions.rows).toHaveLength(2);
  for (const row of revisions.rows) {
    expect(row.approval).toEqual({
      required: stored.required,
      blockingExceptionTypes: stored.blockingExceptionTypes,
    });
    expect(row.corrections).toEqual({ employeeRequestsEnabled: stored.employeeRequestsEnabled });
  }
});

test('bind and replace a binding (prospective, one per target)', async ({ page }) => {
  await as(page, w.manager);
  await page.goto(`/attendance/policies/${created.id}`);
  await page.getByRole('button', { name: 'Bind this policy…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Bind this policy' });
  await dialog.getByLabel('Level').selectOption('ASSIGNMENT');
  await dialog.getByLabel('Program of the assignment').selectOption(w.programs.a.id);
  await dialog.getByLabel('Assignment', { exact: true }).selectOption(w.people.bindee.assignmentId);
  await dialog.getByLabel('Takes effect on').fill(today);
  await dialog.getByLabel('Reason for this change').fill('Synthetic binding');
  await dialog.getByRole('button', { name: 'Bind' }).click();
  await expect(dialog.getByText(/Choose a date after today/)).toBeVisible();
  await dialog.getByLabel('Takes effect on').fill(addDays(today, 2));
  await dialog.getByRole('button', { name: 'Bind' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/^Binding saved\./)).toBeVisible();
  const bindings = page.getByRole('region', { name: 'Assignment bindings' });
  await expect(bindings).toContainText(w.people.bindee.name);
  await expect(bindings).toContainText('Upcoming');

  // One binding per target: the API refuses a second one and says to replace it.
  await page.getByRole('button', { name: 'Bind this policy…' }).click();
  await dialog.getByLabel('Level').selectOption('ASSIGNMENT');
  await dialog.getByLabel('Program of the assignment').selectOption(w.programs.a.id);
  await dialog.getByLabel('Assignment', { exact: true }).selectOption(w.people.bindee.assignmentId);
  await dialog.getByLabel('Takes effect on').fill(addDays(today, 3));
  await dialog.getByLabel('Reason for this change').fill('Synthetic duplicate binding');
  await dialog.getByRole('button', { name: 'Bind' }).click();
  await expect(dialog.getByText('The binding could not be saved')).toBeVisible();
  await expect(dialog.getByText(/already has a policy binding/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await bindings
    .getByRole('button', { name: `Replace the binding: ${w.people.bindee.name}`, exact: false })
    .click();
  const replace = page.getByRole('dialog', { name: 'Replace the assignment binding' });
  await replace.getByLabel('Policy from that date').selectOption({ label: w.recalcPolicy.name });
  await replace.getByLabel('Takes effect on').fill(addDays(today, 2));
  await replace.getByLabel('Reason for this change').fill('Synthetic replacement');
  await replace.getByRole('button', { name: 'Replace' }).click();
  await expect(replace.getByText(`Choose a date after ${addDays(today, 2)}`)).toBeVisible();
  await replace.getByLabel('Takes effect on').fill(addDays(today, 4));
  // The replacement is made but its answer is lost. A versioned replacement has no idempotency
  // key, so the dialog asks for a reload instead of offering to send it again.
  let patches = 0;
  await page.route('**/api/v1/attendance/policy-bindings/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patches += 1;
    await route.fetch();
    await route.abort('connectionreset');
  });
  await replace.getByRole('button', { name: 'Replace' }).click();
  await expect(replace.getByText('We could not confirm whether this was saved')).toBeVisible();
  await expect(replace.getByText(/Reload to see whether it was made/)).toBeVisible();
  await expect(replace.getByLabel('Takes effect on')).toBeDisabled();
  await replace.getByRole('button', { name: 'Replace' }).click();
  expect(patches).toBe(1);
  await page.unroute('**/api/v1/attendance/policy-bindings/*');
  await replace.getByRole('button', { name: 'Reload the policy' }).click();
  await expect(replace).toBeHidden();
  await expect(bindings.getByRole('button', { name: /Replace the binding/ })).toHaveCount(0);
  const rows = await db().query<{
    policy_id: string;
    effective_from: string;
    effective_to: string | null;
  }>(
    `SELECT policy_id, effective_from::text, effective_to::text FROM attendance_policy_bindings
     WHERE level = 'ASSIGNMENT' AND target_id = $1 ORDER BY effective_from`,
    [w.people.bindee.assignmentId],
  );
  expect(rows.rows).toEqual([
    { policy_id: created.id, effective_from: addDays(today, 2), effective_to: addDays(today, 3) },
    { policy_id: w.recalcPolicy.id, effective_from: addDays(today, 4), effective_to: null },
  ]);
});

test('MFA is required: a password-only session is sent to sign in, and the API refuses', async ({
  page,
}) => {
  await as(page, w.passwordOnly);
  await page.goto('/attendance/policies/new');
  await expect(page).toHaveURL(/\/login\?reason=mfa/);
  const name = `F4 MFA refused ${tag()}`;
  const refused = await call<{ code: string }>(
    w.passwordOnly,
    'POST',
    '/attendance/policies',
    {
      name,
      reason: 'Synthetic',
      revision: {
        mode: 'NONE',
        effectiveFrom: tomorrow,
        rules: {
          recordingMethods: ['MANUAL'],
          kioskActions: [],
          rounding: 'NONE',
          approval: { required: false, blockingExceptionTypes: [] },
          corrections: { employeeRequestsEnabled: false },
        },
      },
    },
    { key: true, expected: [401, 403] },
  );
  expect(refused.code).toBe('MFA_REQUIRED');
  const found = await db().query('SELECT 1 FROM attendance_policies WHERE name = $1', [name]);
  expect(found.rowCount).toBe(0);
});

test('the API stays the authority: a grant revoked mid-session refuses the change', async ({
  page,
}) => {
  await as(page, w.revocable);
  await page.goto('/attendance/policies/new');
  const name = `F4 Revoked ${tag()}`;
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Attendance mode').selectOption('NONE');
  await page.getByLabel('Takes effect on').fill(tomorrow);
  await page.getByLabel('Entered by authorized staff').check();
  await page.getByLabel('Reason for this change').fill('Synthetic, revoked before saving');
  await call(w.owner, 'POST', `/access/grants/${w.revocable.grantId}/revoke`, {
    reason: 'Synthetic revocation for the F4 tests',
  });
  await page.getByRole('button', { name: 'Create policy' }).click();
  await expect(page.getByText("You don't have permission for this change")).toBeVisible();
  await expect(page).toHaveURL(/\/attendance\/policies\/new$/);
  const found = await db().query('SELECT 1 FROM attendance_policies WHERE name = $1', [name]);
  expect(found.rowCount).toBe(0);
});

test('effective policy: level, binding and revision; historical scope and age protection', async ({
  page,
}) => {
  await as(page, w.reader);
  await page.goto('/attendance/policies/effective');
  await page.getByLabel('Program', { exact: true }).selectOption(w.programs.a.id);
  await page.getByLabel('Assignment', { exact: true }).selectOption(w.people.late.assignmentId);
  await page.getByLabel('Date').fill(w.yesterday);
  await page.getByRole('button', { name: 'Show the effective policy' }).click();
  const result = page.getByRole('main');
  await expect(result.locator('dl > div').filter({ hasText: 'Decided at level' })).toContainText(
    'Assignment',
  );
  await expect(result.getByRole('link', { name: w.recalcPolicy.name })).toBeVisible();
  await expect(result.getByText(/^Revision 1 \(Timed\)/)).toBeVisible();

  // A Program A reader: resolves Program A, without the policy's content; never Program B or an
  // age-protected Person (indistinguishable from a missing assignment).
  await as(page, w.programReader);
  const link = (assignmentId: string) =>
    `/attendance/policies/effective?assignmentId=${assignmentId}&date=${w.yesterday}`;
  await page.goto(link(w.people.late.assignmentId));
  await expect(page.getByText('Decided at level')).toBeVisible();
  await expect(
    page.getByText('Policy details are visible to organization-wide attendance readers only.'),
  ).toBeVisible();
  await expect(page.getByText(w.recalcPolicy.name)).toHaveCount(0);
  for (const p of [w.people.progB, w.people.prot]) {
    await page.goto(link(p.assignmentId));
    await expect(page.getByText('Not available', { exact: true })).toBeVisible();
    await expect(page.getByText(p.name)).toHaveCount(0);
    await expect(page.getByText('Decided at level')).toHaveCount(0);
  }
});

test('age-protected bindings are hidden without permission to see them', async ({ page }) => {
  await as(page, w.manager);
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}`);
  const bindings = page.getByRole('region', { name: 'Assignment bindings' });
  await expect(bindings).toContainText(w.people.late.name);
  await expect(bindings).toContainText(w.people.progB.name);
  await expect(bindings).not.toContainText(w.people.prot.name);
  await expect(bindings).not.toContainText('Protpolicy');
  // The owner may see age-protected Persons.
  await as(page, w.owner);
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}`);
  await expect(page.getByRole('region', { name: 'Assignment bindings' })).toContainText(
    w.people.prot.name,
  );
});

test('recalculation preview: limits, estimates, confirmation, and refused previews', async ({
  page,
}) => {
  await as(page, w.manager);
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}`);
  await page.getByRole('link', { name: 'Recalculate past attendance' }).click();
  await expect(page.getByText(/at most 62 days back/)).toBeVisible();
  await expect(page.getByText(/At most 500 Person-days/)).toBeVisible();
  await expect(page.getByText(/Timed \(cannot change in a recalculation\)/)).toBeVisible();
  await expect(page.getByLabel('Maximum session (minutes)')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Add a required break' })).toHaveCount(0);
  await page.getByLabel('Takes effect on').fill(tomorrow);
  await page.getByLabel('Reason for this change').fill('Synthetic');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByText(`Choose today (${today}) or earlier.`)).toBeVisible();

  // Estimates: exactly what the API returned, labelled as estimates, with the expiry.
  const preview = await previewRecalculation(page);
  expect(preview.counts.affectedPersonDays).toBeGreaterThanOrEqual(2);
  const value = (term: string) =>
    page
      .locator('dl[aria-label="Estimated effects"] > div')
      .filter({ has: page.getByText(term, { exact: true }) })
      .locator('dd');
  await expect(value('Person-days to recalculate')).toHaveText(
    String(preview.counts.affectedPersonDays),
  );
  await expect(value('Approved decisions returned to awaiting decision')).toHaveText(
    String(preview.counts.approvalsInvalidated.approved),
  );
  await expect(page.getByText(/These are estimates from a dry run/)).toBeVisible();
  await expect(page.getByText(/The preview is valid until/)).toBeVisible();
  await page.getByRole('button', { name: 'Commit the recalculation' }).click();
  await expect(
    page.getByText('Confirm that you reviewed the estimates to continue.'),
  ).toBeVisible();

  // An edit after the preview discards it.
  await page.getByLabel('Reason for this change').fill('Synthetic grace correction, edited');
  await expect(
    page.getByText(/The preview was discarded because the proposal changed/),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Preview: estimates' })).toHaveCount(0);

  // A tampered token is refused as stale; nothing is committed.
  await previewRecalculation(page);
  await page.route('**/api/v1/attendance/recalculations', async (route) => {
    const body = route.request().postDataJSON() as { previewToken: string };
    await route.continue({
      postData: JSON.stringify({ ...body, previewToken: `${body.previewToken}x` }),
    });
  });
  await page.getByRole('checkbox', { name: /I reviewed these estimates/ }).check();
  await page.getByRole('button', { name: 'Commit the recalculation' }).click();
  await expect(page.getByText('Preview again', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/changed since the preview. Nothing was changed/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Commit the recalculation' })).toBeDisabled();
  await page.unroute('**/api/v1/attendance/recalculations');
  await page.getByRole('button', { name: 'Discard this preview' }).click();
  await expect(page.getByRole('heading', { name: 'Preview: estimates' })).toHaveCount(0);
  expect(await recalculations(w.recalcPolicy.id)).toBe(0);

  // The affected attendance changes after the preview: the commit is refused as stale.
  await previewRecalculation(page);
  await correctClock(w.owner, w.people.onTime.id, w.yesterday, 'CLOCK_OUT', '11:58');
  await page.getByRole('checkbox', { name: /I reviewed these estimates/ }).check();
  await page.getByRole('button', { name: 'Commit the recalculation' }).click();
  await expect(page.getByText(/changed since the preview. Nothing was changed/)).toBeVisible();
  expect(await recalculations(w.recalcPolicy.id)).toBe(0);
  await drainDerivation();

  // Session rules cannot change in a recalculation: the API refuses it (the screen never sends
  // one; the request is altered here to prove the API decides).
  await page.route('**/api/v1/attendance/recalculations/preview', async (route) => {
    const body = route.request().postDataJSON() as {
      rules: { session: { maxSessionMinutes: number } };
    };
    body.rules.session.maxSessionMinutes = 900;
    await route.continue({ postData: JSON.stringify(body) });
  });
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}/recalculate`);
  await page.getByLabel('Takes effect on').fill(w.yesterday);
  await page.getByLabel('Reason for this change').fill('Synthetic');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByText('Session rules cannot change in a recalculation')).toBeVisible();
  await page.unroute('**/api/v1/attendance/recalculations/preview');
  expect(await recalculations(w.recalcPolicy.id)).toBe(0);
});

test('an expired preview needs a new one (nothing is sent)', async ({ page }) => {
  await as(page, w.manager);
  await page.clock.install();
  await previewRecalculation(page);
  const sent: Request[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/v1/attendance/recalculations') && r.method() === 'POST') {
      sent.push(r);
    }
  });
  await page.getByRole('checkbox', { name: /I reviewed these estimates/ }).check();
  await page.clock.fastForward('16:00');
  await expect(
    page.getByText('The preview has expired. Preview again before committing.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Commit the recalculation' })).toBeDisabled();
  expect(sent).toHaveLength(0);
  expect(await recalculations(w.recalcPolicy.id)).toBe(0);
});

test('unknown outcome: the same commit is sent again with the same key and replayed once', async ({
  page,
}) => {
  await as(page, w.manager);
  const preview = await previewRecalculation(page);
  const keys: string[] = [];
  let dropped = 0;
  await page.route('**/api/v1/attendance/recalculations', async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (dropped === 0) {
      dropped += 1;
      // The commit reaches the API and is made, but the answer is lost on the way back.
      await route.fetch();
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  await page.getByRole('checkbox', { name: /I reviewed these estimates/ }).check();
  await page.getByRole('button', { name: 'Commit the recalculation' }).click();
  await expect(page.getByText('We could not confirm whether this was saved')).toBeVisible();
  expect(await recalculations(w.recalcPolicy.id)).toBe(1);
  // The proposal is locked so the resend is exactly the same request.
  await expect(page.getByLabel('Takes effect on')).toBeDisabled();
  await expect(page.getByLabel('Reason for this change')).toBeDisabled();
  await page.getByRole('button', { name: 'Send the same commit again' }).click();
  await expect(page).toHaveURL(/\/attendance\/recalculations\/[0-9a-f-]{36}\?committed=replayed$/);
  await expect(page.getByText('Already committed')).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(await recalculations(w.recalcPolicy.id)).toBe(1);
  await page.unroute('**/api/v1/attendance/recalculations');

  // Pending recalculation: shown as such; the affected approval is not settled.
  await expect(page.getByText('Recalculating', { exact: true })).toBeVisible();
  await expect(page.getByText(/still waiting to be recalculated/)).toBeVisible();
  await expect(page.getByText(/not approved, settled or ready for payroll/)).toBeVisible();
  const before = await approvalsFor(w.approver, w.people.late.id, w.yesterday);
  expect(before.items[0]?.recomputePending).toBe(true);
  expect(before.items[0]?.settled).toBe(false);
  await as(page, w.approver);
  await page.goto(`/attendance/approvals?personId=${w.people.late.id}`);
  await page.getByLabel('Decision').selectOption('');
  await page.getByRole('button', { name: 'Show days' }).click();
  const day = page
    .getByRole('list', { name: 'Attendance days' })
    .getByRole('listitem')
    .filter({ hasText: w.people.late.name });
  await expect(day.getByText('Recalculating', { exact: true })).toBeVisible();
  await expect(day.getByText('Not settled', { exact: true })).toBeVisible();
  await expect(page.getByText(/payroll-ready|ready for payroll/i)).toHaveCount(0);

  // Once derived: finished, and a changed day's decision is awaiting a new decision.
  await drainDerivation();
  await as(page, w.manager);
  await page.goto('/attendance/recalculations');
  const listed = page.getByRole('list', { name: 'Recalculations' }).getByRole('listitem');
  await expect(listed.first()).toContainText(`${w.recalcPolicy.name}: revision 2`);
  await listed.first().getByRole('link').click();
  await expect(page.getByText('Recalculation finished')).toBeVisible();
  const after = await approvalsFor(w.approver, w.people.late.id, w.yesterday);
  expect(after.items[0]?.recomputePending).toBe(false);
  expect(preview.counts.approvalsInvalidated.approved).toBeGreaterThan(0);
  expect(after.items[0]?.approvalStatus).toBe('PENDING');

  // Only the next revision can be recalculated: it must start after revision 2 (yesterday).
  await page.goto(`/attendance/policies/${w.recalcPolicy.id}/recalculate`);
  await page.getByLabel('Takes effect on').fill(w.yesterday);
  await page.getByLabel('Reason for this change').fill('Synthetic');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByText(`Choose ${today} or later.`)).toBeVisible();
});

test('keyboard: open a policy, expand a revision, open and close a dialog', async ({ page }) => {
  await as(page, w.manager);
  await page.goto('/attendance/policies');
  const link = page.getByRole('list', { name: 'Policies' }).getByRole('link', {
    name: created.name,
  });
  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: created.name })).toBeVisible();
  const summary = page.getByText('Rules of revision 2', { exact: true });
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(summary.locator('..').getByText('Late-start grace')).toBeVisible();
  const bind = page.getByRole('button', { name: 'Bind this policy…' });
  await bind.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Bind this policy' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Level')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(bind).toBeFocused();
  expect(await appAlert(page).count()).toBe(0);
});

test('accessibility: axe at desktop, tablet, phone and 320 px with no horizontal scrolling', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await as(page, w.manager);
  const violations: string[] = [];
  for (const [name, size] of Object.entries(VIEWPORTS)) {
    await page.setViewportSize(size);
    await page.goto('/attendance/policies');
    await expect(page.getByRole('list', { name: 'Policies' })).toBeVisible();
    violations.push(...(await axe(page, `${name} list`)));
    await noHorizontalScroll(page, `${name} list`);

    await page.goto(`/attendance/policies/${w.recalcPolicy.id}`);
    await expect(page.getByRole('list', { name: 'Revisions' })).toBeVisible();
    violations.push(...(await axe(page, `${name} detail`)));
    await noHorizontalScroll(page, `${name} detail`);

    await page.goto('/attendance/policies/new');
    await page.getByLabel('Attendance mode').selectOption('TIMED');
    await page.getByRole('button', { name: 'Create policy' }).click();
    await expect(page.getByText('Enter a name.')).toBeVisible();
    violations.push(...(await axe(page, `${name} new policy with errors`)));
    await noHorizontalScroll(page, `${name} new policy`);

    await page.goto(`/attendance/policies/${w.recalcPolicy.id}/recalculate`);
    await expect(page.getByText(/at most 62 days back/)).toBeVisible();
    violations.push(...(await axe(page, `${name} recalculate`)));
    await noHorizontalScroll(page, `${name} recalculate`);

    await page.goto('/attendance/recalculations');
    await page.getByRole('list', { name: 'Recalculations' }).getByRole('link').first().click();
    await expect(page.getByText('Estimates reviewed at preview')).toBeVisible();
    violations.push(...(await axe(page, `${name} recalculation detail`)));
    await noHorizontalScroll(page, `${name} recalculation detail`);

    await page.goto(
      `/attendance/policies/effective?assignmentId=${w.people.late.assignmentId}&date=${w.yesterday}`,
    );
    await expect(page.getByText('Decided at level')).toBeVisible();
    violations.push(...(await axe(page, `${name} effective policy`)));
    await noHorizontalScroll(page, `${name} effective policy`);

    await page.goto(`/attendance/policies/${created.id}`);
    await page.getByRole('button', { name: 'Bind this policy…' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Bind' }).click();
    await expect(page.getByRole('dialog').getByText('Choose a level.')).toBeVisible();
    violations.push(...(await axe(page, `${name} bind dialog with errors`)));
    await noHorizontalScroll(page, `${name} bind dialog`);
  }
  expect(violations).toEqual([]);
});
