'use client';

/**
 * Installable kiosk (IOK Attendance PWA, 2026-12-30). Registers the network-only kiosk service
 * worker (`public/kiosk-sw.js`) for the /kiosk scope only. It caches nothing and queues nothing;
 * Chrome on Android uses it, with the manifest, to install the kiosk as a standalone app.
 *
 * `updateViaCache: 'none'` makes the browser fetch the worker script from the network on every
 * update check (the script is also served `no-store`). Failure is harmless: the kiosk works the
 * same without it, it just cannot be installed as an app.
 */
export const KIOSK_SERVICE_WORKER_URL = '/kiosk-sw.js';
export const KIOSK_SCOPE = '/kiosk';

export interface ServiceWorkerContainerLike {
  register(
    url: string,
    options: { scope: string; updateViaCache: 'none' | 'imports' | 'all' },
  ): Promise<unknown>;
}

/** The browser's container; absent outside secure contexts although the DOM typings declare it. */
function browserServiceWorkers(): ServiceWorkerContainerLike | undefined {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  return navigator.serviceWorker;
}

export async function registerKioskServiceWorker(
  container: ServiceWorkerContainerLike | undefined = browserServiceWorkers(),
): Promise<'registered' | 'unsupported' | 'failed'> {
  if (!container || typeof container.register !== 'function') return 'unsupported';
  try {
    await container.register(KIOSK_SERVICE_WORKER_URL, {
      scope: KIOSK_SCOPE,
      updateViaCache: 'none',
    });
    return 'registered';
  } catch {
    return 'failed';
  }
}
