import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { WEB_ORIGIN } from './env';
import {
  addVersionVia,
  buildDocumentsWorld,
  type DocumentsWorld,
  syntheticJpeg,
  syntheticPdf,
  syntheticPng,
  uploadVia,
} from './support/documents-world';
import { closeDb, db } from './support/fixtures';
import { addDays, call, today } from './support/scoped-world';
import { useSession, settled } from './support/ui';

/**
 * Phase 2, Batch 2.11: the documents, qualifications and eligibility frontend against the real
 * API (Batch 2.10) with its in-memory test store and a disposable database. Acceptance A13
 * (restricted documents) and A14 (qualification history) through the browser; scoped
 * visibility for every role; upload, versions, downloads, verification, archive; storage
 * unavailability; configuration; the expiring report; My Documents; accessibility. Every list
 * and refusal comes from the API. Synthetic data and generated files only.
 */

let w: DocumentsWorld;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  w = await buildDocumentsWorld();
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

const documents = (page: Page) => page.getByRole('region', { name: 'Documents', exact: true });
const qualifications = (page: Page) =>
  page.getByRole('region', { name: 'Qualifications', exact: true });
const eligibility = (page: Page) => page.getByRole('region', { name: 'Eligibility', exact: true });
const profile = (id: string) => `/workforce/people/${id}`;

/** The document titles listed in the Documents section. */
async function listedTitles(page: Page): Promise<string[]> {
  const section = documents(page);
  await expect(
    section.getByRole('table').or(section.getByText('No documents have been added.')),
  ).toBeVisible();
  return (await section.locator('tbody tr td:first-child p:first-child').allInnerTexts()).sort();
}

const titleOf = (...keys: (keyof DocumentsWorld['docs'])[]) =>
  keys.map((k) => w.docs[k].title).sort();

test.describe('A13: restricted documents and scoped visibility', () => {
  test('Owner and the Safeguarding officer see restricted documents', async ({ page }) => {
    for (const who of [w.owner, w.safeguarding]) {
      await open(page, who, profile(w.people.T.id));
      expect(await listedTitles(page)).toEqual(
        titleOf(
          'restricted',
          'restrictedSelf',
          'certificate',
          'contract',
          'schoolForm',
          'weekendForm',
        ),
      );
    }
    await expect(
      documents(page).getByRole('table').getByText(`${w.categories.restricted.name} · Restricted`),
    ).toBeVisible();
    await axe(page);
  });

  test('Admin and the HR officer never see restricted documents or their metadata', async ({
    page,
  }) => {
    for (const who of [w.admin, w.hr]) {
      await open(page, who, profile(w.people.T.id));
      expect(await listedTitles(page)).toEqual(
        titleOf('certificate', 'contract', 'schoolForm', 'weekendForm'),
      );
      const html = await page.content();
      expect(html).not.toContain(w.docs.restricted.title);
      expect(html).not.toContain(w.docs.restricted.id);
      expect(html).not.toContain(w.categories.restricted.name);
    }
  });

  test('program managers see their program and program-visible documents only', async ({
    page,
  }) => {
    await open(page, w.schoolManager, profile(w.people.T.id));
    expect(await listedTitles(page)).toEqual(titleOf('certificate', 'schoolForm'));
    await open(page, w.weekendManager, profile(w.people.T.id));
    expect(await listedTitles(page)).toEqual(titleOf('certificate', 'weekendForm'));
    const html = await page.content();
    for (const hidden of ['restricted', 'restrictedSelf', 'contract', 'schoolForm'] as const) {
      expect(html).not.toContain(w.docs[hidden].id);
    }
  });

  test('a supervisor sees what the supervision covers, read-only', async ({ page }) => {
    await open(page, w.supervisor, profile(w.people.T.id));
    expect(await listedTitles(page)).toEqual(titleOf('certificate', 'weekendForm'));
    await expect(documents(page).getByRole('button', { name: 'Upload document' })).toHaveCount(0);
  });

  test('Payroll Staff gets no document sections', async ({ page }) => {
    await open(page, w.payroll, profile(w.people.T.id));
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(documents(page)).toHaveCount(0);
    await expect(qualifications(page)).toHaveCount(0);
  });

  test('a minor is hidden from managers without minors access', async ({ page }) => {
    await open(page, w.schoolManager, profile(w.people.M.id));
    await expect(page.getByText('This person is not available')).toBeVisible();
    await open(page, w.safeguarding, profile(w.people.M.id));
    expect(await listedTitles(page)).toEqual(titleOf('minorCert'));
  });

  test('direct download URLs cannot bypass authorization, and downloads are audited', async ({
    page,
  }) => {
    await open(page, w.weekendManager, profile(w.people.T.id));
    for (const hidden of ['schoolForm', 'restricted'] as const) {
      const d = w.docs[hidden];
      const res = await page.request.get(
        `/api/v1/documents/${d.id}/versions/${d.versionId}/content`,
      );
      expect(res.status()).toBe(404);
      // Another document's version under a visible document: 404 too.
      const mixed = await page.request.get(
        `/api/v1/documents/${w.docs.weekendForm.id}/versions/${d.versionId}/content`,
      );
      expect(mixed.status()).toBe(404);
    }
    const before = await auditCount('workforce.document.downloaded', w.docs.weekendForm.id);
    await documents(page)
      .getByRole('button', { name: `Open ${w.docs.weekendForm.title}` })
      .click();
    const dialog = page.getByRole('dialog', { name: w.docs.weekendForm.title });
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: /Download version 1/ }).click();
    expect((await download).suggestedFilename()).toBe('synthetic.pdf');
    await expect
      .poll(() => auditCount('workforce.document.downloaded', w.docs.weekendForm.id))
      .toBe(before + 1);
  });
});

