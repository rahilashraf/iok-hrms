import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { closeDb } from './support/fixtures';
import { buildKioskWorld, type KioskWorld, newKioskDevice } from './support/kiosk-world';

/**
 * Initial deployment, B2: kiosk tablet reliability against the real API and the production build.
 * The browser's storage-persistence and screen wake-lock APIs are replaced by recording fakes
 * (headless Chromium has no screen to keep awake and decides persistence by its own heuristics),
 * so each test controls what the "browser" grants. Synthetic Person, PIN and test devices only.
 *
 * Checked: what the kiosk asks for and when; recovery after the browser releases the lock (page
 * hidden, screen off); refusal and missing support never block attendance; nothing is stored.
 */
const PORTRAIT = { width: 800, height: 1280 };

test.describe.configure({ mode: 'serial' });
test.setTimeout(90_000);

type Mode = 'grant' | 'refuse' | 'unsupported';

/** Installed before any page script: fake APIs that record calls in `window.__b2`. */
function installFakes(mode: Mode) {
  interface Sentinel {
    released: boolean;
    listeners: (() => void)[];
    release(): Promise<void>;
    addEventListener(type: string, listener: () => void): void;
  }
  const state = {
    persistCalls: 0,
    wakeRequests: 0,
    sentinels: [] as Sentinel[],
    refuseWake: mode === 'refuse',
  };
  (window as unknown as { __b2: typeof state }).__b2 = state;

  if (mode === 'unsupported') {
    Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
    Object.defineProperty(navigator.storage, 'persisted', { value: undefined, configurable: true });
    return;
  }
  Object.defineProperty(navigator.storage, 'persisted', {
    value: () => Promise.resolve(false),
    configurable: true,
  });
  Object.defineProperty(navigator.storage, 'persist', {
    value: () => {
      state.persistCalls += 1;
      return Promise.resolve(mode === 'grant');
    },
    configurable: true,
  });
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: {
      request: (type: string) => {
        state.wakeRequests += 1;
        if (type !== 'screen' || state.refuseWake) {
          return Promise.reject(new DOMException('refused', 'NotAllowedError'));
        }
        const sentinel: Sentinel = {
          released: false,
          listeners: [],
          release() {
            if (!sentinel.released) {
              sentinel.released = true;
              for (const l of sentinel.listeners) l();
            }
            return Promise.resolve();
          },
          addEventListener(_type: string, listener: () => void) {
            sentinel.listeners.push(listener);
          },
        };
        state.sentinels.push(sentinel);
        return Promise.resolve(sentinel);
      },
    },
  });
}

interface B2State {
  persistCalls: number;
  wakeRequests: number;
  held: number;
}

async function b2(page: Page): Promise<B2State> {
  return page.evaluate(() => {
    const s = (
      window as unknown as {
        __b2: { persistCalls: number; wakeRequests: number; sentinels: { released: boolean }[] };
      }
    ).__b2;
    return {
      persistCalls: s.persistCalls,
      wakeRequests: s.wakeRequests,
      held: s.sentinels.filter((x) => !x.released).length,
    };
  });
}

/** The browser releases the lock (screen off) and the page becomes hidden, then visible. */
async function hideAndShow(page: Page) {
  await page.evaluate(() => {
    const setVisibility = (value: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    setVisibility('hidden');
    const s = (window as unknown as { __b2: { sentinels: { release(): Promise<void> }[] } }).__b2;
    for (const sentinel of s.sentinels) void sentinel.release();
    return new Promise<void>((resolve) => setTimeout(resolve, 50)).then(() =>
      setVisibility('visible'),
    );
  });
}

let world: KioskWorld;
const contexts: BrowserContext[] = [];
const pageErrors: string[] = [];

test.beforeAll(async () => {
  world = await buildKioskWorld();
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  await closeDb();
});

async function enrolledKiosk(browser: Browser, mode: Mode): Promise<Page> {
  const device = await newKioskDevice(world);
  const context = await browser.newContext({ viewport: PORTRAIT, hasTouch: true });
  contexts.push(context);
  await context.addInitScript(installFakes, mode);
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto('/kiosk');
  await expect(page.getByRole('heading', { name: 'Set up this attendance kiosk' })).toBeVisible();
  // Nothing is requested before the tablet is enrolled.
  const root = page.locator('[data-wake-lock]');
  await expect(root).toHaveAttribute('data-wake-lock', 'off');
  await expect(root).toHaveAttribute('data-storage-persistence', 'unknown');
  expect(await b2(page)).toEqual({ persistCalls: 0, wakeRequests: 0, held: 0 });
  await page.getByLabel('Enrollment code').fill(device.code);
  await page.getByRole('button', { name: 'Set up', exact: true }).click();
  await expect(page.getByText('Enter your attendance number')).toBeVisible({ timeout: 10_000 });
  return page;
}

test('granted: storage is made persistent and the screen is kept on after enrollment', async ({
  browser,
}) => {
  const page = await enrolledKiosk(browser, 'grant');
  const root = page.locator('[data-wake-lock]');
  await expect(root).toHaveAttribute('data-storage-persistence', 'persisted');
  await expect(root).toHaveAttribute('data-wake-lock', 'active');
  expect(await b2(page)).toEqual({ persistCalls: 1, wakeRequests: 1, held: 1 });

  // Screen off / page hidden: the browser releases the lock; it is taken again when visible.
  await hideAndShow(page);
  await expect(root).toHaveAttribute('data-wake-lock', 'active');
  expect(await b2(page)).toMatchObject({ wakeRequests: 2, held: 1 });

  // A reload (tablet restart of the page) keeps the enrollment and asks again.
  await page.reload();
  await expect(page.getByText('Enter your attendance number')).toBeVisible({ timeout: 10_000 });
  await expect(root).toHaveAttribute('data-wake-lock', 'active');
  await expect(root).toHaveAttribute('data-storage-persistence', 'persisted');
});

test('refused: the kiosk keeps working; the next touch asks for the wake lock again', async ({
  browser,
}) => {
  const page = await enrolledKiosk(browser, 'refuse');
  const root = page.locator('[data-wake-lock]');
  await expect(root).toHaveAttribute('data-storage-persistence', 'not-persisted');
  await expect(root).toHaveAttribute('data-wake-lock', 'inactive');
  const before = await b2(page);
  expect(before.held).toBe(0);

  // The browser now allows it (for example battery saver turned off): a touch recovers.
  await page.evaluate(() => {
    (window as unknown as { __b2: { refuseWake: boolean } }).__b2.refuseWake = false;
  });
  await page.getByRole('button', { name: 'digit 1' }).click();
  await expect(root).toHaveAttribute('data-wake-lock', 'active');
  expect((await b2(page)).held).toBe(1);
  // The digit was still entered: attendance input is never blocked.
  await expect(page.getByRole('button', { name: 'Next' })).toBeVisible();
});

test('unsupported: no error, attendance input still offered', async ({ browser }) => {
  const page = await enrolledKiosk(browser, 'unsupported');
  const root = page.locator('[data-wake-lock]');
  await expect(root).toHaveAttribute('data-storage-persistence', 'unsupported');
  await expect(root).toHaveAttribute('data-wake-lock', 'unsupported');
  await expect(page.getByRole('button', { name: 'digit 1' })).toBeEnabled();
});
