import { describe, expect, it } from 'vitest';
import { canonicalJson, parseIdempotencyKey, requestHash } from './idempotency.js';

describe('idempotency helpers', () => {
  it('accepts UUIDs (normalised to lower case) and rejects anything else', () => {
    expect(parseIdempotencyKey(undefined)).toBeNull();
    expect(parseIdempotencyKey('0B3F4C8E-1D2A-4F5B-9C6D-7E8F9A0B1C2D')).toBe(
      '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d',
    );
    for (const bad of ['', 'abc', '0b3f4c8e1d2a4f5b9c6d7e8f9a0b1c2d', 'x'.repeat(36)]) {
      expect(() => parseIdempotencyKey(bad), bad).toThrow();
    }
    expect(() => parseIdempotencyKey(['0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d'])).toThrow();
  });

  it('hashes equal payloads equally regardless of key order, and different ones differently', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    const a = requestHash('POST /organization/programs', { name: 'A', code: 'X' });
    expect(a.equals(requestHash('POST /organization/programs', { code: 'X', name: 'A' }))).toBe(
      true,
    );
    expect(a.equals(requestHash('POST /organization/programs', { name: 'B', code: 'X' }))).toBe(
      false,
    );
    expect(a.equals(requestHash('POST /organization/positions', { name: 'A', code: 'X' }))).toBe(
      false,
    );
    expect(a).toHaveLength(32);
  });
});
