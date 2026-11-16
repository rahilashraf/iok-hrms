import { expect, type Page, test } from '@playwright/test';
import {
  apiAs,
  closeDb,
  createAccount,
  invitationLink,
  loginViaApi,
  roleId,
  signedInAccount,
  tag,
} from './support/fixtures';
import { appAlert, useSession } from './support/ui';

/**
 * Batch 8 administration against the real API and disposable database. Every refusal here
 * comes from the API's own authorisation; nothing is mocked.
 */
test.afterAll(async () => {
  await closeDb();
});

async function asAccount(page: Page, cookieValue: string, path: string) {
  await useSession(page, cookieValue);
  await page.goto(path);
}

function dialog(page: Page, name: string | RegExp) {
  return page.getByRole('dialog', { name });
}

test.describe('user directory', () => {
  test('Owner searches, filters and pages through the directory', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Directory Owner' });
    const t = tag();
    for (let i = 0; i < 26; i += 1) {
      await createAccount(['EMPLOYEE'], {
        displayName: `Pager ${t} ${String(i).padStart(2, '0')}`,
      });
    }
    await createAccount(['ADMIN'], { displayName: `Pager ${t} Admin` });

    await asAccount(page, owner.cookieValue, '/users');
    await expect(page.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
    await page.getByLabel('Search').fill(`Pager ${t}`);
    await expect(page).toHaveURL(new RegExp(`q=Pager`));
    await expect(page.getByText('Showing 1–25 of 27')).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Showing 26–27 of 27')).toBeVisible();
    await expect(page).toHaveURL(/page=2/);

    // Role filter (built-in Administrator) narrows to one; status filter keeps the search.
    await page.getByLabel('Role').selectOption({ label: 'Administrator' });
    await expect(page.getByText('Showing 1–1 of 1')).toBeVisible();
    await expect(page.locator('table').getByText(`Pager ${t} Admin`)).toBeVisible();
    await page.getByLabel('Status').selectOption('DEACTIVATED');
    await expect(page.getByText('No users match these filters')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).toHaveURL(/\/users$/);

    // Sorting is a backend field (newest accounts first).
    await page.getByLabel('Sort by').selectOption('createdAt:desc');
    await expect(page).toHaveURL(/sort=createdAt%3Adesc/);
  });

  test('Admin sees the directory; an Employee has no administration at all', async ({
    browser,
  }) => {
    const admin = await signedInAccount(['ADMIN'], { displayName: 'Directory Admin' });
    const adminPage = await (await browser.newContext()).newPage();
    await asAccount(adminPage, admin.cookieValue, '/users');
    await expect(adminPage.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
    const nav = adminPage.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Invitations' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Roles & Permissions' })).toBeVisible();
    // Admins cannot define roles.
    await adminPage.goto('/roles');
    await expect(adminPage.getByRole('link', { name: 'New custom role' })).toHaveCount(0);
    await adminPage.goto('/roles/new');
    await expect(adminPage.getByText("You don't have access to this page")).toBeVisible();

    const employee = await createAccount(['EMPLOYEE'], { displayName: 'Nav Employee' });
    const other = await createAccount(['EMPLOYEE'], { displayName: 'Other Employee' });
    const session = await loginViaApi(employee);
    const empPage = await (await browser.newContext()).newPage();
    await asAccount(empPage, session.cookie.replace('iok_session=', ''), '/');
    const empNav = empPage.getByRole('navigation', { name: 'Main' }).first();
    await expect(empNav.getByText('Administration')).toHaveCount(0);
    await expect(empNav.getByRole('link', { name: 'Users' })).toHaveCount(0);
    for (const path of ['/users', '/invitations', '/roles']) {
      await empPage.goto(path);
      await expect(empPage.getByText("You don't have access to this page")).toBeVisible();
    }
    // Another person's account: the API refuses, and the page reveals nothing about it.
    await empPage.goto(`/users/${other.id}`);
    await expect(empPage.getByText('This account is not available')).toBeVisible();
    await expect(empPage.getByText('Other Employee')).toHaveCount(0);
    // The organisation-wide list endpoint is refused by the API itself.
    expect((await apiAs(session, 'GET', '/users')).status).toBe(403);
  });
});

