import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { buildDocumentsWorld, type DocumentsWorld } from './support/documents-world';
import { closeDb } from './support/fixtures';
import { useSession, settled } from './support/ui';

/**
 * Phase 2, Batch 2.13: one accessibility sweep (axe-core, WCAG 2.0/2.1/2.2 A and AA, the same
 * tags as the Phase 1 suite) over every Phase 2 page, as the readers who use them, at desktop
 * and phone widths, with real data from the API, plus reflow at 320 CSS px (WCAG 1.4.10). Pages'
 * dialogs are swept in the domain suites (organization, workforce, scoped-ui and
 * workforce-documents). Automated rules cover only part of WCAG; screen-reader and
 * assistive-technology checks remain manual (docs/phase-2/PHASE-2-ACCEPTANCE.md).
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);
test.afterAll(async () => {
  await closeDb();
});

let w: DocumentsWorld;

async function check(page: Page, label: string, failures: string[]) {
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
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

/** Every Phase 2 page, and the reader who uses it. */
function pages(): { who: keyof DocumentsWorld; path: string }[] {
  const T = w.people.T.id;
  return [
    { who: 'owner', path: '/organization' },
    { who: 'owner', path: '/organization/programs' },
    { who: 'owner', path: `/organization/programs/${w.programs.school}` },
    { who: 'owner', path: '/organization/positions' },
    { who: 'owner', path: '/organization/work-locations' },
    { who: 'owner', path: '/organization/legal-employer' },
    { who: 'owner', path: '/organization/document-categories' },
    { who: 'owner', path: '/organization/qualification-types' },
    { who: 'owner', path: '/organization/eligibility-requirements' },
    { who: 'owner', path: '/workforce' },
    { who: 'owner', path: '/workforce/new' },
    { who: 'owner', path: '/workforce/assignments' },
    { who: 'owner', path: `/workforce/people/${T}` },
    { who: 'owner', path: '/documents/expiring' },
    { who: 'schoolManager', path: '/team' },
    { who: 'schoolManager', path: `/workforce/people/${T}` },
    { who: 'supervisor', path: '/team' },
    { who: 'employee', path: '/my-record' },
    { who: 'employee', path: '/my-documents' },
  ];
}

test.beforeAll(async () => {
  w = await buildDocumentsWorld();
});

for (const [viewport, size] of Object.entries(VIEWPORTS)) {
  test(`every Phase 2 page is accessible (${viewport})`, async ({ browser }) => {
    // Each test asserts its own violations, so it can run alone (for example with --grep).
    const failures: string[] = [];
    for (const { who, path } of pages()) {
      const account = w[who] as { cookieValue: string };
      const context = await browser.newContext({ viewport: size });
      const page = await context.newPage();
      await useSession(page, account.cookieValue);
      await page.goto(path);
      await check(page, `${viewport} ${String(who)} ${path}`, failures);
      await context.close();
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
}

test('every Phase 2 page reflows at 320 CSS px without horizontal scrolling (WCAG 1.4.10)', async ({
  browser,
}) => {
  for (const { who, path } of pages()) {
    const account = w[who] as { cookieValue: string };
    const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const page = await context.newPage();
    await useSession(page, account.cookieValue);
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect.soft(overflow, `${String(who)} ${path}`).toBe(false);
    await context.close();
  }
});