async function auditCount(action: string, subjectId: string): Promise<number> {
  const res = await db().query<{ n: string }>(
    'SELECT count(*) AS n FROM audit_events WHERE action = $1 AND subject_id = $2',
    [action, subjectId],
  );
  return Number(res.rows[0]?.n ?? 0);
}

test.describe('employee self-service', () => {
  test('My Documents shows own self-visible documents only, and downloads them', async ({
    page,
  }) => {
    await open(page, w.employee, '/my-documents');
    await expect(page.getByRole('heading', { name: 'My documents' })).toBeVisible();
    const list = page.getByRole('main');
    await expect(list.getByText(w.docs.certificate.title)).toBeVisible();
    await expect(list.getByText(w.docs.restrictedSelf.title)).toBeVisible();
    const html = await page.content();
    for (const hidden of ['restricted', 'contract', 'schoolForm', 'weekendForm'] as const) {
      expect(html).not.toContain(w.docs[hidden].title);
      expect(html).not.toContain(w.docs[hidden].id);
    }
    const download = page.waitForEvent('download');
    await list.getByRole('button', { name: `Download ${w.docs.certificate.title}` }).click();
    expect((await download).suggestedFilename()).toBe('synthetic.pdf');
    // A hidden category and another person's document: the same 404.
    const hidden = await page.request.get(
      `/api/v1/me/documents/${w.docs.restricted.id}/versions/${w.docs.restricted.versionId}/content`,
    );
    const other = await page.request.get(
      `/api/v1/me/documents/${w.docs.minorCert.id}/versions/${w.docs.minorCert.versionId}/content`,
    );
    expect([hidden.status(), other.status()]).toEqual([404, 404]);
    // SELF access never reaches /people/:id/documents.
    expect((await page.request.get(`/api/v1/people/${w.people.T.id}/documents`)).status()).toBe(
      403,
    );
    await axe(page);
  });
});