test.describe('account administration', () => {
  test('editing the name, with stale-version conflict handling', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Editing Owner' });
    const other = await signedInAccount(['OWNER'], { displayName: 'Second Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Edit Target ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const edit = dialog(page, 'Edit user');
    await expect(edit).toBeVisible();
    await edit.getByLabel('Display name').fill('');
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await expect(edit.getByText('Enter a name.')).toBeVisible();

    // Someone else changes the account meanwhile.
    const current = (await (await apiAs(other.session, 'GET', `/users/${user.id}`)).json()) as {
      version: number;
    };
    const patched = await apiAs(other.session, 'PATCH', `/users/${user.id}`, {
      version: current.version,
      displayName: 'Changed Elsewhere',
    });
    expect(patched.status).toBe(200);

    await edit.getByLabel('Display name').fill('My Change');
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await expect(edit.getByText('Someone else changed this account')).toBeVisible();
    await edit.getByRole('button', { name: 'Load latest details' }).click();
    await expect(dialog(page, 'Edit user').getByLabel('Display name')).toHaveValue(
      'Changed Elsewhere',
    );
    await dialog(page, 'Edit user').getByLabel('Display name').fill('Final Name');
    await dialog(page, 'Edit user').getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Changes saved')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Final Name');
  });

  test('deactivation and reactivation with a one-time reset link', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Lifecycle Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Leaving ${tag()}` });
    const userSession = await loginViaApi(user);
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);

    await page.getByRole('button', { name: 'Deactivate', exact: true }).click();
    const confirm = dialog(page, /^Deactivate/);
    await expect(confirm.getByText('All of their role grants are revoked')).toBeVisible();
    await confirm.getByRole('button', { name: 'Deactivate account' }).click();
    await expect(confirm.getByText('Enter a reason.')).toBeVisible();
    await confirm.getByLabel('Reason').fill('Left the organisation (synthetic)');
    await confirm.getByRole('button', { name: 'Deactivate account' }).click();
    await expect(page.getByText('Account deactivated')).toBeVisible();
    await expect(page.getByText(/Ended 1 active session/)).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Deactivated');
    expect((await apiAs(userSession, 'GET', '/auth/me')).status).toBe(401);

    await page.getByRole('button', { name: 'Reactivate' }).click();
    const reactivate = dialog(page, /^Reactivate/);
    await expect(reactivate.getByText('No roles are restored')).toBeVisible();
    await reactivate.getByLabel('Reason').fill('Rejoined (synthetic)');
    await reactivate.getByRole('button', { name: 'Reactivate account' }).click();
    const result = dialog(page, 'Account reactivated');
    await expect(result.getByText('No email has been sent')).toBeVisible();
    await expect(result.locator('[data-secret="one-time-link"]')).toContainText(
      '/reset-password#token=',
    );
    // The link lives only in this response: not in storage, not in the address bar.
    const stored = await page.evaluate(
      () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
    );
    expect(stored).not.toContain('token=');
    expect(page.url()).not.toContain('token');
    await result.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByText('Waiting for the person to set a new password')).toBeVisible();
    await expect(page.getByText('No current roles.')).toBeVisible();
  });

  test('own account: no administrative controls, and the last Owner is protected', async ({
    page,
  }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Self Owner' });
    await asAccount(page, owner.cookieValue, `/users/${owner.account.id}`);
    await expect(page.getByText('This is your own account')).toBeVisible();
    for (const name of ['Edit', 'Deactivate', 'Assign role', 'Revoke', 'Reset password']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    // The API refuses self-administration even if attempted directly.
    const grants = (await (
      await apiAs(owner.session, 'GET', `/access/users/${owner.account.id}/grants`)
    ).json()) as { grants: { id: string }[] };
    const own = grants.grants[0]?.id ?? '';
    const revoke = await apiAs(owner.session, 'POST', `/access/grants/${own}/revoke`, {
      reason: 'try',
    });
    expect(revoke.status).toBe(403);
    const deactivate = await apiAs(owner.session, 'POST', `/users/${owner.account.id}/deactivate`, {
      reason: 'try',
    });
    expect(deactivate.status).toBe(403);
  });

  test('Admin cannot administer Payroll Staff or grant Owner', async ({ page }) => {
    const admin = await signedInAccount(['ADMIN'], { displayName: 'Limited Admin' });
    const payroll = await createAccount(['PAYROLL_STAFF'], { displayName: `Payroll ${tag()}` });
    const employee = await createAccount(['EMPLOYEE'], { displayName: `Grantee ${tag()}` });

    await asAccount(page, admin.cookieValue, `/users/${payroll.id}`);
    await expect(
      page.getByText('Your roles do not let you manage this account’s sessions'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Deactivate', exact: true }).click();
    const confirm = dialog(page, /^Deactivate/);
    await confirm.getByLabel('Reason').fill('Attempt (synthetic)');
    await confirm.getByRole('button', { name: 'Deactivate account' }).click();
    await expect(appAlert(page)).toContainText('You cannot administer this account.');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Active');

    // Owner is not offered to an Admin, and the API refuses it anyway.
    await page.goto(`/users/${employee.id}`);
    await page.getByRole('button', { name: 'Assign role' }).click();
    const grant = dialog(page, 'Assign a role');
    await expect(grant.getByLabel('Role')).toBeVisible();
    await expect(grant.getByLabel('Role').locator('option', { hasText: 'Owner' })).toHaveCount(0);
    const refused = await apiAs(admin.session, 'POST', '/access/grants', {
      userId: employee.id,
      roleId: await roleId('OWNER'),
      scopeType: 'ORGANIZATION',
    });
    expect(refused.status).toBe(403);
  });

  test('assigning and revoking a role, with history', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Granting Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Promoted ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);
    await page.getByRole('button', { name: 'Assign role' }).click();
    const grant = dialog(page, 'Assign a role');
    // Batch 2.9: a review step comes before the grant is made.
    await grant.getByRole('button', { name: 'Review' }).click();
    await expect(grant.getByText('Choose a role.')).toBeVisible();
    await grant.getByLabel('Role').selectOption({ label: 'Administrator' });
    await expect(grant.getByText('Whole organisation')).toBeVisible();
    await grant.getByLabel('Reason (optional)').fill('Covering the office (synthetic)');
    await grant.getByRole('button', { name: 'Review' }).click();
    await expect(grant.getByText('Check before assigning')).toBeVisible();
    await grant.getByRole('button', { name: 'Assign role' }).click();
    await expect(page.getByText('Administrator assigned')).toBeVisible();
    await expect(
      page.locator('section').filter({ hasText: 'Roles and access' }).getByText('Administrator'),
    ).toBeVisible();

    // Revoke it with a reason; history keeps it.
    await page
      .locator('li')
      .filter({ hasText: 'Administrator' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    const revoke = dialog(page, 'Revoke Administrator?');
    await revoke.getByRole('button', { name: 'Revoke role' }).click();
    await expect(revoke.getByText('Enter a reason.')).toBeVisible();
    await revoke.getByLabel('Reason').fill('Cover ended (synthetic)');
    await revoke.getByRole('button', { name: 'Revoke role' }).click();
    await expect(page.getByText('Administrator revoked')).toBeVisible();
    const history = page.locator('section').filter({ hasText: 'Role history' });
    await expect(history.getByText('Revoked', { exact: true })).toBeVisible();
    await expect(history.getByText(/by you/)).toHaveCount(1);
  });

  test('sessions, password reset and the MFA separation of duties', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Security Owner' });
    const target = await signedInAccount(['ADMIN'], { displayName: `Secured ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${target.account.id}`);

    const sessions = page.locator('section').filter({ hasText: 'Session secrets are never shown' });
    await expect(sessions.getByText('Active', { exact: true })).toHaveCount(1);
    await sessions.getByRole('button', { name: 'Sign out', exact: true }).click();
    const revoke = dialog(page, 'Sign out this session?');
    await revoke.getByLabel('Reason').fill('Lost device (synthetic)');
    await revoke.getByRole('button', { name: 'Sign out session' }).click();
    await expect(page.getByText('Session signed out')).toBeVisible();
    await expect(sessions.getByText('Signed out', { exact: true })).toHaveCount(1);
    expect((await apiAs(target.session, 'GET', '/auth/me')).status).toBe(401);

    await page.getByRole('button', { name: 'Reset password' }).click();
    const reset = dialog(page, /^Reset the password/);
    // Enrolled account: MFA stays; the guidance says so (and never that the old password works).
    await expect(
      reset.getByText('Their current password stops working straight away.'),
    ).toBeVisible();
    await expect(reset.getByText('They are signed out of every session.')).toBeVisible();
    await expect(reset.getByText(/Two-step verification stays set up/)).toBeVisible();
    await expect(reset.getByText(/keeps working/)).toHaveCount(0);
    await reset.getByLabel('Reason').fill('Forgot password (synthetic)');
    await reset.getByRole('button', { name: 'Create reset link' }).click();
    const link = dialog(page, 'Password reset link created');
    await expect(link.getByText('No email has been sent')).toBeVisible();
    await expect(link.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await link.getByRole('button', { name: 'Done' }).click();

    // The same administrator may not also reset MFA within 24 hours.
    await page.getByRole('button', { name: 'Reset two-step verification' }).click();
    const mfa = dialog(page, /^Reset two-step verification/);
    await expect(mfa.getByText('The same administrator cannot reset both')).toBeVisible();
    await mfa.getByLabel('Reason').fill('Lost phone (synthetic)');
    await mfa.getByRole('button', { name: 'Reset two-step verification' }).click();
    await expect(appAlert(page)).toContainText('Another administrator must reset');
    await expect(page.getByText('Two-step verification reset')).toHaveCount(0);
    await mfa.getByRole('button', { name: 'Cancel' }).click();
    await expect(
      page
        .locator('section')
        .filter({ hasText: 'Sign-in security' })
        .getByText('On', { exact: true }),
    ).toBeVisible();
  });

  test('password reset: the guidance matches what the API does', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Reset Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Forgetful ${tag()}` });
    const before = await loginViaApi(user);
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);

    await page.getByRole('button', { name: 'Reset password' }).click();
    const reset = dialog(page, /^Reset the password/);
    await expect(reset.getByText('What happens immediately')).toBeVisible();
    await expect(
      reset.getByText('Their current password stops working straight away.'),
    ).toBeVisible();
    await expect(reset.getByText('They are signed out of every session.')).toBeVisible();
    await expect(reset.getByText(/Until they use it, they cannot sign in/)).toBeVisible();
    // Not enrolled: no promise about Google Authenticator.
    await expect(reset.getByText('Two-step verification is not changed.')).toBeVisible();
    await expect(reset.getByText(/keeps working/)).toHaveCount(0);
    await reset.getByLabel('Reason').fill('Forgot password (synthetic)');
    await reset.getByRole('button', { name: 'Create reset link' }).click();
    await dialog(page, 'Password reset link created').getByRole('button', { name: 'Done' }).click();

    // What the dialog promised is what happened.
    await expect(page.getByText('Waiting for the person to set a new password')).toBeVisible();
    expect((await apiAs(before, 'GET', '/auth/me')).status).toBe(401);
    await expect(loginViaApi(user)).rejects.toThrow(/Login failed/);
  });

  test('user details separate active permissions from reserved ones', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Reserved Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Reserved ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);
    const roles = page.locator('section').filter({ hasText: 'Roles currently granted' });
    const reserved = roles.locator('div').filter({ hasText: /^Reserved for later modules/ });
    await expect(roles.getByRole('heading', { name: 'Active now' })).toBeVisible();
    await expect(reserved.getByText('No access yet')).toBeVisible();
    // users.read (SELF) is enforced today; leave.request is reserved for Phase 8.
    await expect(reserved.getByText('View user accounts')).toHaveCount(0);
    await expect(reserved.getByText('Request leave for oneself')).toBeVisible();
    await expect(reserved.getByText('Leave (Phase 8)')).toHaveCount(2);
  });

  test('a second administrator can reset MFA', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'MFA Owner' });
    const target = await signedInAccount(['ADMIN'], { displayName: `Lost Phone ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${target.account.id}`);
    await page.getByRole('button', { name: 'Reset two-step verification' }).click();
    const mfa = dialog(page, /^Reset two-step verification/);
    await mfa.getByLabel('Reason').fill('Lost phone (synthetic)');
    await mfa.getByRole('button', { name: 'Reset two-step verification' }).click();
    await expect(page.getByText('Two-step verification reset')).toBeVisible();
    await expect(page.getByText('They must set up Google Authenticator again')).toBeVisible();
  });
});

