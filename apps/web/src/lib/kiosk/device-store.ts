import type { DeviceCredential } from './signing';

/**
 * The only thing the kiosk keeps on the tablet (FRONTEND-AND-UX §4.1, KIOSK-SECURITY §2.1): the
 * device id, its credential version and the non-extractable private key, in IndexedDB (a
 * `CryptoKey` is stored as an opaque handle; it stays non-extractable). No personal data,
 * attendance numbers, PINs, names or results are ever written to storage.
 */

const DB_NAME = 'iok-kiosk';
const STORE = 'device';
const KEY = 'credential';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
  });
}

async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = action(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

function isCredential(value: unknown): value is DeviceCredential {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.deviceId === 'string' &&
    typeof v.credentialVersion === 'number' &&
    typeof CryptoKey !== 'undefined' &&
    v.privateKey instanceof CryptoKey
  );
}

export async function loadCredential(): Promise<DeviceCredential | null> {
  const value = await run<unknown>('readonly', (store) => store.get(KEY) as IDBRequest<unknown>);
  return isCredential(value) ? value : null;
}

export async function saveCredential(credential: DeviceCredential): Promise<void> {
  await run('readwrite', (store) =>
    store.put(
      {
        deviceId: credential.deviceId,
        credentialVersion: credential.credentialVersion,
        privateKey: credential.privateKey,
      },
      KEY,
    ),
  );
}

export async function clearCredential(): Promise<void> {
  await run('readwrite', (store) => store.delete(KEY));
}
