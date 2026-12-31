import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { trivialPinReason } from '@iok/contracts';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { API_ORIGIN } from './env';
import { closeDb, nextEmployeeId } from './support/fixtures';
import { call } from './support/scoped-world';
import {
  buildKioskWorld,
  type KioskWorld,
  newKioskDevice,
  otherPin,
  revokeKioskDevice,
  suspendKioskDevice,
} from './support/kiosk-world';

/**
 * Phase 4, Batch 4.7A: the attendance kiosk against the real API and the production build of the
 * web app, through the same-origin forwarder. One synthetic tablet (a browser context whose
 * IndexedDB holds the device key) is enrolled once and used by the tests in order. Synthetic
 * Person, synthetic 7-digit employee ID, server-generated PIN, test device only.
 *
 * Viewports: Samsung Galaxy Tab class tablets in CSS pixels, portrait 800×1280 and landscape
 * 1280×800 (FRONTEND-AND-UX §4.4).
 */
const PORTRAIT = { width: 800, height: 1280 };
const LANDSCAPE = { width: 1280, height: 800 };
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe.configure({ mode: 'serial' });
test.setTimeout(90_000);

let world: KioskWorld;
let device: { id: string; code: string };
let context: BrowserContext;
let page: Page;
/** Uncaught errors in the kiosk page: every test must leave none. */
const pageErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  world = await buildKioskWorld();
  device = await newKioskDevice(world);
  context = await browser.newContext({ viewport: PORTRAIT, hasTouch: true });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  await context?.close();
  await closeDb();
});

async function axe(label: string) {
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const found = result.violations.map((v) => `${label}: ${v.id} (${v.nodes.length})`);
  expect(found).toEqual([]);
}

/** No scrolling on the main screens (FRONTEND-AND-UX §4.1). */
async function expectNoScroll() {
  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement ?? document.documentElement;
    return {
      x: el.scrollWidth - window.innerWidth,
      y: el.scrollHeight - window.innerHeight,
    };
  });
  expect(overflow.x).toBeLessThanOrEqual(0);
  expect(overflow.y).toBeLessThanOrEqual(0);
}

async function tap(label: string | RegExp) {
  await page.getByRole('button', { name: label, exact: typeof label === 'string' }).click();
}

async function typeDigits(digits: string) {
  for (const d of digits) await tap(`digit ${d}`);
}

async function signIn(pin = world.pin) {
  await expect(page.getByText('Enter your employee ID')).toBeVisible();
  await typeDigits(world.attendanceNumber);
  await tap('Next');
  await expect(page.getByText('Enter your PIN')).toBeVisible();
  await typeDigits(pin);
  await tap('Confirm');
}

async function identifyAndConfirm() {
  await signIn();
  await expect(page.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
  await expect(page.getByText(world.person.displayName, { exact: true })).toBeVisible();
  await tap("Yes, it's me");
  await expect(page.getByRole('heading', { name: world.person.displayName })).toBeVisible();
}

async function backToPad() {
  await expect(page.getByText('Enter your employee ID')).toBeVisible({ timeout: 10_000 });
}

test('an unregistered tablet shows enrollment only; a wrong code is refused', async () => {
  await page.goto('/kiosk');
  await expect(page.getByRole('heading', { name: 'Set up this attendance kiosk' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'digit 1' })).toHaveCount(0);
  await axe('enroll');
  // A synthetic code in the right alphabet that was never issued.
  await page.getByLabel('Enrollment code').fill('ZZZZZZZZZZ');
  await tap('Set up');
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'This code was not accepted',
  );
});

test('enrollment stores only the non-extractable device key; nothing personal is stored', async () => {
  await page.getByLabel('Enrollment code').fill(device.code.toLowerCase());
  await tap('Set up');
  await backToPad();
  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('iok-kiosk');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(new Error(String(r.error)));
    });
    const value = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const r = db.transaction('device').objectStore('device').get('credential');
      r.onsuccess = () => resolve(r.result as Record<string, unknown>);
      r.onerror = () => reject(new Error(String(r.error)));
    });
    const key = value.privateKey as CryptoKey;
    const exportable = await crypto.subtle.exportKey('pkcs8', key).then(
      () => true,
      () => false,
    );
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const r = db.transaction('device').objectStore('device').getAllKeys();
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(new Error(String(r.error)));
    });
    db.close();
    return {
      fields: Object.keys(value).sort(),
      extractable: key.extractable,
      exportable,
      keys,
      localStorage: localStorage.length,
      sessionStorage: sessionStorage.length,
      cookies: document.cookie,
    };
  });
  expect(stored).toEqual({
    fields: ['credentialVersion', 'deviceId', 'privateKey'],
    extractable: false,
    exportable: false,
    keys: ['credential'],
    localStorage: 0,
    sessionStorage: 0,
    cookies: '',
  });
  await expectNoScroll();
  await axe('pin pad (portrait)');
});

