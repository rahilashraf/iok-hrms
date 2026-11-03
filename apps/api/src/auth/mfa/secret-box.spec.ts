import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyIdOf, SecretBox, SecretBoxError } from './secret-box.js';

const key = () => randomBytes(32);

describe('SecretBox (AES-256-GCM)', () => {
  it('round-trips, with a fresh IV each time and no plaintext in the ciphertext', () => {
    const box = new SecretBox([key()]);
    const secret = randomBytes(20);
    const a = box.seal(secret, 'aad');
    const b = box.seal(secret, 'aad');
    expect(Buffer.from(a.ciphertext).equals(Buffer.from(b.ciphertext))).toBe(false);
    expect(Buffer.from(a.ciphertext).includes(secret)).toBe(false);
    expect(box.open(a, 'aad').equals(secret)).toBe(true);
  });

  it('rejects tampering, the wrong associated data and unknown keys', () => {
    const box = new SecretBox([key()]);
    const sealed = box.seal(Buffer.from('secret'), 'user-1:cred-1');
    expect(() => box.open(sealed, 'user-2:cred-1')).toThrow(SecretBoxError);
    const tampered = new Uint8Array(sealed.ciphertext);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => box.open({ ...sealed, ciphertext: tampered }, 'user-1:cred-1')).toThrow(
      'Ciphertext failed authentication',
    );
    expect(() => box.open({ ...sealed, keyId: 'ffffffffffffffff' }, 'user-1:cred-1')).toThrow(
      'Unknown MFA encryption key',
    );
    expect(() => new SecretBox([randomBytes(16)])).toThrow(SecretBoxError);
    expect(() => new SecretBox([])).toThrow(SecretBoxError);
  });

  it('rotation: decrypts with a retired key and reports it as stale; seals with the current key', () => {
    const oldKey = key();
    const newKey = key();
    const sealedOld = new SecretBox([oldKey]).seal(Buffer.from('s'), 'a');
    const rotated = new SecretBox([newKey, oldKey]);
    expect(rotated.open(sealedOld, 'a').toString()).toBe('s');
    expect(rotated.isStale(sealedOld.keyId)).toBe(true);
    expect(rotated.seal(Buffer.from('s'), 'a').keyId).toBe(keyIdOf(newKey));
    expect(() => new SecretBox([newKey]).open(sealedOld, 'a')).toThrow(SecretBoxError);
  });

  it('error messages never contain key or plaintext material', () => {
    const k = key();
    const box = new SecretBox([k]);
    const sealed = box.seal(Buffer.from('top-secret-plaintext'), 'a');
    try {
      box.open(sealed, 'b');
    } catch (error) {
      const text = String(error) + JSON.stringify(error);
      expect(text).not.toContain(k.toString('base64'));
      expect(text).not.toContain('top-secret-plaintext');
    }
  });
});
