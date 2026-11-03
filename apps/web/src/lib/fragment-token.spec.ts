import { describe, expect, it } from 'vitest';
import { tokenFromHash } from './fragment-token';

const TOKEN = 'A'.repeat(21) + '_-' + 'b'.repeat(20); // 43 base64url characters (synthetic)

describe('tokenFromHash', () => {
  it('reads a token from the fragment, with or without #', () => {
    expect(tokenFromHash(`#token=${TOKEN}`)).toBe(TOKEN);
    expect(tokenFromHash(`token=${TOKEN}`)).toBe(TOKEN);
  });

  it.each([
    '',
    '#',
    '#token=',
    '#token=short',
    `#token=${TOKEN}x`,
    `#token=${TOKEN.slice(1)}!`,
    `#other=${TOKEN}`,
  ])('returns null for %j', (hash) => {
    expect(tokenFromHash(hash)).toBeNull();
  });
});
