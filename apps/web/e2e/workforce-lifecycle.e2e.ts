import { randomInt } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { API_ORIGIN } from './env';
import { uploadVia } from './support/documents-world';
import {
  closeDb,
  createAccount,
  enrollViaApi,
  grantCustomPermissions,
  loginViaApi,
  signedInAccount,
  tag,
  nextEmployeeId,
} from './support/fixtures';
import { addDays, call, customRole, type Signed, today } from './support/scoped-world';
import { useSession } from './support/ui';

/**
 * Phase 2, Batch 2.13: one Person's whole Phase 2 life across every module, against the real
 * API and its authorization (nothing mocked), checking that records, lists, counts, profile
 * pages, self-service and navigation stay consistent for every reader at every step:
 *
 * created → employment → assignments in two programs → account link → supervision and program
 * oversight → PROGRAM and ASSIGNED_PEOPLE access → documents and qualifications → derived
 * eligibility → transfer between programs → grant revocation, grant expiry and account
 * deactivation.
 *
 * Every name is synthetic and unique per run, so the test passes in any order and on reruns.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);
test.afterAll(async () => {
  await closeDb();
});

function letters(n = 8): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function signedSession(accountId: string, account: Parameters<typeof enrollViaApi>[0]) {
  const enrolled = await enrollViaApi(account);
  return {
    account: { ...account, id: accountId },
    session: enrolled.session,
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  } as Signed;
}

async function open(page: Page, who: { cookieValue: string }, path: string) {
  await useSession(page, who.cookieValue);
  await page.goto(path);
}

type Assignment = { id: string; program: { id: string }; version: number };
type PersonList = { total: number; items: { id: string }[] };

test('a Person’s Phase 2 lifecycle stays consistent across modules, readers and pages', async ({
  page,
}) => {
  const run = letters();
  const family = `Lifecycle${run}`;
  const owner = await signedInAccount(['OWNER'], { displayName: `Lifecycle Owner ${tag()}` });
  const admin = await signedInAccount(['ADMIN'], { displayName: `Lifecycle Admin ${tag()}` });
  const verifier = await signedInAccount(['ADMIN'], { displayName: `Lifecycle HR ${tag()}` });
  await grantCustomPermissions(verifier.account.id, ['documents.verify']);

  const program = async (name: string) =>
    (
      await call<{ id: string }>(owner, 'POST', '/organization/programs', {
        name: `${name} ${run}`,
      })
    ).id;
  const school = await program('Lifecycle School');
  const weekend = await program('Lifecycle Weekend');
  const masjid = await program('Lifecycle Masjid');
  const teacher = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Lifecycle Teacher ${run}`,
    })
  ).id;
  const helper = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Lifecycle Helper ${run}`,
    })
  ).id;
  const start = addDays(today, -30);

  // 1–3: created once, one employment engagement, assignments in two programs.
  const person = async (given: string) => {
    const p = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    });
    const e = await call<{ id: string }>(
      admin,
      'POST',
      `/people/${p.id}/engagements`,
      { kind: 'EMPLOYMENT', startDate: start },
      { key: true },
    );
    return { id: p.id, engagement: e.id };
  };
  const L = await person('Laila');
  const S = await person('Sami');
  const assign = (engagement: string, programId: string, positionId: string) =>
    call<Assignment>(
      admin,
      'POST',
      `/engagements/${engagement}/assignments`,
      { positionId, programId, startDate: start },
      { key: true },
    );
  const lSchool = await assign(L.engagement, school, teacher);
  const lWeekend = await assign(L.engagement, weekend, helper);
  await assign(S.engagement, masjid, teacher);

  /** The programs of Laila's current assignments as a reader sees them (engagement view). */
  const programsOf = async (who: Signed) =>
    (
      await call<{ items: { assignments: Assignment[] }[] }>(
        who,
        'GET',
        `/people/${L.id}/engagements`,
      )
    ).items
      .flatMap((e) => e.assignments)
      .map((a) => a.program.id)
      .sort();

  await test.step('one Person, one engagement, two programs: directory and profile agree', async () => {
    const list = await call<PersonList>(owner, 'GET', `/people?q=Laila%20${family}&pageSize=25`);
    expect(list.total).toBe(1);
    const engagements = await call<{ items: { id: string }[] }>(
      owner,
      'GET',
      `/people/${L.id}/engagements`,
    );
    expect(engagements.items.map((e) => e.id)).toEqual([L.engagement]);
    expect(await programsOf(owner)).toEqual([school, weekend].sort());
    await open(page, owner, `/workforce?q=${family}`);
    await expect(page.getByRole('link', { name: new RegExp(`Laila ${family}`) })).toHaveCount(1);
    await open(page, owner, `/workforce/people/${L.id}`);
    await expect(page.getByText(`Lifecycle School ${run}`).first()).toBeVisible();
    await expect(page.getByText(`Lifecycle Weekend ${run}`).first()).toBeVisible();
  });

  // 4: an explicit account link; self-service shows exactly the Person's own work.
  const lAccount = await createAccount(['EMPLOYEE'], { displayName: `Laila ${family}` });
  const linkAccount = async (personId: string, userId: string) => {
    const p = await call<{ version: number }>(owner, 'GET', `/people/${personId}`);
    const u = await call<{ version: number }>(owner, 'GET', `/users/${userId}`);
    await call(owner, 'POST', `/people/${personId}/account-link`, {
      userId,
      personVersion: p.version,
      userVersion: u.version,
      reason: 'Identity confirmed in person (synthetic)',
    });
  };
  await linkAccount(L.id, lAccount.id);
  const lSession = await loginViaApi(lAccount);
  const self = { session: lSession, cookieValue: lSession.cookie.replace(/^iok_session=/, '') };

  await test.step('self-service: My Record and My Assignments show the linked Person', async () => {
    const mine = await call<{ items: Assignment[] }>(self, 'GET', '/me/assignments');
    expect(mine.items.map((a) => a.program.id).sort()).toEqual([school, weekend].sort());
    await call(self, 'GET', `/people/${L.id}`, undefined, { expected: [403, 404] });
    await open(page, self, '/my-record');
    await expect(page.getByText(`Laila ${family}`).first()).toBeVisible();
  });

  // 5: supervision of the Weekend assignment by S; S is also designated School coordinator,
  // which confers no access (P45).
  await call(
    admin,
    'POST',
    `/assignments/${lWeekend.id}/supervision`,
    { supervisorPersonId: S.id, kind: 'PRIMARY', startDate: start },
    { key: true },
  );
  await call(admin, 'POST', `/organization/programs/${school}/oversight`, {
    personId: S.id,
    role: 'COORDINATOR',
    startDate: start,
    reason: 'Synthetic coordinator designation',
  });

  // 6: scoped access through the real grant API; sign-in then requires MFA enrolment.
  const programRole = await customRole(
    'Lifecycle program manager',
    ['workforce.read', 'assignments.manage', 'documents.read', 'documents.manage'],
    ['PROGRAM'],
  );
  const supervisorRole = await customRole(
    'Lifecycle supervisor',
    ['workforce.read', 'documents.read'],
    ['ASSIGNED_PEOPLE'],
  );
  const grant = async (
    userId: string,
    roleId: string,
    scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE',
    scopeId: string,
    validUntil?: string,
  ) =>
    (
      await call<{ id: string }>(owner, 'POST', '/access/grants', {
        userId,
        roleId,
        scopeType,
        scopeId,
        reason: 'Synthetic lifecycle access',
        ...(validUntil ? { validUntil } : {}),
      })
    ).id;
  const schoolAccount = await createAccount([], { displayName: `School Manager ${run}` });
  const schoolGrant = await grant(schoolAccount.id, programRole, 'PROGRAM', school);
  const schoolManager = await signedSession(schoolAccount.id, schoolAccount);
  const weekendAccount = await createAccount([], { displayName: `Weekend Manager ${run}` });
  await grant(weekendAccount.id, programRole, 'PROGRAM', weekend);
  const weekendManager = await signedSession(weekendAccount.id, weekendAccount);
  const sAccount = await createAccount([], { displayName: `Sami ${family}` });
  await linkAccount(S.id, sAccount.id);
  await grant(sAccount.id, supervisorRole, 'ASSIGNED_PEOPLE', S.id);
  const supervisor = await signedSession(sAccount.id, sAccount);

  const visibleAssignments = programsOf;
  const listed = async (who: Signed) =>
    (await call<PersonList>(who, 'GET', `/people?q=Laila%20${family}&pageSize=25`)).total;

  await test.step('scoped readers see only their part of the same Person', async () => {
    expect(await visibleAssignments(schoolManager)).toEqual([school]);
    expect(await visibleAssignments(weekendManager)).toEqual([weekend]);
    // The coordinator designation adds nothing: S sees only the supervised Weekend work.
    expect(await visibleAssignments(supervisor)).toEqual([weekend]);
    for (const who of [schoolManager, weekendManager, supervisor])
      expect(await listed(who)).toBe(1);
    // S's own Masjid work is not visible to the School or Weekend managers.
    await call(schoolManager, 'GET', `/people/${S.id}`, undefined, { expected: [404] });
    await open(page, supervisor, '/team');
    await expect(page.getByText(`Laila ${family}`).first()).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: 'My Team' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Directory' })).toHaveCount(0);
  });

  // 7–8: documents, a qualification and derived eligibility.
  const category = async (name: string, body: Record<string, unknown>) =>
    (
      await call<{ id: string }>(owner, 'POST', '/organization/document-categories', {
        name: `${name} ${run}`,
        ...body,
      })
    ).id;
  const certificates = await category('Lifecycle certificate', {
    programVisible: true,
    requiresExpiry: true,
  });
  const contracts = await category('Lifecycle contract', {});
  const docs = {
    contract: await uploadVia(owner, L.id, {
      categoryId: contracts,
      title: `Employment contract ${run}`,
    }),
    schoolForm: await uploadVia(owner, L.id, {
      categoryId: contracts,
      title: `School placement ${run}`,
      assignmentId: lSchool.id,
    }),
    certificate: await uploadVia(owner, L.id, {
      categoryId: certificates,
      title: `First aid card ${run}`,
      expiresOn: addDays(today, 20),
    }),
  };
  const firstAid = (
    await call<{ id: string }>(owner, 'POST', '/organization/qualification-types', {
      name: `Lifecycle first aid ${run}`,
    })
  ).id;
  await call(owner, 'POST', '/organization/eligibility-requirements', {
    qualificationTypeId: firstAid,
    enforcement: 'ADVISORY',
    programId: weekend,
    startDate: addDays(today, -10),
  });
  const qualification = await call<{ id: string }>(
    admin,
    'POST',
    `/people/${L.id}/qualifications`,
    {
      qualificationTypeId: firstAid,
      issuedOn: addDays(today, -60),
      expiresOn: addDays(today, 300),
    },
  );
  // Only this test's requirement: others (for example organization-wide ones created by other
  // suites in the shared database) may legitimately apply to the same Person.
  const eligibility = async (who: Signed) =>
    (
      await call<{
        items: { qualificationType: { id: string }; assignmentIds: string[]; state: string }[];
      }>(who, 'GET', `/people/${L.id}/eligibility`)
    ).items.filter((i) => i.qualificationType.id === firstAid);

  await test.step('documents follow assignment and category visibility for every reader', async () => {
    const titles = async (who: Signed) =>
      (
        await call<{ items: { title: string }[] }>(
          who,
          'GET',
          `/people/${L.id}/documents?pageSize=100`,
        )
      ).items
        .map((d) => d.title)
        .sort();
    expect(await titles(owner)).toEqual(
      [docs.contract.title, docs.schoolForm.title, docs.certificate.title].sort(),
    );
    expect(await titles(schoolManager)).toEqual(
      [docs.schoolForm.title, docs.certificate.title].sort(),
    );
    expect(await titles(weekendManager)).toEqual([docs.certificate.title]);
    expect(await titles(supervisor)).toEqual([docs.certificate.title]);
    // The expiring report agrees with the lists, per reader.
    // Every page is read, so other suites' expiring items in the shared database cannot hide ours.
    const expiringIds = async (who: Signed) => {
      const ids: string[] = [];
      for (let page = 1; page <= 200; page += 1) {
        const report = await call<{ items: { id: string }[]; total: number }>(
          who,
          'GET',
          `/documents/expiring?withinDays=30&pageSize=100&page=${page}`,
        );
        ids.push(...report.items.map((r) => r.id));
        if (page * 100 >= report.total) break;
      }
      return ids;
    };
    for (const who of [owner, schoolManager, weekendManager, supervisor]) {
      const ids = await expiringIds(who);
      expect(ids).toContain(docs.certificate.id);
      expect(ids).not.toContain(docs.contract.id);
    }
  });

  await test.step('eligibility is derived from the verified qualification', async () => {
    expect(
      (await eligibility(owner)).find((i) => i.assignmentIds.includes(lWeekend.id))?.state,
    ).toBe('UNVERIFIED');
    await call(verifier, 'POST', `/qualifications/${qualification.id}/verifications`, {
      qualificationVersion: 1,
      decision: 'VERIFIED',
      method: 'ORIGINAL_SIGHTED',
      evidenceVersionIds: [docs.certificate.versionId],
    });
    expect(
      (await eligibility(owner)).find((i) => i.assignmentIds.includes(lWeekend.id))?.state,
    ).toBe('MET');
    // A School reader sees no Weekend requirement; the supervisor sees the supervised one.
    expect((await eligibility(schoolManager)).flatMap((i) => i.assignmentIds)).not.toContain(
      lWeekend.id,
    );
    expect((await eligibility(supervisor)).flatMap((i) => i.assignmentIds)).toEqual([lWeekend.id]);
    await open(page, owner, `/workforce/people/${L.id}`);
    const region = page.getByRole('region', { name: 'Eligibility', exact: true });
    await expect(
      region
        .getByRole('listitem')
        .filter({ hasText: `Lifecycle first aid ${run}` })
        .getByText('Met'),
    ).toBeVisible();
  });

  // 9: transfer the Weekend assignment to the Masjid program (organization-wide authority).
  await test.step('a transfer moves visibility with the work, and nothing else', async () => {
    const current = await call<Assignment>(owner, 'GET', `/assignments/${lWeekend.id}`);
    await call(owner, 'PATCH', `/assignments/${lWeekend.id}`, {
      version: current.version,
      programId: masjid,
      reason: 'Moved to the Masjid program (synthetic)',
    });
    expect(await visibleAssignments(owner)).toEqual([school, masjid].sort());
    expect(await visibleAssignments(schoolManager)).toEqual([school]);
    // The Weekend manager no longer reaches Laila at all.
    expect(await listed(weekendManager)).toBe(0);
    await call(weekendManager, 'GET', `/people/${L.id}`, undefined, { expected: [404] });
    // The assignment's supervision continues: S still supervises the (now Masjid) work.
    expect(await visibleAssignments(supervisor)).toEqual([masjid]);
    // The Weekend requirement no longer applies to the transferred work.
    expect(
      (await eligibility(owner)).filter(
        (i) => i.assignmentIds.includes(lWeekend.id) && i.state === 'MET',
      ),
    ).toEqual([]);
    const mine = await call<{ items: Assignment[] }>(self, 'GET', '/me/assignments');
    expect(mine.items.map((a) => a.program.id).sort()).toEqual([school, masjid].sort());
  });

  // 10: revocation, expiry and deactivation take effect on the next request.
  await test.step('a revoked grant stops at the next request; the page and navigation follow', async () => {
    await call(owner, 'POST', `/access/grants/${schoolGrant}/revoke`, {
      reason: 'Left the School program (synthetic)',
    });
    await call(schoolManager, 'GET', `/people/${L.id}`, undefined, { expected: [403, 404] });
    await open(page, schoolManager, '/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'My Team' })).toHaveCount(0);
  });

  await test.step('an expiring grant works until it expires, then stops', async () => {
    const masjidAccount = await createAccount([], { displayName: `Masjid Manager ${run}` });
    // Generous window: MFA enrolment and the first read must finish before the expiry.
    const validUntil = new Date(Date.now() + 40_000).toISOString();
    await grant(masjidAccount.id, programRole, 'PROGRAM', masjid, validUntil);
    const masjidManager = await signedSession(masjidAccount.id, masjidAccount);
    expect(await visibleAssignments(masjidManager)).toEqual([masjid]);
    // After the expiry the same session is refused as having no access (403) or no
    // visibility (404); a 401, 429 or 5xx would not prove expiry.
    const status = async () =>
      (
        await fetch(`${API_ORIGIN}/api/v1/people/${L.id}`, {
          headers: { cookie: masjidManager.session.cookie },
        })
      ).status;
    await expect.poll(status, { timeout: 90_000, intervals: [2_000] }).not.toBe(200);
    expect([403, 404]).toContain(await status());
  });

  await test.step('deactivating the supervisor account ends its access; records remain', async () => {
    await call(owner, 'POST', `/users/${sAccount.id}/deactivate`, {
      reason: 'Left IOK (synthetic)',
    });
    await call(supervisor, 'GET', '/assignments?pageSize=1', undefined, { expected: [401] });
    // The supervision relationship and the Person stay, for organization readers.
    const supervision = await call<{ items: { supervisor: { personId: string } }[] }>(
      owner,
      'GET',
      `/assignments/${lWeekend.id}/supervision`,
    );
    expect(supervision.items.some((s) => s.supervisor.personId === S.id)).toBe(true);
    expect((await call<PersonList>(owner, 'GET', `/people?q=${family}&pageSize=25`)).total).toBe(2);
    // Laila's own self-service is unaffected.
    expect(
      (await call<{ items: Assignment[] }>(self, 'GET', '/me/assignments')).items,
    ).toHaveLength(2);
    // The history keeps the transfer for organization readers.
    const history = await call<{ items: { changeKind: string }[] }>(
      owner,
      'GET',
      `/people/${L.id}/history?limit=100&entityType=assignment`,
    );
    expect(history.items.some((r) => r.changeKind === 'transferred')).toBe(true);
  });
});
