import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, type Page, test } from '@playwright/test';
import {
  addVersionVia,
  buildDocumentsWorld,
  type DocumentsWorld,
  syntheticPdf,
} from './support/documents-world';
import { closeDb } from './support/fixtures';
import { addDays, call, today } from './support/scoped-world';
import { useSession } from './support/ui';

/**
 * Screenshot evidence for docs/screenshots/phase-2/batch-2.11: documents, uploads, versions,
 * verification, qualifications, eligibility, configuration, the expiring report, My Documents
 * and the storage-unavailable state, from the running app and API on a disposable database.
 * Every person, document and file is synthetic; no password, token or code appears.
 */
const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../docs/screenshots/phase-2/batch-2.11',
);
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;
type ViewportName = keyof typeof VIEWPORTS;

test.describe.configure({ mode: 'serial' });
test.setTimeout(400_000);
test.afterAll(async () => {
  await closeDb();
});

let w: DocumentsWorld;

async function pageFor(browser: Browser, viewport: ViewportName, cookie: string) {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], deviceScaleFactor: 2 });
  const page = await context.newPage();
  await useSession(page, cookie);
  return { context, page };
}

async function shot(page: Page, name: string, viewport: ViewportName, full = true) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(OUT, `${name}-${viewport}.png`),
    animations: 'disabled',
    caret: 'hide',
    fullPage: full,
  });
}

const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