test('a wrong PIN gets the generic message and the PIN is never shown', async () => {
  await typeDigits(world.attendanceNumber);
  await tap('Next');
  const wrong = otherPin(world.pin);
  await typeDigits(wrong);
  // Masked: the digits never appear on screen or in the accessible name.
  await expect(page.getByText(wrong)).toHaveCount(0);
  await expect(page.getByRole('img', { name: '6 digits entered (4 to 6 digits)' })).toBeVisible();
  await tap('Confirm');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'Employee ID or PIN not recognised.',
  );
  await backToPad();
});

test('an all-zero employee ID is refused on the pad with the generic message (no PIN step)', async () => {
  await typeDigits('00000');
  await tap('Next');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'Employee ID or PIN not recognised.',
  );
  await expect(page.getByText('Enter your PIN')).toHaveCount(0);
  await expect(page.getByText('Enter your employee ID')).toBeVisible();
});

/** WCAG contrast ratio of an element's text colour on its background colour (both opaque). */
async function textContrast(name: string): Promise<{ ratio: number; fg: string; bg: string }> {
  return page.getByRole('button', { name, exact: true }).evaluate((el) => {
    const style = getComputedStyle(el);
    const rgb = (c: string) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    };
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const fg = rgb(style.color);
    const bg = rgb(style.backgroundColor);
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return {
      ratio: (hi! + 0.05) / (lo! + 0.05),
      fg: fg.join(','),
      bg: bg.join(','),
    };
  });
}

