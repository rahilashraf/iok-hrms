/**
 * Tablet reliability for the attendance kiosk (initial deployment, B2).
 *
 * - Storage persistence: the device key lives in IndexedDB (device-store.ts). Without persistent
 *   storage the browser may evict it under storage pressure, and the tablet would silently need
 *   re-enrollment. We ask once per load; the browser decides. Refusal or no support is reported,
 *   never treated as an error: the kiosk keeps working.
 * - Screen wake lock: keeps the screen on while the kiosk is enrolled, so a pinned tablet does not
 *   fall to the lock screen. The browser releases the lock whenever the page is hidden; it is
 *   re-acquired when the page becomes visible again and on the next touch. Without support, the
 *   device's own screen-timeout setting is the fallback (runbook).
 *
 * Neither feature touches personal data or the device key. Nothing here works offline: the kiosk
 * still records nothing without a connection (P4-D8).
 */

export type StoragePersistence = 'persisted' | 'not-persisted' | 'unsupported';

interface StorageLike {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

/** Ask the browser to keep this site's storage (including the device key). Never throws. */
export async function requestStoragePersistence(
  storage: StorageLike | undefined = globalThis.navigator?.storage,
): Promise<StoragePersistence> {
  if (!storage || typeof storage.persisted !== 'function') return 'unsupported';
  try {
    if (await storage.persisted()) return 'persisted';
    if (typeof storage.persist !== 'function') return 'not-persisted';
    return (await storage.persist()) ? 'persisted' : 'not-persisted';
  } catch {
    return 'not-persisted';
  }
}

export type WakeLockStatus = 'unsupported' | 'active' | 'inactive';

interface SentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

interface WakeLockLike {
  request(type: 'screen'): Promise<SentinelLike>;
}

interface DocumentLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

interface TargetLike {
  addEventListener(type: 'pointerdown', listener: () => void, capture: boolean): void;
  removeEventListener(type: 'pointerdown', listener: () => void, capture: boolean): void;
}

export interface WakeLockOptions {
  readonly wakeLock?: WakeLockLike | undefined;
  readonly document?: DocumentLike;
  readonly touchTarget?: TargetLike;
  readonly onChange?: (status: WakeLockStatus) => void;
}

/**
 * Hold a screen wake lock while started. Re-acquires after the browser releases it (page hidden,
 * screen off, battery saver) when the page is visible again, or on the next touch.
 */
export class ScreenWakeLock {
  private readonly wakeLock: WakeLockLike | undefined;
  private readonly doc: DocumentLike | undefined;
  private readonly target: TargetLike | undefined;
  private readonly onChange: (status: WakeLockStatus) => void;
  private sentinel: SentinelLike | null = null;
  private wanted = false;
  private pending: Promise<void> | null = null;
  private current: WakeLockStatus;

  constructor(options: WakeLockOptions = {}) {
    const nav = globalThis.navigator as (Navigator & { wakeLock?: WakeLockLike }) | undefined;
    this.wakeLock = 'wakeLock' in options ? options.wakeLock : nav?.wakeLock;
    this.doc = options.document ?? globalThis.document;
    this.target = options.touchTarget ?? globalThis.window;
    this.onChange = options.onChange ?? (() => undefined);
    this.current = this.wakeLock ? 'inactive' : 'unsupported';
  }

  get status(): WakeLockStatus {
    return this.current;
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.onChange(this.current);
    if (!this.wakeLock) return;
    this.doc?.addEventListener('visibilitychange', this.onVisibility);
    this.target?.addEventListener('pointerdown', this.onTouch, true);
    void this.acquire();
  }

  async stop(): Promise<void> {
    if (!this.wanted) return;
    this.wanted = false;
    this.doc?.removeEventListener('visibilitychange', this.onVisibility);
    this.target?.removeEventListener('pointerdown', this.onTouch, true);
    await this.pending;
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (sentinel && !sentinel.released) await sentinel.release().catch(() => undefined);
    if (this.wakeLock) this.set('inactive');
  }

  private readonly onVisibility = (): void => {
    if (this.doc?.visibilityState === 'visible') void this.acquire();
  };

  private readonly onTouch = (): void => {
    if (this.current !== 'active') void this.acquire();
  };

  private acquire(): Promise<void> {
    if (!this.wakeLock || !this.wanted) return Promise.resolve();
    if (this.sentinel && !this.sentinel.released) return Promise.resolve();
    if (this.doc && this.doc.visibilityState !== 'visible') return Promise.resolve();
    if (this.pending) return this.pending;
    const lock = this.wakeLock;
    this.pending = (async () => {
      try {
        const sentinel = await lock.request('screen');
        if (!this.wanted) {
          await sentinel.release().catch(() => undefined);
          return;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener('release', () => {
          if (this.sentinel === sentinel) {
            this.sentinel = null;
            this.set('inactive');
          }
        });
        this.set('active');
      } catch {
        // Refused (hidden page, battery saver, policy): try again on the next visibility change
        // or touch.
        this.set('inactive');
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }

  private set(status: WakeLockStatus): void {
    if (this.current === status) return;
    this.current = status;
    this.onChange(status);
  }
}
