import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { type AddressInfo, createServer as createTcpServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

/**
 * C2-F (97-F1, 97-F2): the "Service temporarily unavailable" page in a real browser. The shared
 * e2e servers point at a healthy API, so this suite starts its own production web server
 * (the same build) against a stub API whose `/auth/me` answers 503. Both are started here and
 * stopped by their own process id / handle; nothing else is touched. Synthetic data only: the
 * stub never sees a real session and the cookie value is a fixed placeholder.
 */
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const STUB_WEB_PORT = 3102;
const STUB_WEB_ORIGIN = `http://localhost:${STUB_WEB_PORT}`;
/** The web app directory (the build lives here), whatever directory Playwright was started in. */
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const NEXT_CLI = createRequire(join(WEB_DIR, 'package.json')).resolve('next/dist/bin/next');

/**
 * Refuse to start when something already listens on the port (e.g. an orphan of a killed run),
 * on IPv4 or IPv6 loopback: `localhost` may resolve to either. A family this host does not
 * have (no `::1`) is not a conflict.
 */
async function assertPortFree(port: number): Promise<void> {
  for (const host of ['127.0.0.1', '::1']) {
    await new Promise<void>((resolve, reject) => {
      const probe = createTcpServer();
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          reject(new Error(`port ${port} is already in use; stop that process before this suite`));
        } else if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') {
          resolve();
        } else {
          reject(error);
        }
      });
      probe.listen(port, host, () => probe.close(() => resolve()));
    });
  }
}

let stubApi: Server | undefined;
let web: ChildProcess | undefined;
const stubRequests: string[] = [];

async function waitForWeb(origin: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`stub web server exited (${child.exitCode})`);
    try {
      const res = await fetch(`${origin}/login`, { redirect: 'manual' });
      if (res.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('stub web server did not start within 60 s');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(90_000);
  stubApi = createServer((req, res) => {
    stubRequests.push(`${req.method} ${req.url}`);
    res.writeHead(503, { 'content-type': 'application/problem+json' });
    res.end(JSON.stringify({ status: 503, title: 'Service unavailable' }));
  });
  await new Promise<void>((resolve) => stubApi?.listen(0, '127.0.0.1', resolve));
  const { port } = stubApi.address() as AddressInfo;

  await assertPortFree(STUB_WEB_PORT);
  // The Next.js CLI itself (not a pnpm wrapper), so the recorded pid is the server process.
  web = spawn(
    process.execPath,
    [NEXT_CLI, 'start', '--port', String(STUB_WEB_PORT), '--hostname', 'localhost'],
    {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        API_INTERNAL_URL: `http://127.0.0.1:${port}`,
        WEB_TRUSTED_PROXY_HOPS: '0',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: 'ignore',
    },
  );
  await waitForWeb(STUB_WEB_ORIGIN, web);
});

test.afterAll(async () => {
  const child = web;
  if (child?.pid !== undefined && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    process.kill(child.pid, 'SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL');
  }
  await new Promise<void>((resolve) => (stubApi ? stubApi.close(() => resolve()) : resolve()));
});

test.describe('session check unavailable (API answers 503)', () => {
  test.beforeEach(async ({ context }) => {
    // Any cookie makes the server ask the API; without one the visitor is simply signed out.
    await context.addCookies([
      { name: 'iok_session', value: 'synthetic-placeholder', url: STUB_WEB_ORIGIN },
    ]);
  });

  test('an app page shows the unavailable notice, not sign-in, and passes axe', async ({
    page,
  }) => {
    const before = stubRequests.length;
    await page.goto(`${STUB_WEB_ORIGIN}/`);
    await expect(page).toHaveURL(`${STUB_WEB_ORIGIN}/`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Service temporarily unavailable' }),
    ).toBeVisible();
    await expect(page.getByText('You have not been signed out.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to sign-in' })).toHaveAttribute(
      'href',
      '/login',
    );
    // The web server really asked the (stub) API about the session.
    expect(stubRequests.slice(before)).toContain('GET /api/v1/auth/me');

    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(results.violations).toEqual([]);
  });

  test('both actions are keyboard reachable; "Try again" reloads the same page', async ({
    page,
  }) => {
    await page.goto(`${STUB_WEB_ORIGIN}/`);
    const retry = page.getByRole('button', { name: 'Try again' });
    const signIn = page.getByRole('link', { name: 'Go to sign-in' });
    await expect(retry).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(retry).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(signIn).toBeFocused();

    await retry.focus();
    await Promise.all([page.waitForEvent('load'), page.keyboard.press('Enter')]);
    await expect(page).toHaveURL(`${STUB_WEB_ORIGIN}/`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Service temporarily unavailable' }),
    ).toBeVisible();
  });

  test('"Go to sign-in" opens the sign-in page with the warning and does not loop back', async ({
    page,
    context,
  }) => {
    await page.goto(`${STUB_WEB_ORIGIN}/`);
    await page.getByRole('link', { name: 'Go to sign-in' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${STUB_WEB_ORIGIN}/login`);
    await expect(
      page.getByRole('status').filter({ hasText: 'Service temporarily unavailable' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    // Following the link does not clear the session cookie (nobody is signed out by it).
    const cookies = await context.cookies(STUB_WEB_ORIGIN);
    expect(cookies.find((c) => c.name === 'iok_session')?.value).toBe('synthetic-placeholder');

    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(results.violations).toEqual([]);
  });
});