/** The employee ID field's on-screen box (CSS pixels). */
async function idFieldBox() {
  const box = await page.getByTestId('pad-entry-field').boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

test('hotfix: the employee ID is one fixed-size field; Next and Confirm stay visible in every state', async () => {
  const field = page.getByTestId('pad-entry-field');
  const next = page.getByRole('button', { name: 'Next', exact: true });
  for (const viewport of [PORTRAIT, LANDSCAPE]) {
    await page.setViewportSize(viewport);
    await backToPad();
    if ((await field.textContent()) !== '') await tap('Clear');
    // No native text control: the tablet keyboard cannot open; no digit-count instruction.
    await expect(page.locator('main input, main textarea, main [contenteditable]')).toHaveCount(0);
    await expect(page.getByRole('main').getByText(/digits/)).toHaveCount(0);
    // Empty: nothing shown, Next visible but disabled, its label legible.
    await expect(field).toHaveText('');
    await expect(field).toHaveAccessibleName('Nothing entered');
    await expect(next).toBeVisible();
    await expect(next).toHaveText('Next');
    await expect(next).toBeDisabled();
    expect((await textContrast('Next')).ratio).toBeGreaterThanOrEqual(4.5);
    const empty = await idFieldBox();
    // Partial (leading zeros kept), shortest valid, 8 digits, 10 digits: same field size.
    const sizes = [];
    for (const [digits, enabled] of [
      ['0012', false],
      ['00123', true],
      ['00123456', true],
      ['0012345678', true],
    ] as const) {
      if ((await field.textContent()) !== '') await tap('Clear');
      await typeDigits(digits);
      await expect(field).toHaveText(digits);
      await expect(field).toHaveAccessibleName(`Entered ${digits.split('').join(' ')}`);
      if (enabled) await expect(next).toBeEnabled();
      else await expect(next).toBeDisabled();
      sizes.push(await idFieldBox());
      // The digits fit inside the field (never clipped or wrapped).
      const fits = await field.evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(fits).toBe(true);
    }
    // Same size at every length (the position is compared once the earlier alert is gone).
    for (const box of sizes) {
      expect({ width: box.width, height: box.height }).toEqual({
        width: empty.width,
        height: empty.height,
      });
      expect(box).toEqual(sizes[0]);
    }
    // Enabled: white on brand, legible.
    const enabled = await textContrast('Next');
    expect(enabled.ratio).toBeGreaterThanOrEqual(4.5);
    expect(enabled.fg).toBe('255,255,255');
    // Ten digits: the digit keys are disabled and a hardware key adds nothing.
    await expect(page.getByRole('button', { name: 'digit 1' })).toBeDisabled();
    await page.keyboard.press('9');
    await expect(field).toHaveText('0012345678');
    // Backspace removes one digit; Clear empties the field.
    await tap('Delete last digit');
    await expect(field).toHaveText('001234567');
    await tap('Clear');
    await expect(field).toHaveText('');
    await expect(page.getByRole('button', { name: 'Clear', exact: true })).toBeDisabled();
    await expectNoScroll();
    await axe(`employee ID field (${viewport.width}x${viewport.height})`);

    // A shorter valid ID moves on to the PIN step (whether it exists is only checked with the PIN).
    await typeDigits('00123');
    await tap('Next');
    await expect(page.getByText('Enter your PIN')).toBeVisible();
    const confirm = page.getByRole('button', { name: 'Confirm', exact: true });
    await expect(confirm).toBeVisible();
    await expect(confirm).toHaveText('Confirm');
    await expect(confirm).toBeDisabled();
    expect((await textContrast('Confirm')).ratio).toBeGreaterThanOrEqual(4.5);
    await typeDigits('0000');
    await expect(confirm).toBeEnabled();
    const pinEnabled = await textContrast('Confirm');
    expect(pinEnabled.ratio).toBeGreaterThanOrEqual(4.5);
    expect(pinEnabled.fg).toBe('255,255,255');
    // The PIN stays masked; Clear empties it.
    await expect(page.getByText('0000')).toHaveCount(0);
    await expect(page.getByRole('img', { name: '4 digits entered (4 to 6 digits)' })).toBeVisible();
    await tap('Clear');
    await expect(page.getByRole('img', { name: '0 digits entered (4 to 6 digits)' })).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expectNoScroll();
    await axe(`PIN step (${viewport.width}x${viewport.height})`);
    await tap('Start again');
  }
  await page.setViewportSize(PORTRAIT);
  await backToPad();
});

test('hotfix: while the PIN is checked, Confirm keeps its visible label (loading state)', async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/v1/kiosk/identify', async (route) => {
    await held;
    await route.continue();
  });
  try {
    await typeDigits(world.attendanceNumber);
    await tap('Next');
    await typeDigits(world.pin);
    await tap('Confirm');
    await expect(page.getByRole('status').filter({ hasText: 'Checking…' })).toBeVisible();
    const confirm = page.getByRole('button', { name: 'Confirm', exact: true });
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveText('Confirm');
    expect((await textContrast('Confirm')).ratio).toBeGreaterThanOrEqual(4.5);
  } finally {
    release();
  }
  await expect(page.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
  await page.unroute('**/api/v1/kiosk/identify');
  await tap('Not me');
  await backToPad();
});

test('hotfix: an 8-digit ID with leading zeros and a 10-digit ID identify exactly as typed', async () => {
  const leading = `0${await nextEmployeeId(7)}`;
  const ten = await nextEmployeeId(10);
  for (const employeeId of [leading, ten]) {
    const other = await buildKioskWorld({ employeeId });
    expect(other.attendanceNumber).toBe(employeeId);
    await typeDigits(employeeId);
    await expect(page.getByTestId('pad-entry-field')).toHaveText(employeeId);
    await tap('Next');
    await typeDigits(other.pin);
    await tap('Confirm');
    await expect(page.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
    await expect(page.getByText(other.person.displayName, { exact: true })).toBeVisible();
    await tap('Not me');
    await backToPad();
  }
});

test('identify, confirm identity, clock in: success only after the server confirms', async () => {
  await identifyAndConfirm();
  await expect(page.getByText('Not clocked in.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clock out' })).toHaveCount(0);
  await axe('actions (portrait)');
  await expectNoScroll();
  await tap('Clock in');
  await expect(
    page.getByRole('status').filter({ hasText: /^Clocked in at \d\d:\d\d/ }),
  ).toBeVisible();
  // Automatic return to the PIN pad after the confirmation (5 s).
  await backToPad();
});