test.describe('upload, versions, verification, archive', () => {
  async function openUpload(page: Page) {
    await documents(page).getByRole('button', { name: 'Upload document' }).click();
    return page.getByRole('dialog', { name: 'Upload a document' });
  }

  async function chooseFile(dialog: Locator, name: string, mimeType: string, buffer: Buffer) {
    await dialog.locator('input[type="file"]').setInputFiles({ name, mimeType, buffer });
  }

  test('validates the form and the file before anything is sent', async ({ page }) => {
    await open(page, w.owner, profile(w.people.S.id));
    await expect(documents(page).getByText('No documents have been added.')).toBeVisible();
    const dialog = await openUpload(page);
    await dialog.getByRole('button', { name: 'Review' }).click();
    await expect(dialog.getByText('Choose a category.')).toBeVisible();
    await expect(dialog.getByText('Enter a title.')).toBeVisible();
    await expect(dialog.getByText('Choose a file.')).toBeVisible();
    await chooseFile(dialog, 'notes.txt', 'text/plain', Buffer.from('plain text'));
    await expect(dialog.getByText('Only PDF, JPEG and PNG files can be uploaded.')).toBeVisible();
    await chooseFile(
      dialog,
      'big.pdf',
      'application/pdf',
      Buffer.concat([syntheticPdf(), Buffer.alloc(10 * 1024 * 1024)]),
    );
    await expect(dialog.getByText(/The limit is 10 MB/)).toBeVisible();
    await dialog
      .getByLabel('Category (required)')
      .selectOption({ label: w.categories.certificates.name });
    await dialog.getByLabel('Title (required)').fill('Synthetic certificate');
    await chooseFile(dialog, 'cert.pdf', 'application/pdf', syntheticPdf());
    await dialog.getByRole('button', { name: 'Review' }).click();
    await expect(dialog.getByText('An expiry date is required.')).toBeVisible();
    await axe(page);
  });

  test('uploads PDF, JPEG and PNG files; a double click stores one document', async ({ page }) => {
    await open(page, w.owner, profile(w.people.S.id));
    for (const [name, mime, buffer] of [
      ['contract.pdf', 'application/pdf', syntheticPdf()],
      ['photo.jpg', 'image/jpeg', syntheticJpeg()],
      ['scan.png', 'image/png', syntheticPng()],
    ] as const) {
      const dialog = await openUpload(page);
      await dialog
        .getByLabel('Category (required)')
        .selectOption({ label: w.categories.contracts.name });
      await dialog.getByLabel('Title (required)').fill(`Upload ${name}`);
      await chooseFile(dialog, name, mime, buffer);
      await expect(dialog.getByText(name, { exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'Review' }).click();
      await expect(
        page
          .getByRole('dialog', { name: 'Review the upload' })
          .getByText(`${name} (`, { exact: false }),
      ).toBeVisible();
      const upload = page
        .getByRole('dialog', { name: 'Review the upload' })
        .getByRole('button', { name: 'Upload', exact: true });
      await upload.dblclick();
      await expect(
        page.getByText(`“Upload ${name}” was uploaded. It starts unverified.`),
      ).toBeVisible();
    }
    // P38C-T4: the list refetches after the last upload; retry the read until it settles
    // (the same expected titles; a missing or extra row still fails after the timeout).
    await expect
      .poll(() => listedTitles(page))
      .toEqual(['Upload contract.pdf', 'Upload photo.jpg', 'Upload scan.png']);
    const stored = await db().query<{ n: string }>(
      `SELECT count(*) AS n FROM workforce_documents WHERE person_id = $1`,
      [w.people.S.id],
    );
    expect(Number(stored.rows[0]?.n)).toBe(3);
  });

  test('upload failures are explained and nothing is claimed as saved', async ({ page }) => {
    await open(page, w.owner, profile(w.people.S.id));
    for (const [status, code, text] of [
      [503, 'SERVICE_UNAVAILABLE', 'Document storage is not available'],
      [429, 'RATE_LIMITED', 'Too many uploads'],
    ] as const) {
      await page.route('**/api/v1/people/*/documents', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({
              status,
              contentType: 'application/problem+json',
              headers: status === 429 ? { 'retry-after': '120' } : {},
              body: JSON.stringify({
                type: 'x',
                title: 't',
                status,
                code,
                detail: 'Synthetic refusal.',
                correlationId: 'c',
              }),
            })
          : route.continue(),
      );
      const dialog = await openUpload(page);
      await dialog
        .getByLabel('Category (required)')
        .selectOption({ label: w.categories.contracts.name });
      await dialog.getByLabel('Title (required)').fill('Refused upload');
      await chooseFile(dialog, 'x.pdf', 'application/pdf', syntheticPdf());
      await dialog.getByRole('button', { name: 'Review' }).click();
      const review = page.getByRole('dialog', { name: 'Review the upload' });
      await review.getByRole('button', { name: 'Upload', exact: true }).click();
      await expect(review.getByText(text)).toBeVisible();
      await expect(page.getByText(/was uploaded\. It starts unverified/)).toHaveCount(0);
      await review.getByRole('button', { name: 'Back' }).click();
      await page
        .getByRole('dialog', { name: 'Upload a document' })
        .getByRole('button', { name: 'Cancel' })
        .click();
      await page.unrouteAll();
    }
    // An interrupted connection: the result is uncertain and a safe check is offered.
    await page.route('**/api/v1/people/*/documents', (route) =>
      route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue(),
    );
    const dialog = await openUpload(page);
    await dialog
      .getByLabel('Category (required)')
      .selectOption({ label: w.categories.contracts.name });
    await dialog.getByLabel('Title (required)').fill('Interrupted upload');
    await chooseFile(dialog, 'y.pdf', 'application/pdf', syntheticPdf());
    await dialog.getByRole('button', { name: 'Review' }).click();
    const review = page.getByRole('dialog', { name: 'Review the upload' });
    await review.getByRole('button', { name: 'Upload', exact: true }).click();
    await expect(review.getByText('The result is uncertain')).toBeVisible();
    await expect(review.getByRole('button', { name: 'Check the latest records' })).toBeVisible();
    await page.unrouteAll();
  });

  test('storage unavailable: documents explain it; qualifications still work', async ({ page }) => {
    await page.route('**/api/v1/people/*/documents*', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          type: 'x',
          title: 'Service unavailable',
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail:
            'Documents are not yet available. Approved storage and malware scanning are required first.',
          correlationId: 'c',
        }),
      }),
    );
    await open(page, w.owner, profile(w.people.T.id));
    await expect(
      documents(page).getByText('Document storage has not been activated'),
    ).toBeVisible();
    await expect(documents(page).getByRole('button', { name: 'Upload document' })).toHaveCount(0);
    await expect(
      qualifications(page).getByRole('button', { name: 'Add qualification' }),
    ).toBeVisible();
    await axe(page);
    await page.unrouteAll();
  });

  test('versions, history and the decision workflow, with separation of duties', async ({
    page,
  }) => {
    const doc = await uploadVia(w.owner, w.people.S.id, {
      categoryId: w.categories.contracts.id,
      title: 'Versioned contract',
    });
    await open(page, w.hr, profile(w.people.S.id));
    await documents(page).getByRole('button', { name: 'Open Versioned contract' }).click();
    let dialog = page.getByRole('dialog', { name: 'Versioned contract' });
    await expect(dialog.getByText('Pending verification').first()).toBeVisible();
    // Verify (HR did not upload it).
    await dialog.getByRole('button', { name: 'Verify v1' }).click();
    let decision = page.getByRole('dialog', { name: 'Verify' });
    await decision.getByRole('button', { name: 'Verify' }).click();
    await expect(decision.getByText('Choose how it was checked.')).toBeVisible();
    await decision
      .getByLabel('Method (required)')
      .selectOption({ label: 'Original document seen in person' });
    await decision.getByRole('button', { name: 'Verify' }).click();
    await expect(page.getByText('Verified: “Versioned contract”, version 1.')).toBeVisible();
    // Revoke needs a note.
    await documents(page).getByRole('button', { name: 'Open Versioned contract' }).click();
    dialog = page.getByRole('dialog', { name: 'Versioned contract' });
    await expect(dialog.getByRole('button', { name: 'Verify v1' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Revoke verification v1' }).click();
    decision = page.getByRole('dialog', { name: 'Revoke verification' });
    await decision
      .getByLabel('Method (required)')
      .selectOption({ label: 'Other (explain in the note)' });
    await decision.getByRole('button', { name: 'Revoke verification' }).click();
    await expect(decision.getByText('A note is required for this decision.')).toBeVisible();
    await decision.getByLabel('Note (required)').fill('Synthetic revocation');
    await decision.getByRole('button', { name: 'Revoke verification' }).click();
    await expect(page.getByText('Revoked: “Versioned contract”, version 1.')).toBeVisible();
    // A new version starts unverified; history keeps version 1 and its decisions.
    await documents(page).getByRole('button', { name: 'Open Versioned contract' }).click();
    dialog = page.getByRole('dialog', { name: 'Versioned contract' });
    await dialog.getByRole('button', { name: 'Add new version' }).click();
    const version = page.getByRole('dialog', { name: 'Add a new version' });
    await expect(version.getByText('Earlier versions stay as they are')).toBeVisible();
    await version
      .locator('input[type="file"]')
      .setInputFiles({ name: 'v2.pdf', mimeType: 'application/pdf', buffer: syntheticPdf('v2') });
    await version.getByRole('button', { name: 'Upload version 2' }).click();
    await expect(
      page.getByText('Version 2 of “Versioned contract” was uploaded. It starts unverified.'),
    ).toBeVisible();
    await documents(page).getByRole('button', { name: 'Open Versioned contract' }).click();
    dialog = page.getByRole('dialog', { name: 'Versioned contract' });
    await expect(dialog.getByText('Version 2 (current)')).toBeVisible();
    await expect(dialog.getByText('Version 1', { exact: true })).toBeVisible();
    await expect(
      dialog.getByRole('listitem').filter({ hasText: 'Version 1' }).getByText('Revoked'),
    ).toBeVisible();
    // HR uploaded version 2: no verify control, and the API refuses a forced attempt.
    await expect(
      dialog.getByText('You uploaded the current version, so someone else must verify it.'),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Verify v2' })).toHaveCount(0);
    const v2 = (
      await db().query<{ id: string }>(
        'SELECT id FROM workforce_document_versions WHERE document_id = $1 AND version_number = 2',
        [doc.id],
      )
    ).rows[0]!.id;
    const forced = await page.request.post(
      `/api/v1/documents/${doc.id}/versions/${v2}/verifications`,
      {
        headers: { 'x-csrf-token': w.hr.session.csrf, origin: WEB_ORIGIN },
        data: { decision: 'VERIFIED', method: 'OTHER' },
      },
    );
    expect(forced.status()).toBe(403);
    await axe(page);
  });

  test('rejection, then archive with a stale version offers to reload', async ({ page }) => {
    const doc = await uploadVia(w.owner, w.people.S.id, {
      categoryId: w.categories.contracts.id,
      title: 'Doubtful scan',
    });
    await open(page, w.hr, profile(w.people.S.id));
    await documents(page).getByRole('button', { name: 'Open Doubtful scan' }).click();
    await page
      .getByRole('dialog', { name: 'Doubtful scan' })
      .getByRole('button', { name: 'Reject v1' })
      .click();
    const reject = page.getByRole('dialog', { name: 'Reject' });
    await reject.getByLabel('Method (required)').selectOption({ label: 'Copy reviewed' });
    await reject.getByLabel('Note (required)').fill('Illegible synthetic scan');
    await reject.getByRole('button', { name: 'Reject' }).click();
    await expect(page.getByText('Rejected: “Doubtful scan”, version 1.')).toBeVisible();
    // Someone else adds a version meanwhile: the archive is refused as stale.
    await documents(page).getByRole('button', { name: 'Open Doubtful scan' }).click();
    expect(await addVersionVia(w.owner, doc.id, 1)).toBe(201);
    await page
      .getByRole('dialog', { name: 'Doubtful scan' })
      .getByRole('button', { name: 'Archive' })
      .click();
    const archive = page.getByRole('dialog', { name: 'Archive this document' });
    await expect(archive.getByText('Archiving keeps the evidence')).toBeVisible();
    await archive.getByLabel('Reason (required)').fill('Superseded (synthetic)');
    await archive.getByRole('button', { name: 'Archive' }).click();
    await expect(archive.getByRole('button', { name: 'Load the latest record' })).toBeVisible();
    await archive.getByRole('button', { name: 'Load the latest record' }).click();
    await documents(page).getByRole('button', { name: 'Open Doubtful scan' }).click();
    await page
      .getByRole('dialog', { name: 'Doubtful scan' })
      .getByRole('button', { name: 'Archive' })
      .click();
    const again = page.getByRole('dialog', { name: 'Archive this document' });
    await again.getByLabel('Reason (required)').fill('Superseded (synthetic)');
    await again.getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByText('“Doubtful scan” was archived.')).toBeVisible();
    await documents(page).getByLabel('Status').selectOption('ARCHIVED');
    // Wait for the reload with the new filter before reading the list.
    await expect.poll(() => listedTitles(page)).toContain('Doubtful scan');
  });
});

test.describe('A14: qualifications, evidence and eligibility', () => {
  test('record, verify with evidence, correct, expire, re-verify; history is kept', async ({
    page,
  }) => {
    const type = await call<{ id: string; name: string }>(
      w.owner,
      'POST',
      '/organization/qualification-types',
      {
        name: `First aid ${Date.now()}`,
        defaultValidityMonths: 24,
      },
    );
    await call(w.owner, 'POST', '/organization/eligibility-requirements', {
      qualificationTypeId: type.id,
      enforcement: 'ADVISORY',
      programId: w.programs.weekend,
      startDate: addDays(today, -10),
    });
    // The Weekend manager records it (and so cannot verify it).
    await open(page, w.weekendManager, profile(w.people.T.id));
    await expect(
      eligibility(page).getByRole('listitem').filter({ hasText: type.name }).getByText('Missing'),
    ).toBeVisible();
    await qualifications(page).getByRole('button', { name: 'Add qualification' }).click();
    const add = page.getByRole('dialog', { name: 'Add a qualification' });
    await add.getByLabel('Qualification type (required)').selectOption({ label: type.name });
    await add.getByLabel('Issuer (optional)').fill('Synthetic Red Crescent');
    await add.getByLabel('Issue date (optional)').fill(addDays(today, -30));
    await add.getByRole('button', { name: 'Add qualification' }).click();
    await expect(page.getByText(`${type.name} was recorded. It starts unverified.`)).toBeVisible();
    const item = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await expect(item.getByText('version 1')).toBeVisible();
    await expect(
      item.getByText('You recorded this qualification, so someone else must verify it.'),
    ).toBeVisible();
    await expect(
      eligibility(page)
        .getByRole('listitem')
        .filter({ hasText: type.name })
        .getByText('Unverified'),
    ).toBeVisible();

    // The School manager verifies: the evidence picker lists only what they may see.
    await open(page, w.schoolManager, profile(w.people.T.id));
    const schoolItem = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await schoolItem.getByRole('button', { name: `Verify: ${type.name}` }).click();
    const verify = page.getByRole('dialog', { name: 'Verify' });
    const evidence = verify.getByRole('group', { name: 'Evidence (optional)' });
    await expect(evidence.getByText(w.docs.certificate.title)).toBeVisible();
    for (const hidden of ['restricted', 'restrictedSelf', 'weekendForm', 'contract'] as const) {
      await expect(evidence.getByText(w.docs[hidden].title)).toHaveCount(0);
    }
    await evidence.getByLabel(new RegExp(w.docs.certificate.title)).check();
    await verify.getByLabel('Method (required)').selectOption({ label: 'Copy reviewed' });
    await verify.getByRole('button', { name: 'Verify' }).click();
    await expect(page.getByText(`Verified: ${type.name}, version 1.`)).toBeVisible();
    // School readers see no Weekend requirement through it (eligibility is narrowed).
    await expect(eligibility(page).getByText(type.name)).toHaveCount(0);

    // Correct (new version, unverified); the version 1 decision stays in the history.
    await open(page, w.weekendManager, profile(w.people.T.id));
    await expect(
      eligibility(page).getByRole('listitem').filter({ hasText: type.name }).getByText('Met'),
    ).toBeVisible();
    const weekendItem = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await weekendItem.getByRole('button', { name: `Correct: ${type.name}` }).click();
    const correct = page.getByRole('dialog', { name: `Correct ${type.name}` });
    await expect(correct.getByText('A correction creates a new version')).toBeVisible();
    await correct.getByLabel('Expiry date').fill(addDays(today, -1));
    await correct.getByLabel('Reason (required)').fill('Expiry corrected (synthetic)');
    await correct.getByRole('button', { name: 'Save correction' }).click();
    await expect(
      page.getByText(`${type.name} was corrected (version 2). It needs verification again.`),
    ).toBeVisible();
    const corrected = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await expect(corrected.getByText('Expired', { exact: true })).toBeVisible();
    await expect(corrected.getByText('Pending verification')).toBeVisible();
    await corrected.getByText(/Verification history/).click();
    await expect(corrected.getByText('(earlier version)')).toBeVisible();
    await expect(
      corrected.getByText(`Evidence you can see: ${w.docs.certificate.title}`, { exact: false }),
    ).toBeVisible();
    await expect(
      eligibility(page)
        .getByRole('listitem')
        .filter({ hasText: type.name })
        .getByText('Expired', { exact: true }),
    ).toBeVisible();

    // Re-verification after another correction (expiring soon), by someone else.
    await corrected.getByRole('button', { name: `Correct: ${type.name}` }).click();
    const again = page.getByRole('dialog', { name: `Correct ${type.name}` });
    await again.getByLabel('Expiry date').fill(addDays(today, 15));
    await again.getByLabel('Reason (required)').fill('Renewed (synthetic)');
    await again.getByRole('button', { name: 'Save correction' }).click();
    // Wait for the saved correction before switching accounts: clearing the session while the
    // request is in flight can lose it (the later verification would then be of version 2).
    await expect(
      page.getByText(`${type.name} was corrected (version 3). It needs verification again.`),
    ).toBeVisible();
    await open(page, w.hr, profile(w.people.T.id));
    const hrItem = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await hrItem.getByRole('button', { name: `Verify: ${type.name}` }).click();
    const reverify = page.getByRole('dialog', { name: 'Verify' });
    await reverify
      .getByLabel('Method (required)')
      .selectOption({ label: 'Confirmed with the issuer' });
    await reverify.getByRole('button', { name: 'Verify' }).click();
    await expect(page.getByText(`Verified: ${type.name}, version 3.`)).toBeVisible();
    await expect(
      eligibility(page)
        .getByRole('listitem')
        .filter({ hasText: type.name })
        .getByText('Expiring soon'),
    ).toBeVisible();
    await axe(page);
  });

  test('archive a qualification with a reason', async ({ page }) => {
    const type = await call<{ id: string; name: string }>(
      w.owner,
      'POST',
      '/organization/qualification-types',
      {
        name: `Safeguarding course ${Date.now()}`,
      },
    );
    await call(w.owner, 'POST', `/people/${w.people.S.id}/qualifications`, {
      qualificationTypeId: type.id,
    });
    await open(page, w.hr, profile(w.people.S.id));
    const item = qualifications(page).getByRole('listitem').filter({ hasText: type.name });
    await item.getByRole('button', { name: `Archive: ${type.name}` }).click();
    const dialog = page.getByRole('dialog', { name: `Archive ${type.name}` });
    await dialog.getByRole('button', { name: 'Archive' }).click();
    await expect(dialog.getByText('Enter a reason.')).toBeVisible();
    await dialog.getByLabel('Reason (required)').fill('Recorded in error (synthetic)');
    await dialog.getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByText(`${type.name} was archived.`)).toBeVisible();
  });
});

