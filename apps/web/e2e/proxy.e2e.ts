import { expect, test } from '@playwright/test';
import { closeDb, createAccount } from './support/fixtures';
import { expectDashboard, fillLogin } from './support/ui';

test.afterAll(async () => {
  await closeDb();
});

test.describe('same-origin API forwarding', () => {
  test('relays the session cookie, CSRF protection and problem+json errors', async ({
    page,
    context,
  }) => {
    const user = await createAccount(['EMPLOYEE'], { displayName: 'Proxy User' });
    await fillLogin(page, user);
    await expectDashboard(page, 'Proxy User');
    const cookie = (await context.cookies()).find((c) => c.name === 'iok_session');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Lax');

    // From the page: a state-changing request without the CSRF token is refused by the API.
    const noCsrf = await page.evaluate(async () => {
      const res = await fetch('/api/v1/auth/sessions/revoke-others', { method: 'POST' });
      const body = (await res.json()) as { code: string };
      return { status: res.status, type: res.headers.get('content-type'), body };
    });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.type).toContain('application/problem+json');
    expect(noCsrf.body.code).toBe('CSRF_REJECTED');

    // With the session's CSRF token it succeeds.
    const withCsrf = await page.evaluate(async () => {
      const me = (await (await fetch('/api/v1/auth/me')).json()) as { csrfToken: string };
      const res = await fetch('/api/v1/auth/sessions/revoke-others', {
        method: 'POST',
        headers: { 'x-csrf-token': me.csrfToken },
      });
      return { status: res.status, cache: res.headers.get('cache-control') };
    });
    expect(withCsrf).toEqual({ status: 200, cache: 'no-store' });

    // A cross-site Origin is refused (the proxy forwards Origin; the API decides).
    const crossSite = await context.request.post('/api/v1/auth/logout', {
      headers: { origin: 'https://attacker.example' },
    });
    expect(crossSite.status()).toBe(403);
    expect(((await crossSite.json()) as { code: string }).code).toBe('CSRF_REJECTED');
  });

  test('is not an open proxy: only plain /api/v1 paths and known methods', async ({ request }) => {
    for (const path of [
      '/api/v1/..%2f..%2fetc',
      '/api/v1/%2e%2e/health/live',
      '/api/v1/health%2flive',
    ]) {
      const res = await request.get(path);
      expect([400, 404]).toContain(res.status());
    }
    const options = await request.fetch('/api/v1/health/live', { method: 'OPTIONS' });
    expect(options.status()).not.toBe(200);
    const live = await request.get('/api/v1/health/live');
    expect(live.status()).toBe(200);
    expect(live.headers()['cache-control']).toBe('no-store');
  });

  test('pages carry a nonce-based CSP and are not cached', async ({ request }) => {
    const res = await request.get('/login');
    const csp = res.headers()['content-security-policy'] ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers()['cache-control']).toBe('no-store');
    expect(res.headers()['referrer-policy']).toBe('no-referrer');
  });
});
