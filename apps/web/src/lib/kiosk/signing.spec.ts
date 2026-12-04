import { createHash } from 'node:crypto';
import { kioskSigningInput } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  base64url,
  generateDeviceKey,
  jsonBytes,
  kioskPath,
  sha256Hex,
  signedHeaders,
} from './signing';

// Node's standard WebCrypto (the same API the tablet's browser provides). Synthetic keys only.
const DEVICE = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const NONCE = 'n'.repeat(43);
const TOKEN = 't'.repeat(43);

async function importSpki(spki: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    Buffer.from(spki, 'base64'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
}

describe('kiosk request signing (IOK-KIOSK-V2)', () => {
  it('creates a non-extractable P-256 key and exports only the SPKI public key', async () => {
    const key = await generateDeviceKey();
    expect(key.privateKey.extractable).toBe(false);
    expect(key.privateKey.algorithm).toMatchObject({ name: 'ECDSA', namedCurve: 'P-256' });
    await expect(crypto.subtle.exportKey('pkcs8', key.privateKey)).rejects.toThrow();
    // The contracts' publicKey schema: 100–200 base64 characters.
    expect(key.spki.length).toBeGreaterThanOrEqual(100);
    expect(key.spki.length).toBeLessThanOrEqual(200);
  });

  it('signs the canonical text over the exact body bytes and interaction digest', async () => {
    const key = await generateDeviceKey();
    const body = jsonBytes({ idempotencyKey: 'k', action: 'CLOCK_IN' });
    const headers = await signedHeaders(
      { deviceId: DEVICE, credentialVersion: 3, privateKey: key.privateKey },
      { method: 'POST', route: '/kiosk/actions', body, nonce: NONCE, interactionToken: TOKEN },
    );
    expect(headers).toMatchObject({
      'x-kiosk-device': DEVICE,
      'x-kiosk-credential-version': '3',
      'x-kiosk-nonce': NONCE,
      'x-kiosk-interaction': TOKEN,
    });
    const signature = headers['x-kiosk-signature']!;
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);

    // Independently rebuilt expected text, as the API rebuilds it (kiosk-device-auth.ts).
    const expected = kioskSigningInput({
      method: 'POST',
      path: '/api/v1/kiosk/actions',
      bodySha256Hex: createHash('sha256').update(body).digest('hex'),
      nonce: NONCE,
      interactionSha256Hex: createHash('sha256').update(TOKEN, 'ascii').digest('hex'),
      deviceId: DEVICE,
      credentialVersion: 3,
    });
    const verifier = await importSpki(key.spki);
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifier,
      Buffer.from(signature, 'base64url'),
      new TextEncoder().encode(expected),
    );
    expect(ok).toBe(true);
    // A different body byte breaks it (the signature covers the exact bytes).
    const tampered = kioskSigningInput({
      method: 'POST',
      path: '/api/v1/kiosk/actions',
      bodySha256Hex: createHash('sha256')
        .update(jsonBytes({ action: 'CLOCK_OUT' }))
        .digest('hex'),
      nonce: NONCE,
      interactionSha256Hex: createHash('sha256').update(TOKEN, 'ascii').digest('hex'),
      deviceId: DEVICE,
      credentialVersion: 3,
    });
    expect(
      await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        verifier,
        Buffer.from(signature, 'base64url'),
        new TextEncoder().encode(tampered),
      ),
    ).toBe(false);
  });

  it('omits the nonce and interaction headers when there are none (GET /kiosk/nonce)', async () => {
    const key = await generateDeviceKey();
    const headers = await signedHeaders(
      { deviceId: DEVICE, credentialVersion: 1, privateKey: key.privateKey },
      { method: 'GET', route: '/kiosk/nonce', body: null, nonce: '', interactionToken: null },
    );
    expect(Object.keys(headers).sort()).toEqual([
      'x-kiosk-credential-version',
      'x-kiosk-device',
      'x-kiosk-signature',
    ]);
  });

  it('only builds paths for kiosk device routes', () => {
    expect(kioskPath('/kiosk/identify')).toBe('/api/v1/kiosk/identify');
    for (const bad of ['/attendance/kiosks', '/kiosk/identify?x=1', '/kiosk/../auth', 'kiosk']) {
      expect(() => kioskPath(bad)).toThrow();
    }
  });

  it('encodes hashes and base64url like the API', async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(base64url(new Uint8Array([251, 255, 191]))).toBe('-_-_');
  });
});