test.describe('invitations', () => {
  test('create with manual delivery, refuse duplicates, reissue and revoke', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Inviting Owner' });
    const t = tag();
    const email = `invitee.${t}@example.test`;
    await asAccount(page, owner.cookieValue, '/invitations');
    await page.getByRole('button', { name: 'Invite user' }).click();
    const invite = dialog(page, 'Invite a user');
    await invite.getByRole('button', { name: 'Create invitation' }).click();
    await expect(invite.getByText('Enter a valid email address.')).toBeVisible();
    await expect(invite.getByText('Choose at least one role.')).toBeVisible();
    await invite.getByLabel('Email address').fill(email);
    await invite.getByLabel('Name', { exact: true }).fill(`Invitee ${t}`);
    await invite.getByLabel(/^Employee/).check();
    await invite.getByRole('button', { name: 'Create invitation' }).click();

    const created = dialog(page, 'Invitation created');
    await expect(created.getByText('No email has been sent')).toBeVisible();
    await expect(created.locator('[data-secret="one-time-link"]')).toContainText(
      '/activate#token=',
    );
    await created.getByRole('button', { name: 'Done' }).click();
    const row = page.locator('li').filter({ hasText: email });
    await expect(row.getByText('Pending')).toBeVisible();

    // Duplicate: the API refuses and says what to do instead.
    await page.getByRole('button', { name: 'Invite user' }).click();
    await invite.getByLabel('Email address').fill(email);
    await invite.getByLabel('Name', { exact: true }).fill(`Invitee ${t}`);
    await invite.getByLabel(/^Employee/).check();
    await invite.getByRole('button', { name: 'Create invitation' }).click();
    await expect(appAlert(page)).toContainText('already pending');
    await invite.getByRole('button', { name: 'Cancel' }).click();

    await row.getByRole('button', { name: 'Reissue' }).click();
    await dialog(page, 'Reissue this invitation?')
      .getByRole('button', { name: 'Reissue invitation' })
      .click();
    await expect(
      dialog(page, 'Invitation reissued').getByText('No email has been sent'),
    ).toBeVisible();
    await dialog(page, 'Invitation reissued').getByRole('button', { name: 'Done' }).click();
    await page.getByLabel('Show').selectOption('SUPERSEDED');
    await expect(
      page.locator('li').filter({ hasText: email }).getByText('Superseded'),
    ).toBeVisible();
    await page.getByLabel('Show').selectOption('');

    await page
      .locator('li')
      .filter({ hasText: email })
      .filter({ hasText: 'Pending' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    const revoke = dialog(page, 'Revoke this invitation?');
    await revoke.getByLabel('Reason').fill('Sent to the wrong person (synthetic)');
    await revoke.getByRole('button', { name: 'Revoke invitation' }).click();
    await expect(page.getByText(`Invitation for Invitee ${t} revoked`)).toBeVisible();

    // An account that already exists cannot be invited.
    const existing = await createAccount(['EMPLOYEE'], { displayName: 'Existing Person' });
    await page.getByRole('button', { name: 'Invite user' }).click();
    await invite.getByLabel('Email address').fill(existing.email);
    await invite.getByLabel('Name', { exact: true }).fill('Existing Person');
    await invite.getByLabel(/^Employee/).check();
    await invite.getByRole('button', { name: 'Create invitation' }).click();
    await expect(appAlert(page)).toContainText('An account with this email already exists.');
  });

  test('pending invitations appear on the user page', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Listing Owner' });
    const { email } = await invitationLink(owner.session, `Pending Person ${tag()}`);
    await asAccount(page, owner.cookieValue, '/users?status=INVITED');
    await page
      .getByRole('link', { name: /Pending Person/ })
      .first()
      .click();
    await expect(page.getByText(email)).toHaveCount(2);
    await expect(page.getByText(/Pending, expires/)).toBeVisible();
  });
});

