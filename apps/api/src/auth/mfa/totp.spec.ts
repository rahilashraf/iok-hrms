import { HOTP, Secret } from 'otpauth';
import { describe, expect, it } from 'vitest';
import {
  generateTotpSecret,
  matchTotpStep,
  provisioningUri,
  timeStep,
  toBase32,
  totpAt,
} from './totp.js';

/** RFC 6238 Appendix B: SHA-1 seed "12345678901234567890", 8 digits. */
const RFC_SEED = new TextEncoder().encode('12345678901234567890');
const RFC_VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('TOTP (RFC 6238)', () => {
  it.each(RFC_VECTORS)('matches the RFC 6238 SHA-1 test vector at T=%i', (seconds, expected) => {
    const code = HOTP.generate({
      secret: new Secret({ buffer: RFC_SEED.buffer }),
      algorithm: 'SHA1',
      digits: 8,
      counter: timeStep(seconds * 1000),
    });
    expect(code).toBe(expected);
  });

  it('uses the 6-digit truncation of the same vectors for app-compatible codes', () => {
    expect(totpAt(RFC_SEED, 59_000)).toBe('287082');
    expect(totpAt(RFC_SEED, 1_111_111_109_000)).toBe('081804');
  });

  it('accepts exactly one step of skew either side, and returns the matched step', () => {
    const now = 1_700_000_015_000; // inside a step
    const step = timeStep(now);
    const at = (s: number) => totpAt(RFC_SEED, s * 30_000);
    expect(matchTotpStep(RFC_SEED, at(step), now)).toBe(step);
    expect(matchTotpStep(RFC_SEED, at(step - 1), now)).toBe(step - 1);
    expect(matchTotpStep(RFC_SEED, at(step + 1), now)).toBe(step + 1);
    expect(matchTotpStep(RFC_SEED, at(step - 2), now)).toBeNull();
    expect(matchTotpStep(RFC_SEED, at(step + 2), now)).toBeNull();
  });

  it('boundary: the previous step stays valid until exactly one full step has passed', () => {
    const start = 1_700_000_010_000 - (1_700_000_010_000 % 30_000); // a step boundary
    const code = totpAt(RFC_SEED, start);
    expect(matchTotpStep(RFC_SEED, code, start + 59_999)).toBe(timeStep(start));
    expect(matchTotpStep(RFC_SEED, code, start + 60_000)).toBeNull();
  });

  it('rejects malformed codes without comparing', () => {
    for (const code of ['', '12345', '1234567', 'abcdef', '12 345', '١٢٣٤٥٦']) {
      expect(matchTotpStep(RFC_SEED, code, 0)).toBeNull();
    }
  });

  it('generates distinct 160-bit secrets and an authenticator-compatible URI', () => {
    const secrets = new Set(Array.from({ length: 50 }, () => toBase32(generateTotpSecret())));
    expect(secrets.size).toBe(50);
    const secret = generateTotpSecret();
    expect(secret).toHaveLength(20);
    const uri = new URL(provisioningUri(secret, 'IOK HRMS', 'amina@example.test'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/IOK HRMS:amina@example.test');
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      issuer: 'IOK HRMS',
      secret: toBase32(secret),
      algorithm: 'SHA1',
      digits: '6',
      period: '30',
    });
  });
});
