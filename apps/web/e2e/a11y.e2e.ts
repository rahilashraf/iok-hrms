import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  enrollViaApi,
  invitationLink,
  ownerSession,
  resetLink,
  signedInAccount,
  tag,
  totp,
} from './support/fixtures';
import { customRole, insertGrant } from './support/scoped-world';
import { fillLogin, setupKey, useSession, settled } from './support/ui';

/**
 * Automated accessibility audit (axe-core, WCAG 2.0/2.1/2.2 A and AA rules) of every Phase 1
 * page and administrative dialog, against the real app and API, at desktop and mobile
 * widths. Automated rules cover only part of WCAG: keyboard flows are tested in the other
 * suites, and screen-reader checks are manual (docs/PHASE-1-ACCEPTANCE.md).
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);
test.afterAll(async () => {
  await closeDb();
});

const failures: string[] = [];

async function check(page: Page, label: string) {
  await page.waitForLoadState('networkidle');
  const result = await new AxeBuilder({ page: await settled(page) }).withTags(TAGS).analyze();
  for (const v of result.violations) {
    failures.push(
      `${label}: [${v.impact ?? 'n/a'}] ${v.id} — ${v.help} (${v.nodes.length} node(s): ${v.nodes
        .slice(0, 3)
        .map((n) => n.target.join(' '))
        .join(' | ')})`,
    );
  }
}

for (const [viewport, size] of Object.entries(VIEWPORTS)) {
  test(`public pages are accessible (${viewport})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: size });
    const page = await context.newPage();
    const label = (name: string) => `${viewport} ${name}`;

    await page.goto('/login');
    await check(page, label('login'));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Enter your email address.')).toBeVisible();
    await check(page, label('login with errors'));

    await page.goto('/login?reason=challenge-expired');
    await check(page, label('login with notice'));

    // MFA enrollment: intro, setup (QR and key), recovery codes.
    const admin = await createAccount(['ADMIN'], { displayName: `A11y Admin ${tag()}` });
    await fillLogin(page, admin);
    await expect(page).toHaveURL(/\/login\/enroll$/);
    await check(page, label('mfa enroll intro'));
    await page.getByRole('button', { name: 'Set up Google Authenticator' }).click();
    await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
    await check(page, label('mfa enroll setup'));
    await page.getByLabel('6-digit code').fill(totp(await setupKey(page)));
    await page.getByRole('button', { name: 'Confirm and continue' }).click();
    await expect(page).toHaveURL(/\/login\/recovery-codes$/);
    await check(page, label('recovery codes'));
    await page.getByLabel(/I have stored my recovery codes/).check();
    await page.getByRole('button', { name: 'Continue to IOK HRMS' }).click();
    await expect(page).toHaveURL(/\/$/);
    await context.clearCookies();

    // MFA verification and recovery-code entry (an already enrolled account).
    const enrolled = await createAccount(['ADMIN'], { displayName: `A11y Verify ${tag()}` });
    await enrollViaApi(enrolled);
    await fillLogin(page, enrolled);
    await expect(page).toHaveURL(/\/login\/verify$/);
    await check(page, label('mfa verify'));
    await page.getByLabel('Authentication code').fill('000000');
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(page.locator('[role="alert"]:not(#__next-route-announcer__)')).toBeVisible();
    await check(page, label('mfa verify error'));
    await page.getByRole('link', { name: 'Use a recovery code' }).click();
    await expect(page).toHaveURL(/\/login\/recover$/);
    await check(page, label('recovery code'));

    // One-time links.
    const owner = await ownerSession();
    const invite = await invitationLink(owner, `A11y Invitee ${tag()}`);
    await page.goto('/login');
    await page.goto(invite.url);
    await expect(page.getByRole('heading', { name: /Activate/ })).toBeVisible();
    await check(page, label('activation'));
    const target = await createAccount(['EMPLOYEE'], { displayName: `A11y Reset ${tag()}` });
    await page.goto('/login');
    await page.goto(await resetLink(owner, target.id));
    await expect(page.getByLabel('New password', { exact: true })).toBeVisible();
    await check(page, label('password reset'));
    await page.goto('/login');
    await page.goto('/activate');
    await check(page, label('invalid link'));
    await context.close();
  });

  test(`application pages and dialogs are accessible (${viewport})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: size });
    const page = await context.newPage();
    const label = (name: string) => `${viewport} ${name}`;
    const owner = await signedInAccount(['OWNER'], { displayName: `A11y Owner ${tag()}` });
    const subject = await signedInAccount(['ADMIN'], { displayName: `A11y Subject ${tag()}` });
    await useSession(page, owner.cookieValue);

    await page.goto('/');
    await check(page, label('dashboard'));
    if (viewport === 'mobile') {
      await page.getByRole('button', { name: 'Open navigation' }).click();
      await check(page, label('navigation drawer'));
      await page.keyboard.press('Escape');
    }

    await page.goto('/users');
    await check(page, label('users'));
    await page.getByRole('button', { name: 'Invite user' }).click();
    await check(page, label('invite dialog'));
    await page.getByRole('button', { name: 'Create invitation' }).click();
    await check(page, label('invite dialog with errors'));
    await page.keyboard.press('Escape');

    await page.goto(`/users/${subject.account.id}`);
    await expect(page.getByText('Role history')).toBeVisible();
    await check(page, label('user details'));
    for (const [button, dialog] of [
      ['Edit', 'Edit user'],
      ['Deactivate', /^Deactivate/],
      ['Assign role', 'Assign a role'],
      ['Reset password', /^Reset the password/],
      ['Reset two-step verification', /^Reset two-step/],
    ] as const) {
      await page.getByRole('button', { name: button, exact: true }).click();
      await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
      await check(page, label(`dialog: ${button}`));
      await page.keyboard.press('Escape');
    }

    await page.goto('/invitations');
    await check(page, label('invitations'));
    await page.goto('/roles');
    await check(page, label('roles'));
    await page.getByRole('link', { name: /^Administrator/ }).click();
    await check(page, label('built-in role'));
    await page.goto('/roles/new');
    await check(page, label('permission editor'));

    await page.goto('/audit');
    await expect(page.getByText(/events? shown/)).toBeVisible();
    await check(page, label('audit log'));
    if (viewport === 'mobile') {
      await page.getByRole('button', { name: 'Filters' }).click();
      await check(page, label('audit filters open'));
      await page.locator('li button').first().click();
    } else {
      await page
        .getByRole('button', { name: /^Details/ })
        .first()
        .click();
    }
    await expect(page.getByRole('dialog')).toBeVisible();
    await check(page, label('audit event details'));
    await page.keyboard.press('Escape');

    // An Employee: the access-denied state.
    const employee = await signedInAccount(['ADMIN'], { displayName: `A11y Denied ${tag()}` });
    await useSession(page, employee.cookieValue);
    await page.goto('/audit');
    await expect(page.getByText("You don't have access to this page")).toBeVisible();
    await check(page, label('access denied'));
    await context.close();
  });
}

test('reflows at 320 CSS px (WCAG 1.4.10, equivalent to 400% zoom) without horizontal scrolling', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const page = await context.newPage();
  const owner = await signedInAccount(['OWNER'], { displayName: `Reflow Owner ${tag()}` });
  // Long role names are free text: the directory and user detail must reflow with them too,
  // whatever other suites have left in the shared database (Batch 2.13).
  const holder = await createAccount([], { displayName: `Reflow Role Holder ${tag()}` });
  await insertGrant(
    holder.id,
    await customRole(
      'Program documents and qualifications coordinator for the weekend schools',
      ['workforce.read'],
      ['ORGANIZATION', 'PROGRAM'],
    ),
    'ORGANIZATION',
    null,
  );
  await page.goto('/login');
  const overflow = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
  expect(await overflow(), 'login').toBe(false);
  await useSession(page, owner.cookieValue);
  for (const path of [
    '/',
    '/users',
    '/invitations',
    '/roles',
    '/roles/new',
    '/audit',
    `/users/${owner.account.id}`,
    `/users/${holder.id}`,
  ]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await overflow(), path).toBe(false);
  }
  await context.close();
});

test('no WCAG A/AA violations were found', () => {
  expect(failures, failures.join('\n')).toEqual([]);
});