test.describe('configuration', () => {
  test('document categories: create, program-visibility warning, restricted locks, conflict', async ({
    page,
  }) => {
    await open(page, w.owner, '/organization/document-categories');
    await page.getByRole('button', { name: 'New category' }).click();
    let dialog = page.getByRole('dialog', { name: 'New document category' });
    await expect(
      dialog.getByLabel('Visible to program managers and supervisors'),
    ).not.toBeChecked();
    await expect(
      dialog.getByText(/including documents added before the person joined or transferred/),
    ).toBeVisible();
    const name = `Training record ${Date.now()}`;
    await dialog.getByLabel('Name (required)').fill(name);
    await dialog.getByRole('button', { name: 'Create category' }).click();
    await expect(page.getByText(`Category “${name}” created.`)).toBeVisible();
    // Enabling program visibility on an existing category asks for confirmation first.
    await page.getByRole('button', { name: `Edit ${name}` }).click();
    dialog = page.getByRole('dialog', { name: `Edit “${name}”` });
    await dialog.getByLabel('Visible to program managers and supervisors').check();
    await dialog
      .getByLabel('Reason for the change (required)')
      .fill('Program managers need these (synthetic)');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(
      dialog.getByText('Allow program visibility for existing documents?'),
    ).toBeVisible();
    await axe(page);
    await dialog.getByRole('button', { name: 'Yes, allow program visibility' }).click();
    await expect(page.getByText(`Category “${name}” saved.`)).toBeVisible();
    // A stale edit offers to load the latest record.
    await page.getByRole('button', { name: `Edit ${name}` }).click();
    dialog = page.getByRole('dialog', { name: `Edit “${name}”` });
    const row = await db().query<{ id: string; version: number }>(
      'SELECT id, version FROM document_categories WHERE name = $1',
      [name],
    );
    await call(w.owner, 'PATCH', `/organization/document-categories/${row.rows[0]!.id}`, {
      version: row.rows[0]!.version,
      reason: 'Meanwhile (synthetic)',
      description: 'Changed meanwhile',
    });
    await dialog.getByLabel('Description (optional)').fill('Mine');
    await dialog.getByLabel('Reason for the change (required)').fill('Synthetic');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByRole('button', { name: 'Load the latest record' })).toBeVisible();

    // An ordinary Admin cannot change a restricted category's classification or visibility.
    await open(page, w.admin, '/organization/document-categories');
    await page.getByRole('button', { name: `Edit ${w.categories.restricted.name}` }).click();
    dialog = page.getByRole('dialog', { name: `Edit “${w.categories.restricted.name}”` });
    await expect(dialog.getByText('Restricted settings are locked')).toBeVisible();
    await expect(dialog.getByLabel('Restricted')).toBeDisabled();
    await expect(
      dialog.getByLabel('Visible to the person themselves (My Documents)'),
    ).toBeDisabled();
  });

  test('qualification types and effective-dated requirements', async ({ page }) => {
    await open(page, w.owner, '/organization/qualification-types');
    await page.getByRole('button', { name: 'New qualification type' }).click();
    const dialog = page.getByRole('dialog', { name: 'New qualification type' });
    const name = `Quran teaching licence ${Date.now()}`;
    await dialog.getByLabel('Name (required)').fill(name);
    await dialog.getByLabel('Default validity in months (optional)').fill('700');
    await dialog.getByRole('button', { name: 'Create qualification type' }).click();
    await expect(
      dialog.getByText('Enter whole months between 1 and 600, or leave it empty.'),
    ).toBeVisible();
    await dialog.getByLabel('Default validity in months (optional)').fill('36');
    await dialog.getByRole('button', { name: 'Create qualification type' }).click();
    await expect(page.getByText(`Qualification type “${name}” created.`)).toBeVisible();
    await expect(page.getByText('Valid 36 months by default').first()).toBeVisible();

    await open(page, w.owner, '/organization/eligibility-requirements');
    await page.getByRole('button', { name: 'New requirement' }).click();
    const req = page.getByRole('dialog', { name: 'New eligibility requirement' });
    await req.getByLabel('Qualification type (required)').selectOption({ label: name });
    await req.getByLabel('Engagement kind').selectOption({ label: 'Employment' });
    await req
      .getByLabel('Scheduling enforcement (required)')
      .selectOption({ label: 'Advisory (warn and acknowledge)' });
    await req.getByLabel('Starts (required)').fill(addDays(today, 1));
    await expect(
      req.getByText(/will be expected for Any position in any program \(Employment only\)/),
    ).toBeVisible();
    await req.getByRole('button', { name: 'Create requirement' }).click();
    await expect(page.getByText(`Requirement for ${name} created.`)).toBeVisible();
    const item = page.getByRole('listitem').filter({ hasText: name });
    await expect(item.getByText('Upcoming')).toBeVisible();
    await item.getByRole('button', { name: `End the requirement for ${name}` }).click();
    const end = page.getByRole('dialog', { name: `End the requirement for ${name}` });
    await end.getByLabel('Last day it applies (required)').fill(addDays(today, 30));
    await end.getByLabel('Reason (required)').fill('Synthetic end');
    await end.getByRole('button', { name: 'End requirement' }).click();
    await expect(page.getByText(`Requirement for ${name} ended.`)).toBeVisible();
    await axe(page);
  });
});

