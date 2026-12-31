import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium, expect, type Page, test } from '@playwright/test';
import { WEB_ORIGIN } from './env';
import { closeDb } from './support/fixtures';
import { buildKioskWorld, type KioskWorld, newKioskDevice } from './support/kiosk-world';

/**
 * Installable kiosk (IOK Attendance PWA, 2026-12-30) against the production web build and the
 * real API. Synthetic Person, device and PIN only.
 *
 * Covers: the manifest (name, short name, icons, start URL, scope, standalone, portrait) and
 * Chromium's own installability check; the network-only service worker (scope /kiosk only, no
 * caches, served no-store, no control over administrative pages); enrollment made before the
 * worker existed survives it; identification still works under the worker; online-only
 * behaviour (offline shows a static "nothing recorded" page); the security headers.
 *
 * Chromium refuses to install from incognito-like contexts, so this suite uses a persistent
 * profile in a temporary directory (deleted afterwards), as a real Chrome profile would be.
 */
const PORTRAIT = { width: 800, height: 1280 };

test.describe.configure({ mode: 'serial' });
test.setTimeout(90_000);

let world: KioskWorld;
let device: { id: string; code: string };
let profile: string;
let context: BrowserContext;
let page: Page;
const pageErrors: string[] = [];

/** (Re)opens the persistent profile, as Chrome reopens the same profile after an update. */
async function launch(serviceWorkers: 'allow' | 'block') {
  await context?.close();
  context = await chromium.launchPersistentContext(profile, {
    viewport: PORTRAIT,
    hasTouch: true,
    baseURL: WEB_ORIGIN,
    serviceWorkers,
  });
  page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (error) => pageErrors.push(error.message));
}

test.beforeAll(async () => {
  world = await buildKioskWorld();
  device = await newKioskDevice(world);
  profile = mkdtempSync(join(tmpdir(), 'iok-kiosk-pwa-'));
  // The previous release had no worker: the profile starts without one.
  await launch('block');
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  await context?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
  await closeDb();
});

async function tap(label: string) {
  await page.getByRole('button', { name: label, exact: true }).click();
}

async function typeDigits(digits: string) {
  for (const d of digits) await tap(`digit ${d}`);
}

const controller = () => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);
const cacheNames = () => page.evaluate(() => caches.keys());

function pngSize(body: Buffer): { width: number; height: number } {
  expect(body.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { width: body.readUInt32BE(16), height: body.readUInt32BE(20) };
}

test('the manifest: IOK Attendance, standalone, portrait, /kiosk start URL and scope, 192 and 512 icons', async () => {
  const res = await page.request.get('/kiosk/manifest.webmanifest');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/application\/manifest\+json/);
  const manifest = (await res.json()) as {
    id: string;
    name: string;
    short_name: string;
    start_url: string;
    scope: string;
    display: string;
    orientation: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };
  expect(manifest).toMatchObject({
    id: '/kiosk',
    name: 'IOK Attendance',
    short_name: 'IOK Attendance',
    start_url: '/kiosk',
    scope: '/kiosk',
    display: 'standalone',
    orientation: 'portrait',
  });
  const sizes = new Set<string>();
  for (const icon of manifest.icons) {
    const img = await page.request.get(icon.src);
    expect(img.status(), icon.src).toBe(200);
    expect(img.headers()['content-type']).toBe('image/png');
    const { width, height } = pngSize(await img.body());
    expect(`${width}x${height}`).toBe(icon.sizes);
    sizes.add(`${icon.sizes}/${icon.purpose}`);
  }
  expect([...sizes].sort()).toEqual(['192x192/any', '512x512/any', '512x512/maskable']);
});

test('only the kiosk links a manifest: administrative pages are not installable', async () => {
  await page.goto('/kiosk');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    'href',
    '/kiosk/manifest.webmanifest',
  );
  for (const path of ['/login', '/attendance/kiosks', '/dashboard']) {
    await page.goto(path);
    await expect(page.locator('link[rel="manifest"]')).toHaveCount(0);
  }
});