test('landscape: clocked-in state offers break and clock-out; breaks round-trip', async () => {
  await page.setViewportSize(LANDSCAPE);
  await identifyAndConfirm();
  await expect(page.getByText(/^You're clocked in since \d\d:\d\d\.$/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clock in' })).toHaveCount(0);
  await expectNoScroll();
  await axe('actions (landscape)');
  await tap('Start break');
  await expect(page.getByRole('status').filter({ hasText: /^Break started at/ })).toBeVisible();
  await tap('Done');
  await identifyAndConfirm();
  await expect(page.getByText(/^On break since/)).toBeVisible();
  await tap('End break');
  await expect(page.getByRole('status').filter({ hasText: /^Break ended at/ })).toBeVisible();
  await tap('Done');
  await page.setViewportSize(PORTRAIT);
});

test('"Not me" returns to the start without recording anything', async () => {
  await signIn();
  await tap('Not me');
  await backToPad();
  await identifyAndConfirm();
  await expect(page.getByText(/^You're clocked in since/)).toBeVisible();
  await tap('Not me / Cancel');
  await backToPad();
});

/** A random non-trivial synthetic PIN of `digits` digits, starting with 0 (generated per run). */
function randomPin(digits: number): string {
  for (;;) {
    const pin = `0${String(randomInt(10 ** (digits - 1))).padStart(digits - 1, '0')}`;
    if (!trivialPinReason(pin, world.attendanceNumber) && pin !== world.pin) return pin;
  }
}

async function setCustomPin(pin: string) {
  await call(
    world.owner,
    'POST',
    `/attendance/identities/${world.person.id}/pin`,
    { reason: 'Synthetic e2e custom PIN', customPin: pin, customPinConfirmation: pin },
    { key: true },
  );
}

test('custom PINs of 4, 5 and 6 digits (leading zero) identify; Confirm waits for 4 digits; the old PIN stops working', async () => {
  let previous = world.pin;
  for (const digits of [4, 5, 6]) {
    const pin = randomPin(digits);
    await setCustomPin(pin);
    await typeDigits(world.attendanceNumber);
    await tap('Next');
    await typeDigits(previous.slice(0, 3));
    // Fewer than 4 digits: Confirm cannot be pressed.
    await expect(page.getByRole('button', { name: 'Confirm', exact: true })).toBeDisabled();
    await expect(page.getByText('4 to 6 digits, then Confirm')).toBeVisible();
    for (let i = 0; i < 3; i++) await tap('Delete last digit');
    // The previous PIN no longer works.
    await typeDigits(previous);
    await tap('Confirm');
    await expect(page.getByRole('main').getByRole('alert')).toHaveText(
      'Employee ID or PIN not recognised.',
    );
    await backToPad();
    await typeDigits(world.attendanceNumber);
    await tap('Next');
    await typeDigits(pin);
    await expect(
      page.getByRole('img', { name: `${digits} digits entered (4 to 6 digits)` }),
    ).toBeVisible();
    // Masked: the digits never appear on screen.
    await expect(page.getByText(pin)).toHaveCount(0);
    await tap('Confirm');
    await expect(page.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
    await tap('Not me');
    await backToPad();
    previous = pin;
  }
  // The suite's PIN again (as a six-digit custom PIN) for the tests that follow.
  await setCustomPin(world.pin);
});

test('no answer after sending: "Not confirmed"; Try again replays the committed result once', async () => {
  await identifyAndConfirm();
  // The request reaches the API and commits, but the answer is lost on the way back.
  let dropped = 0;
  await page.route('**/api/v1/kiosk/actions', async (route) => {
    if (dropped === 0) {
      dropped += 1;
      await route.fetch();
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  await tap('Clock out');
  await expect(page.getByRole('heading', { name: 'Not confirmed' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'Not confirmed — please tap Try again.',
  );
  // A retry refused BEFORE the server looks for the first result (here: throttled at the nonce)
  // proves nothing about the first attempt: it must stay "Not confirmed", never "Not recorded".
  await page.route('**/api/v1/kiosk/nonce', (route) =>
    route.fulfill({
      status: 429,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'urn:iok-hrms:problem:kiosk-throttled',
        title: 'Too many attempts on this device',
        status: 429,
        code: 'KIOSK_THROTTLED',
      }),
    }),
  );
  await tap('Try again');
  await expect(page.getByText('It could not be checked just now.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not confirmed' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not recorded' })).toHaveCount(0);
  await page.unroute('**/api/v1/kiosk/nonce');
  await tap('Try again');
  await expect(page.getByRole('status').filter({ hasText: /^Already recorded at/ })).toBeVisible();
  await page.unroute('**/api/v1/kiosk/actions');
  await tap('Done');
  // Exactly one clock-out was recorded: the Person is not clocked in any more.
  await identifyAndConfirm();
  await expect(page.getByText('Not clocked in.')).toBeVisible();
  await tap('Not me / Cancel');
});

test('unreachable before sending: "Not recorded" and nothing is queued', async () => {
  await identifyAndConfirm();
  await page.route('**/api/v1/kiosk/nonce', (route) => route.abort('internetdisconnected'));
  await tap('Clock in');
  await expect(page.getByRole('heading', { name: 'Not recorded' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'The server could not be reached',
  );
  await page.unroute('**/api/v1/kiosk/nonce');
  await tap('Back to start');
  await identifyAndConfirm();
  await expect(page.getByText('Not clocked in.')).toBeVisible();
  await tap('Not me / Cancel');
  await backToPad();
});

test('inactivity returns to the PIN pad after 20 s and forgets the Person', async () => {
  await identifyAndConfirm();
  // Announced before it happens (FRONTEND-AND-UX §4.5); a touch would extend it.
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: 'Returning to start. Touch the screen to continue.' }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: world.person.displayName })).toBeHidden({
    timeout: 25_000,
  });
  await backToPad();
  await expect(page.getByText(world.person.displayName)).toHaveCount(0);
});

test('the forwarder boundary: session cookies never authenticate kiosk routes', async () => {
  const base = page.url().replace(/\/kiosk$/, '');
  const forged = {
    'content-type': 'application/json',
    'x-kiosk-device': device.id,
    'x-kiosk-credential-version': '1',
    'x-kiosk-nonce': 'n'.repeat(43),
    'x-kiosk-signature': 's'.repeat(86),
  };
  const body = JSON.stringify({ attendanceNumber: world.attendanceNumber, pin: world.pin });
  // A forged signature is refused by the API (the forwarder adds no trust).
  const forgedRes = await page.request.post(`${base}/api/v1/kiosk/identify`, {
    headers: forged,
    data: body,
  });
  expect(forgedRes.status()).toBe(401);
  expect((await forgedRes.json()) as { code: string }).toMatchObject({
    code: 'DEVICE_NOT_REGISTERED',
  });
  // An Owner's session cookie and CSRF token are not relayed to a kiosk route.
  const withSession = await page.request.post(`${base}/api/v1/kiosk/identify`, {
    headers: {
      ...forged,
      cookie: world.owner.session.cookie,
      'x-csrf-token': world.owner.session.csrf,
    },
    data: body,
  });
  expect(withSession.status()).toBe(401);
  expect(withSession.headers()['set-cookie']).toBeUndefined();
  // Non-canonical spellings and query strings never reach the API.
  const upper = await page.request.post(`${base}/api/v1/KIOSK/identify`, {
    headers: forged,
    data: body,
  });
  expect(upper.status()).toBe(404);
  const query = await page.request.post(`${base}/api/v1/kiosk/identify?debug=1`, {
    headers: forged,
    data: body,
  });
  expect(query.status()).toBe(400);
  // Kiosk headers on a web route are dropped: the API sees an unauthenticated request.
  const web = await page.request.get(`${base}/api/v1/auth/me`, { headers: forged });
  expect(web.status()).toBe(401);
  // The API itself still refuses a direct unsigned call (sanity: the API is the authority).
  const direct = await page.request.post(`${API_ORIGIN}/api/v1/kiosk/identify`, {
    headers: { 'content-type': 'application/json' },
    data: body,
  });
  expect(direct.status()).toBe(401);
});

test('a suspended device shows "not registered", keeps its key and recovers when resumed', async () => {
  await suspendKioskDevice(world, device.id, true);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'This device is not registered for attendance' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'digit 1' })).toHaveCount(0);
  // Suspension is reversible: the key must not be offered for removal.
  await expect(page.getByRole('button', { name: 'Set up with a new code' })).toHaveCount(0);
  await suspendKioskDevice(world, device.id, false);
  await tap('Check again');
  await backToPad();
});

test('a revoked device shows "not registered" and no PIN pad', async () => {
  await revokeKioskDevice(world, device.id);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'This device is not registered for attendance' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'digit 1' })).toHaveCount(0);
  await axe('not registered');
  await expectNoScroll();
});
