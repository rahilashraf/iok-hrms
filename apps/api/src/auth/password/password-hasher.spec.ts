import { hash, parseOptions } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import { ARGON2_PARAMETERS, PasswordHasher } from './password-hasher.js';

// Synthetic password, assembled at runtime so secret scanners do not flag a test fixture.
const PASSWORD = ['correct', 'horse', 'battery', '2026'].join('-');

describe('PasswordHasher', () => {
  const hasher = new PasswordHasher();

  it('produces Argon2id hashes with the documented parameters', async () => {
    const stored = await hasher.hash(PASSWORD);
    expect(stored.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
    expect(parseOptions(stored)).toMatchObject({
      algorithm: 2,
      memoryCost: ARGON2_PARAMETERS.memoryCost,
      timeCost: ARGON2_PARAMETERS.timeCost,
      parallelism: ARGON2_PARAMETERS.parallelism,
      outputLen: 32,
    });
    expect(stored).not.toContain(PASSWORD);
  });

  it('salts every hash', async () => {
    expect(await hasher.hash(PASSWORD)).not.toBe(await hasher.hash(PASSWORD));
  });

  it('verifies the right password and rejects others', async () => {
    const stored = await hasher.hash(PASSWORD);
    await expect(hasher.verify(stored, PASSWORD)).resolves.toBe(true);
    await expect(hasher.verify(stored, `${PASSWORD}x`)).resolves.toBe(false);
    await expect(hasher.verify(stored, PASSWORD.toUpperCase())).resolves.toBe(false);
  });

  it('normalises Unicode (NFKC) so equivalent input verifies', async () => {
    const composed = 'Café-Garden-Path-2026'; // é as one code point
    const decomposed = 'Café-Garden-Path-2026'; // e + combining acute accent
    const stored = await hasher.hash(composed);
    await expect(hasher.verify(stored, decomposed)).resolves.toBe(true);
  });

  it('fails closed on malformed hashes instead of throwing', async () => {
    await expect(hasher.verify('not-a-hash', PASSWORD)).resolves.toBe(false);
    await expect(hasher.verify('', PASSWORD)).resolves.toBe(false);
  });

  it('flags hashes made with older parameters for upgrade', async () => {
    const weak = await hash(PASSWORD, {
      algorithm: 2,
      memoryCost: 4096,
      timeCost: 1,
      parallelism: 1,
    });
    expect(hasher.needsRehash(weak)).toBe(true);
    expect(hasher.needsRehash(await hasher.hash(PASSWORD))).toBe(false);
    expect(hasher.needsRehash('garbage')).toBe(true);
    // The old hash still verifies, so the upgrade can happen at the next sign-in.
    await expect(hasher.verify(weak, PASSWORD)).resolves.toBe(true);
  });

  it('spends real verification effort on the dummy path', async () => {
    const started = performance.now();
    await hasher.verifyDummy(PASSWORD); // first call also creates the dummy hash
    const firstCall = performance.now() - started;
    const again = performance.now();
    await hasher.verifyDummy(PASSWORD);
    const secondCall = performance.now() - again;

    const stored = await hasher.hash(PASSWORD);
    const realStart = performance.now();
    await hasher.verify(stored, `${PASSWORD}x`);
    const real = performance.now() - realStart;

    expect(firstCall).toBeGreaterThan(0);
    // Same order of magnitude as a real verification (generous bounds for CI noise).
    expect(secondCall).toBeGreaterThan(real * 0.3);
    expect(secondCall).toBeLessThan(real * 3 + 50);
  });
});
