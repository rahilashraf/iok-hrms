import { createHash, generateKeyPairSync, randomBytes, sign, webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KIOSK_CODE_ALPHABET, trivialPinReason } from '@iok/contracts';
import {
  codeHash,
  generateCode,
  generatePin,
  numberHmac,
  parseP256Spki,
  PinHasher,
  randomAttendanceNumber,
  randomSecret,
  secretHash,
  verifyP256,
} from './kiosk-crypto.js';

const subtle = webcrypto.subtle;

async function webKey() {
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as webcrypto.CryptoKeyPair;
  const spki = Buffer.from(await subtle.exportKey('spki', pair.publicKey));
  return { pair, spki };
}

describe('kiosk cryptography (Batch 4.2)', () => {
  it('codes: 10 symbols of the unambiguous alphabet; stored hashes are purpose-separated', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateCode();
      expect(c).toMatch(new RegExp(`^[${KIOSK_CODE_ALPHABET}]{10}$`));
    }
    expect(KIOSK_CODE_ALPHABET).toHaveLength(32);
    expect(KIOSK_CODE_ALPHABET).not.toMatch(/[01IO]/);
    expect(codeHash('enrollment', 'ABCDEFGHJK').equals(codeHash('rotation', 'ABCDEFGHJK'))).toBe(
      false,
    );
  });

  it('accepts exactly a P-256 SPKI as WebCrypto exports it; refuses other curves, RSA and junk', async () => {
    const { spki } = await webKey();
    expect(parseP256Spki(spki.toString('base64'))?.equals(spki)).toBe(true);
    expect(parseP256Spki(spki.toString('base64url'))?.equals(spki)).toBe(true);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({
      format: 'der',
      type: 'spki',
    });
    expect(parseP256Spki(p384.toString('base64'))).toBeNull();
    const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey.export({
      format: 'der',
      type: 'spki',
    });
    expect(parseP256Spki(k1.toString('base64'))).toBeNull();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
      format: 'der',
      type: 'spki',
    });
    expect(parseP256Spki(rsa.toString('base64'))).toBeNull();
    expect(parseP256Spki(randomBytes(91).toString('base64'))).toBeNull();
    expect(parseP256Spki('not base64!')).toBeNull();
  });

  it('verifies WebCrypto (IEEE P1363) signatures; refuses DER encodings, other keys and changed text', async () => {
    const { pair, spki } = await webKey();
    const text = 'IOK-KIOSK-V1\nPOST\n/api/v1/kiosk/identify\nabc\nnonce\nid\n1';
    const sig = Buffer.from(
      await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        new TextEncoder().encode(text),
      ),
    );
    expect(sig).toHaveLength(64);
    expect(verifyP256(spki, text, sig.toString('base64url'))).toBe(true);
    expect(verifyP256(spki, `${text}x`, sig.toString('base64url'))).toBe(false);
    const other = await webKey();
    expect(verifyP256(other.spki, text, sig.toString('base64url'))).toBe(false);
    // The same signature in DER form (a second encoding) is refused.
    const node = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const der = sign('sha256', Buffer.from(text), node.privateKey);
    const nodeSpki = node.publicKey.export({ format: 'der', type: 'spki' });
    expect(verifyP256(nodeSpki, text, der.toString('base64url'))).toBe(false);
    const p1363 = sign('sha256', Buffer.from(text), {
      key: node.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    expect(verifyP256(nodeSpki, text, p1363.toString('base64url'))).toBe(true);
    expect(verifyP256(spki, text, 'A'.repeat(86))).toBe(false);
  });

  it('tokens and nonces: 256 bits, stored only as SHA-256; malformed values have no hash', () => {
    const s = randomSecret();
    expect(s.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secretHash(s.value)?.equals(s.hash)).toBe(true);
    expect(s.hash.equals(createHash('sha256').update(s.value).digest())).toBe(true);
    expect(secretHash('short')).toBeNull();
  });

  it('peppered PIN hashes round-trip with a binary pepper (regression: non-UTF-8 bytes)', async () => {
    const hasher = new PinHasher();
    for (let i = 0; i < 3; i++) {
      const pepper = { version: 1, key: randomBytes(32) };
      const person = '01a20076-5e21-7729-ae62-b5c8a237a62b';
      const hash = await hasher.hash(pepper, person, '482913');
      expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      expect(await hasher.verify(hash, pepper, person, '482913')).toBe(true);
      expect(await hasher.verify(hash, pepper, person, '482914')).toBe(false);
      expect(
        await hasher.verify(hash, { version: 1, key: randomBytes(32) }, person, '482913'),
      ).toBe(false);
      expect(
        await hasher.verify(hash, pepper, '01a20076-5e21-7729-ae62-b5c8a237a62c', '482913'),
      ).toBe(false);
    }
    expect(await hasher.verify('garbage', { version: 1, key: randomBytes(32) }, 'x', '1')).toBe(
      false,
    );
  });

  it('number HMACs depend on the pepper; numbers and PINs are well-formed and PINs never trivial', () => {
    const a = numberHmac({ version: 1, key: randomBytes(32) }, '01234');
    const b = numberHmac({ version: 1, key: randomBytes(32) }, '01234');
    expect(a.equals(b)).toBe(false);
    for (let i = 0; i < 500; i++) {
      expect(randomAttendanceNumber()).toMatch(/^[0-9]{5}$/);
      const pin = generatePin('01234');
      expect(pin).toMatch(/^[0-9]{6}$/);
      expect(trivialPinReason(pin, '01234')).toBeNull();
    }
  });
});
