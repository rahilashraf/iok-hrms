import { describe, expect, it } from 'vitest';
import {
  buildAccountLink,
  generateOneTimeToken,
  hashOneTimeToken,
  isWellFormedOneTimeToken,
  maskEmail,
} from './account-links.js';

describe('one-time account links', () => {
  it('generates distinct 256-bit base64url tokens and stores only a 32-byte hash', () => {
    const tokens = new Set(Array.from({ length: 100 }, generateOneTimeToken));
    expect(tokens.size).toBe(100);
    for (const token of tokens) expect(isWellFormedOneTimeToken(token)).toBe(true);
    const [token = ''] = tokens;
    const hash = hashOneTimeToken(token);
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash).toString('utf8')).not.toContain(token);
    expect(Buffer.from(hashOneTimeToken(token))).toEqual(Buffer.from(hash));
  });

  it('puts the token in the URL fragment, which browsers never send to servers', () => {
    const url = buildAccountLink('https://hrms.example.org', 'activate', 'T'.repeat(43));
    expect(url).toBe(`https://hrms.example.org/activate#token=${'T'.repeat(43)}`);
    expect(new URL(url).search).toBe('');
    expect(buildAccountLink('http://localhost:3000', 'resetPassword', 'x')).toBe(
      'http://localhost:3000/reset-password#token=x',
    );
  });

  it('masks emails to the first character and the domain', () => {
    expect(maskEmail('amina.rahman@example.org')).toBe('a••••@example.org');
    expect(maskEmail('a@example.org')).toBe('a••••@example.org');
    expect(maskEmail('no-at-sign')).toBe('••••');
    expect(maskEmail('@example.org')).toBe('••••');
  });
});