test.describe('roles and permissions', () => {
  test('built-in roles are read-only; an Owner creates, edits and deactivates a custom role', async ({
    page,
  }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Role Owner' });
    await asAccount(page, owner.cookieValue, '/roles');
    await page.getByRole('link', { name: /^Administrator/ }).click();
    await expect(page.getByText('Built-in roles are defined by IOK HRMS')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit role' })).toHaveCount(0);

    await page.goto('/roles/new');
    const name = `Front Desk ${tag()}`;
    await page.getByRole('button', { name: 'Create role' }).click();
    await expect(page.getByText('Use 2 to 80 characters.')).toBeVisible();
    await expect(page.getByText('Choose at least one permission.')).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill(name);
    // Owner-only and unusable permissions cannot be chosen.
    await expect(
      page.getByLabel('Create, change, deactivate and reactivate custom roles'),
    ).toBeDisabled();
    await expect(page.getByLabel('Request leave for oneself')).toBeDisabled();
    await page.getByLabel('View user accounts (SELF: one’s own)').check();
    await page.getByLabel('View role grants of users (SELF: one’s own)').check();
    await page.getByLabel('View attendance (SELF: one’s own)').check();
    await expect(
      page.getByText('3 permissions selected, 1 reserved (no effect yet).'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Create role' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(name);
    await expect(page.getByText('users.read')).toBeVisible();

    await page.getByRole('button', { name: 'Edit role' }).click();
    await page.getByLabel('View attendance (SELF: one’s own)').uncheck();
    await page.getByLabel('View roles and the permission catalogue').check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    // Batch 2.9: a permission change is confirmed first, showing what is added and removed.
    const confirm = dialog(page, /Change access for/);
    await expect(confirm.getByText('Permissions added')).toBeVisible();
    await expect(confirm.getByText('Permissions removed')).toBeVisible();
    await confirm.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Role saved')).toBeVisible();
    await expect(page.getByText('roles.read')).toBeVisible();
    await expect(page.getByText('attendance.read')).toHaveCount(0);

    await page.getByRole('button', { name: 'Deactivate' }).click();
    const off = dialog(page, `Deactivate ${name}?`);
    await off.getByLabel('Reason').fill('No longer needed (synthetic)');
    await off.getByRole('button', { name: 'Deactivate role' }).click();
    await expect(page.getByText('Role deactivated')).toBeVisible();
    await expect(page.getByText('Inactive role')).toBeVisible();
  });
});

test.describe('navigation and keyboard', () => {
  test('mobile: administration in the drawer', async ({ browser }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Mobile Owner' });
    const page = await (
      await browser.newContext({ viewport: { width: 390, height: 844 } })
    ).newPage();
    await asAccount(page, owner.cookieValue, '/');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    const drawer = page.getByRole('dialog', { name: 'Navigation' });
    await expect(drawer.getByText('Administration')).toBeVisible();
    await drawer.getByRole('link', { name: 'Invitations' }).click();
    await expect(page).toHaveURL(/\/invitations$/);
    await expect(drawer).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });

  test('dialogs are keyboard accessible', async ({ page }) => {
    const owner = await signedInAccount(['OWNER'], { displayName: 'Keyboard Owner' });
    const user = await createAccount(['EMPLOYEE'], { displayName: `Keyboard ${tag()}` });
    await asAccount(page, owner.cookieValue, `/users/${user.id}`);
    const edit = page.getByRole('button', { name: 'Edit', exact: true });
    await edit.focus();
    await page.keyboard.press('Enter');
    const dlg = dialog(page, 'Edit user');
    await expect(dlg).toBeVisible();
    // Focus starts inside the dialog and Tab stays there.
    await expect(dlg.locator(':focus')).toHaveCount(1);
    for (let i = 0; i < 8; i += 1) await page.keyboard.press('Tab');
    await expect(dlg.locator(':focus')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
    await expect(edit).toBeFocused();
  });
});
