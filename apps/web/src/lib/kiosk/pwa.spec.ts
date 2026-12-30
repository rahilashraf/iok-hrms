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
});
