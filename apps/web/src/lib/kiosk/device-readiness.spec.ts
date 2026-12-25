import { describe, expect, it, vi } from 'vitest';
import { requestStoragePersistence, ScreenWakeLock, type WakeLockStatus } from './device-readiness';

describe('requestStoragePersistence', () => {
  it('reports unsupported when the Storage API is missing', async () => {
    expect(await requestStoragePersistence(undefined)).toBe('unsupported');
    expect(await requestStoragePersistence({})).toBe('unsupported');
  });

  it('does not ask again when storage is already persistent', async () => {
    const persist = vi.fn(() => Promise.resolve(true));
    expect(
      await requestStoragePersistence({ persisted: () => Promise.resolve(true), persist }),
    ).toBe('persisted');
    expect(persist).not.toHaveBeenCalled();
  });

  it('asks once and reports the browser decision', async () => {
    const granted = vi.fn(() => Promise.resolve(true));
    expect(
      await requestStoragePersistence({
        persisted: () => Promise.resolve(false),
        persist: granted,
      }),
    ).toBe('persisted');
    expect(granted).toHaveBeenCalledTimes(1);
    expect(
      await requestStoragePersistence({
        persisted: () => Promise.resolve(false),
        persist: () => Promise.resolve(false),
      }),
    ).toBe('not-persisted');
  });

  it('treats a missing persist() or an error as not persisted, never throwing', async () => {
    expect(await requestStoragePersistence({ persisted: () => Promise.resolve(false) })).toBe(
      'not-persisted',
    );
    expect(
      await requestStoragePersistence({
        persisted: () => Promise.reject(new Error('blocked')),
      }),
    ).toBe('not-persisted');
    expect(
      await requestStoragePersistence({
        persisted: () => Promise.resolve(false),
        persist: () => Promise.reject(new Error('blocked')),
      }),
    ).toBe('not-persisted');
  });
});

/** A fake browser: a wake-lock API, a document with visibility, and a touch target. */
function fakeBrowser(options: { refuse?: boolean } = {}) {
  const sentinels: { released: boolean; fire: () => void }[] = [];
  let refuse = options.refuse ?? false;
  const request = vi.fn((type: 'screen') => {
    expect(type).toBe('screen');
    if (refuse) return Promise.reject(new DOMException('refused', 'NotAllowedError'));
    const listeners: (() => void)[] = [];
    const sentinel = {
      released: false,
      release(): Promise<void> {
        if (!sentinel.released) {
          sentinel.released = true;
          for (const l of listeners) l();
        }
        return Promise.resolve();
      },
      addEventListener(_type: 'release', listener: () => void) {
        listeners.push(listener);
      },
      fire() {
        void sentinel.release();
      },
    };
    sentinels.push(sentinel);
    return Promise.resolve(sentinel);
  });
  const docListeners = new Set<() => void>();
  const doc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: (_t: 'visibilitychange', l: () => void) => void docListeners.add(l),
    removeEventListener: (_t: 'visibilitychange', l: () => void) => void docListeners.delete(l),
  };
  const touchListeners = new Set<() => void>();
  const target = {
    addEventListener: (_t: 'pointerdown', l: () => void) => void touchListeners.add(l),
    removeEventListener: (_t: 'pointerdown', l: () => void) => void touchListeners.delete(l),
  };
  const statuses: WakeLockStatus[] = [];
  return {
    request,
    sentinels,
    statuses,
    setRefuse(value: boolean) {
      refuse = value;
    },
    setVisibility(state: DocumentVisibilityState) {
      doc.visibilityState = state;
      for (const l of [...docListeners]) l();
    },
    touch() {
      for (const l of [...touchListeners]) l();
    },
    listenerCount: () => docListeners.size + touchListeners.size,
    lock: () =>
      new ScreenWakeLock({
        wakeLock: { request },
        document: doc,
        touchTarget: target,
        onChange: (s) => statuses.push(s),
      }),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ScreenWakeLock', () => {
  it('reports unsupported and does nothing without the API', async () => {
    const statuses: WakeLockStatus[] = [];
    const lock = new ScreenWakeLock({ wakeLock: undefined, onChange: (s) => statuses.push(s) });
    lock.start();
    await lock.stop();
    expect(lock.status).toBe('unsupported');
    expect(statuses).toEqual(['unsupported']);
  });

  it('acquires on start and releases on stop', async () => {
    const b = fakeBrowser();
    const lock = b.lock();
    lock.start();
    await settle();
    expect(lock.status).toBe('active');
    expect(b.request).toHaveBeenCalledTimes(1);
    await lock.stop();
    expect(b.sentinels[0]?.released).toBe(true);
    expect(lock.status).toBe('inactive');
    expect(b.listenerCount()).toBe(0);
  });

  it('re-acquires after the browser releases it when the page is visible again', async () => {
    const b = fakeBrowser();
    const lock = b.lock();
    lock.start();
    await settle();
    // Screen off / tab hidden: the browser releases the lock.
    b.setVisibility('hidden');
    b.sentinels[0]?.fire();
    await settle();
    expect(lock.status).toBe('inactive');
    expect(b.request).toHaveBeenCalledTimes(1); // not while hidden
    b.setVisibility('visible');
    await settle();
    expect(lock.status).toBe('active');
    expect(b.request).toHaveBeenCalledTimes(2);
    await lock.stop();
  });

  it('a refusal leaves it inactive and the next touch tries again', async () => {
    const b = fakeBrowser({ refuse: true });
    const lock = b.lock();
    lock.start();
    await settle();
    expect(lock.status).toBe('inactive');
    b.setRefuse(false);
    b.touch();
    await settle();
    expect(lock.status).toBe('active');
    // Touches while active do not request again.
    b.touch();
    await settle();
    expect(b.request).toHaveBeenCalledTimes(2);
    await lock.stop();
  });

  it('never holds more than one lock, and drops a lock granted after stop', async () => {
    const b = fakeBrowser();
    const lock = b.lock();
    lock.start();
    b.touch();
    b.setVisibility('visible');
    await settle();
    expect(b.request).toHaveBeenCalledTimes(1);
    await lock.stop();

    const late = fakeBrowser();
    const lock2 = late.lock();
    lock2.start();
    await lock2.stop(); // stop while the request is in flight
    await settle();
    expect(late.sentinels.every((s) => s.released)).toBe(true);
    expect(lock2.status).toBe('inactive');
  });
});
