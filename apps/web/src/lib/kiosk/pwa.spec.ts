import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KIOSK_SCOPE, KIOSK_SERVICE_WORKER_URL, registerKioskServiceWorker } from './pwa';

describe('kiosk service worker registration (IOK Attendance PWA)', () => {
  it('registers the network-only worker for the /kiosk scope, bypassing the HTTP cache', async () => {
    const register = vi.fn(() => Promise.resolve({}));
    await expect(registerKioskServiceWorker({ register })).resolves.toBe('registered');
    expect(register).toHaveBeenCalledWith('/kiosk-sw.js', {
      scope: '/kiosk',
      updateViaCache: 'none',
    });
    expect(KIOSK_SERVICE_WORKER_URL).toBe('/kiosk-sw.js');
    expect(KIOSK_SCOPE).toBe('/kiosk');
  });

  it('is harmless when unsupported or refused (the kiosk works the same)', async () => {
    await expect(registerKioskServiceWorker(undefined)).resolves.toBe('unsupported');
    const register = vi.fn(() => Promise.reject(new Error('SecurityError')));
    await expect(registerKioskServiceWorker({ register })).resolves.toBe('failed');
  });

  it('no other top-level path starts with "kiosk", so the /kiosk scope covers only the kiosk', () => {
    // A scope is a path prefix: a future /kiosks or /kiosk-admin page would fall inside the
    // installed app and the worker's scope (review B1). Route groups "(x)" and private "_x"
    // folders add no URL segment.
    const app = join(__dirname, '../../app');
    const firstSegments = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('_'))
        .flatMap((e) => (/^\(.*\)$/.test(e.name) ? firstSegments(join(dir, e.name)) : [e.name]));
    const routes = firstSegments(app).filter((n) => n.toLowerCase().startsWith('kiosk'));
    expect(routes).toEqual(['kiosk']);
    const publicFiles = readdirSync(join(__dirname, '../../../public')).filter((n) =>
      n.toLowerCase().startsWith('kiosk'),
    );
    expect(publicFiles.sort()).toEqual(['kiosk', 'kiosk-sw.js']);
  });
});