test('enrollment made before the worker existed is kept when the worker arrives', async () => {
  // The previous release had no worker: enroll in a profile where none can register.
  await page.goto('/kiosk');
  await expect(page.getByRole('heading', { name: 'Set up this attendance kiosk' })).toBeVisible();
  await page.getByLabel('Enrollment code').fill(device.code);
  await tap('Set up');
  await expect(page.getByText('Enter your employee ID')).toBeVisible({ timeout: 15_000 });
  expect(await controller()).toBeNull();
  // The new release, in the same profile: the worker registers; the device stays enrolled.
  await launch('allow');
  await page.goto('/kiosk');
  await expect(page.getByText('Enter your employee ID')).toBeVisible({ timeout: 15_000 });
  const scope = await page.evaluate(() => navigator.serviceWorker.ready.then((r) => r.scope));
  expect(scope).toBe(`${WEB_ORIGIN}/kiosk`);
  await page.reload();
  await expect(page.getByText('Enter your employee ID')).toBeVisible({ timeout: 15_000 });
  expect(await controller()).toBe(`${WEB_ORIGIN}/kiosk-sw.js`);
  await expect(page.getByRole('heading', { name: 'Set up this attendance kiosk' })).toHaveCount(0);
});

test('Chromium reports the kiosk installable (manifest valid, no installability errors)', async () => {
  await page.goto('/kiosk');
  await expect(page.getByText('Enter your employee ID')).toBeVisible();
  const cdp = await context.newCDPSession(page);
  const manifest = (await cdp.send('Page.getAppManifest')) as {
    url: string;
    errors: { message: string }[];
  };
  expect(manifest.url).toBe(`${WEB_ORIGIN}/kiosk/manifest.webmanifest`);
  expect(manifest.errors).toEqual([]);
  const { installabilityErrors } = (await cdp.send('Page.getInstallabilityErrors')) as {
    installabilityErrors: { errorId: string }[];
  };
  expect(installabilityErrors).toEqual([]);
  await cdp.detach();
});

test('identification still works under the worker; nothing is ever cached', async () => {
  await page.goto('/kiosk');
  await typeDigits(world.attendanceNumber);
  await tap('Next');
  await typeDigits(world.pin);
  await tap('Confirm');
  await expect(page.getByRole('heading', { name: 'Is this you?' })).toBeVisible();
  await tap('Not me');
  await expect(page.getByText('Enter your employee ID')).toBeVisible();
  expect(await cacheNames()).toEqual([]);
});

test('administrative pages are never controlled by the kiosk worker', async () => {
  for (const path of ['/login', '/attendance/kiosks']) {
    await page.goto(path);
    expect(await controller(), path).toBeNull();
  }
});

test('headers: the worker script is never cached; the kiosk keeps its CSP and no-store', async () => {
  const sw = await page.request.get('/kiosk-sw.js');
  expect(sw.status()).toBe(200);
  expect(sw.headers()['content-type']).toMatch(/javascript/);
  expect(sw.headers()['cache-control']).toBe('no-store');
  const body = await sw.text();
  for (const forbidden of ['caches.', 'indexedDB', 'localStorage', 'sync', 'periodicsync']) {
    expect(body, forbidden).not.toContain(forbidden);
  }
  const kiosk = await page.request.get('/kiosk');
  const csp = kiosk.headers()['content-security-policy'] ?? '';
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  expect(csp).toContain("worker-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("connect-src 'self'");
  expect(kiosk.headers()['cache-control']).toBe('no-store');
  expect(kiosk.headers()['x-frame-options']).toBe('DENY');
  expect(kiosk.headers()['x-content-type-options']).toBe('nosniff');
});

test('online only: offline shows "No connection, nothing recorded", no queue; back online recovers', async () => {
  await page.goto('/kiosk');
  await expect(page.getByText('Enter your employee ID')).toBeVisible();
  await context.setOffline(true);
  try {
    await page.goto('/kiosk').catch(() => undefined);
    await expect(page.getByRole('heading', { name: 'No connection' })).toBeVisible();
    await expect(
      page.getByText('This kiosk works online only. Nothing was recorded.'),
    ).toBeVisible();
  } finally {
    await context.setOffline(false);
  }
  await page.goto('/kiosk');
  await expect(page.getByText('Enter your employee ID')).toBeVisible({ timeout: 15_000 });
  expect(await cacheNames()).toEqual([]);
});