test.describe('expiring report and navigation', () => {
  test('lists only what the caller may see, in rows and totals', async ({ page }) => {
    await open(page, w.owner, '/documents/expiring');
    const table = page.getByRole('table', { name: 'Expiring documents and qualifications' });
    await expect(table.getByText(w.docs.certificate.title)).toBeVisible();
    await expect(table.getByText(w.docs.minorCert.title)).toBeVisible();
    await axe(page);
    await open(page, w.schoolManager, '/documents/expiring');
    await expect(page.getByRole('table').getByText(w.docs.certificate.title)).toBeVisible();
    await expect(page.getByText(w.docs.minorCert.title)).toHaveCount(0);
    await page.getByLabel('Expiring within').selectOption('7');
    await expect(page.getByText(/expiring in the next 7 days/)).toBeVisible();
    await expect(
      page.getByText('Nothing expires in this period.').or(page.getByRole('table')),
    ).toBeVisible();
    // Navigation follows the permissions (usability only).
    await open(page, w.employee, '/');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('link', { name: 'My Documents' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Expiring Documents' })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Document Categories' })).toHaveCount(0);
    await open(page, w.payroll, '/');
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My Documents' }),
    ).toHaveCount(0);
  });

  test('phone layout: the profile sections and dialogs fit', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, w.owner, profile(w.people.T.id));
    // Phones get one card per document instead of the table.
    await expect(documents(page).getByRole('table')).toBeHidden();
    await expect(
      documents(page).getByRole('button', { name: `Open ${w.docs.certificate.title}` }),
    ).toBeVisible();
    await expect(qualifications(page)).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    await documents(page).getByRole('button', { name: 'Upload document' }).click();
    await expect(page.getByRole('dialog', { name: 'Upload a document' })).toBeVisible();
    await axe(page);
  });
});