test('Batch 2.11 screenshots', async ({ browser }) => {
  w = await buildDocumentsWorld();
  // A second version and a verification, so the history has content.
  const added = await addVersionVia(w.owner, w.docs.certificate.id, 1, {
    expiresOn: addDays(today, 400),
  });
  if (added !== 201) throw new Error(`fixture version upload failed: ${added}`);
  await call(
    w.hr,
    'POST',
    `/documents/${w.docs.contract.id}/versions/${w.docs.contract.versionId}/verifications`,
    {
      decision: 'VERIFIED',
      method: 'ORIGINAL_SIGHTED',
    },
  );
  const type = await call<{ id: string; name: string }>(
    w.owner,
    'POST',
    '/organization/qualification-types',
    {
      name: `First aid (synthetic ${Date.now() % 1000})`,
      defaultValidityMonths: 36,
    },
  );
  await call(w.owner, 'POST', '/organization/eligibility-requirements', {
    qualificationTypeId: type.id,
    enforcement: 'ADVISORY',
    programId: w.programs.weekend,
    startDate: addDays(today, -10),
    note: 'Weekend helpers need current first aid.',
  });
  const q = await call<{ id: string }>(w.owner, 'POST', `/people/${w.people.T.id}/qualifications`, {
    qualificationTypeId: type.id,
    issuer: 'Synthetic Red Crescent',
    issuedOn: addDays(today, -60),
  });
  await call(w.hr, 'POST', `/qualifications/${q.id}/verifications`, {
    qualificationVersion: 1,
    decision: 'VERIFIED',
    method: 'COPY_REVIEWED',
    evidenceVersionIds: [w.docs.contract.versionId],
  });
  const profile = `/workforce/people/${w.people.T.id}`;

  for (const viewport of ['desktop', 'mobile'] as const) {
    const { context, page } = await pageFor(browser, viewport, w.owner.cookieValue);
    await page.goto(profile);
    await region(page, 'Documents').scrollIntoViewIfNeeded();
    await shot(page, '01-person-documents-qualifications-eligibility', viewport);

    await region(page, 'Documents').getByRole('button', { name: 'Upload document' }).click();
    const upload = page.getByRole('dialog', { name: 'Upload a document' });
    await shot(page, '02-upload-dialog', viewport, false);
    await upload.getByRole('button', { name: 'Review' }).click();
    await upload
      .locator('input[type="file"]')
      .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('plain') });
    await shot(page, '03-upload-validation', viewport, false);
    await upload
      .getByLabel('Category (required)')
      .selectOption({ label: w.categories.contracts.name });
    await upload.getByLabel('Title (required)').fill('Synthetic volunteer agreement');
    await upload.locator('input[type="file"]').setInputFiles({
      name: 'agreement.pdf',
      mimeType: 'application/pdf',
      buffer: syntheticPdf(),
    });
    await upload.getByRole('button', { name: 'Review' }).click();
    await shot(page, '04-upload-review', viewport, false);
    await page
      .getByRole('dialog', { name: 'Review the upload' })
      .getByRole('button', { name: 'Back' })
      .click();
    await page
      .getByRole('dialog', { name: 'Upload a document' })
      .getByRole('button', { name: 'Cancel' })
      .click();

    await region(page, 'Documents')
      .getByRole('button', { name: `Open ${w.docs.certificate.title}` })
      .click();
    await shot(page, '05-document-details-versions', viewport, false);
    await page.keyboard.press('Escape');

    await region(page, 'Qualifications')
      .getByText(/Verification history/)
      .first()
      .click();
    await region(page, 'Qualifications').scrollIntoViewIfNeeded();
    await shot(page, '06-qualifications', viewport);
    await region(page, 'Qualifications')
      .getByRole('button', { name: /^Correct:/ })
      .first()
      .click();
    await shot(page, '07-qualification-correction', viewport, false);
    await page.keyboard.press('Escape');
    await context.close();
  }

  for (const viewport of ['desktop', 'mobile'] as const) {
    // A verifier (not the uploader) sees the decision dialog.
    const { context, page } = await pageFor(browser, viewport, w.hr.cookieValue);
    await page.goto(profile);
    await region(page, 'Documents')
      .getByRole('button', { name: `Open ${w.docs.certificate.title}` })
      .click();
    await page
      .getByRole('dialog', { name: w.docs.certificate.title })
      .getByRole('button', { name: /^Verify v/ })
      .click();
    await page
      .getByRole('dialog', { name: 'Verify' })
      .getByLabel('Method (required)')
      .selectOption({ label: 'Original document seen in person' });
    await shot(page, '08-verification-dialog', viewport, false);
    await context.close();

    // Eligibility as the Weekend manager (narrowed to covered work).
    const weekend = await pageFor(browser, viewport, w.weekendManager.cookieValue);
    await weekend.page.goto(profile);
    await region(weekend.page, 'Eligibility').scrollIntoViewIfNeeded();
    await shot(weekend.page, '09-eligibility-weekend-manager', viewport);
    await weekend.context.close();

    const config = await pageFor(browser, viewport, w.owner.cookieValue);
    await config.page.goto('/organization/document-categories');
    await shot(config.page, '10-document-categories', viewport);
    await config.page.getByRole('button', { name: `Edit ${w.categories.contracts.name}` }).click();
    const edit = config.page.getByRole('dialog', { name: `Edit “${w.categories.contracts.name}”` });
    await edit.getByLabel('Visible to program managers and supervisors').check();
    await edit.getByLabel('Reason for the change (required)').fill('Screenshot only');
    await edit.getByRole('button', { name: 'Save' }).click();
    await shot(config.page, '11-program-visibility-warning', viewport, false);
    await edit.getByRole('button', { name: 'Cancel' }).click();
    await config.page.goto('/organization/qualification-types');
    await shot(config.page, '12-qualification-types', viewport);
    await config.page.goto('/organization/eligibility-requirements');
    await shot(config.page, '13-eligibility-requirements', viewport);
    await config.page.goto('/documents/expiring');
    await shot(config.page, '14-expiring-report', viewport);
    await config.context.close();

    const employee = await pageFor(browser, viewport, w.employee.cookieValue);
    await employee.page.goto('/my-documents');
    await shot(employee.page, '15-my-documents', viewport);
    await employee.context.close();

    const unavailable = await pageFor(browser, viewport, w.owner.cookieValue);
    await unavailable.page.route('**/api/v1/people/*/documents*', (route) =>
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
          correlationId: 'synthetic',
        }),
      }),
    );
    await unavailable.page.goto(profile);
    await region(unavailable.page, 'Documents').scrollIntoViewIfNeeded();
    await shot(unavailable.page, '16-storage-unavailable', viewport);
    await unavailable.context.close();
  }
});
