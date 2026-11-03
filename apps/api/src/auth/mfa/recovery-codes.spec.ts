import { describe, expect, it } from 'vitest';
import { generateRecoveryCode, hashRecoveryCode, normalizeRecoveryCode } from './recovery-codes.js';

describe('recovery codes', () => {
  it('are 80-bit, grouped and unique', () => {
    const codes = Array.from({ length: 500 }, generateRecoveryCode);
    expect(new Set(codes).size).toBe(500);
    for (const code of codes)
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  });

  it('normalise case, spacing and confusable letters; reject anything else', () => {
    expect(normalizeRecoveryCode('abcd-efgh-jkmn-pqrs')).toBe('ABCDEFGHJKMNPQRS');
    expect(normalizeRecoveryCode(' 0O1I L234 5678 9ABC ')).toBe('0011123456789ABC');
    expect(normalizeRecoveryCode('ABCD-EFGH-JKMN-PQR')).toBeNull();
    expect(normalizeRecoveryCode('ABCD-EFGH-JKMN-PQRU')).toBeNull(); // U excluded
    expect(normalizeRecoveryCode('ABCD-EFGH-JKMN-PQR!')).toBeNull();
  });

  it('hash deterministically to 32 bytes without containing the code', () => {
    const hash = hashRecoveryCode('ABCDEFGHJKMNPQRS');
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash).equals(Buffer.from(hashRecoveryCode('ABCDEFGHJKMNPQRS')))).toBe(true);
    expect(Buffer.from(hash).toString('latin1')).not.toContain('ABCDEFGH');
  });
});
