import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { readSessionToken } from './session-cookie.js';
import {
  deriveCsrfToken,
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
  safeEqual,
} from './session-token.js';

describe('session tokens', () => {
  it('are 256-bit, base64url and unique', () => {
    const tokens = new Set(Array.from({ length: 1000 }, generateSessionToken));
    expect(tokens.size).toBe(1000);
    for (const token of tokens) {
      expect(isWellFormedSessionToken(token)).toBe(true);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    }
  });

  it('are stored only as a 32-byte SHA-256 hash', () => {
    const token = generateSessionToken();
    const stored = hashSessionToken(token);
    expect(stored).toHaveLength(32);
    expect(Buffer.from(stored).equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(Buffer.from(stored).toString('utf8')).not.toContain(token);
  });

  it.each(['', 'short', 'x'.repeat(44), `${'a'.repeat(42)}=`, `${'a'.repeat(42)}/`])(
    'rejects malformed token %j before any database lookup',
    (value) => {
      expect(isWellFormedSessionToken(value)).toBe(false);
    },
  );
});

describe('CSRF tokens', () => {
  it('are bound to the session and stable for it', () => {
    const token = generateSessionToken();
    expect(deriveCsrfToken(token)).toBe(deriveCsrfToken(token));
    expect(deriveCsrfToken(token)).not.toBe(deriveCsrfToken(generateSessionToken()));
  });

  it('do not reveal the session token', () => {
    const token = generateSessionToken();
    const csrf = deriveCsrfToken(token);
    expect(csrf).not.toContain(token);
    expect(csrf).not.toBe(Buffer.from(hashSessionToken(token)).toString('base64url'));
  });

  it('compare in constant time and only when equal', () => {
    const csrf = deriveCsrfToken(generateSessionToken());
    expect(safeEqual(csrf, csrf)).toBe(true);
    expect(safeEqual(csrf, `${csrf.slice(0, -1)}x`)).toBe(false);
    expect(safeEqual(csrf, csrf.slice(1))).toBe(false);
    expect(safeEqual(csrf, '')).toBe(false);
  });
});

describe('readSessionToken', () => {
  const config = {
    cookieName: '__Host-iok_session',
    cookieSecure: true,
    idleMs: 1,
    absoluteMs: 1,
    touchIntervalMs: 0,
  };
  const token = generateSessionToken();
  const request = (cookie?: string) => ({ headers: cookie ? { cookie } : {} }) as Request;

  it('reads the named cookie among others', () => {
    expect(readSessionToken(request(`theme=dark; __Host-iok_session=${token}; x=1`), config)).toBe(
      token,
    );
  });

  it.each([
    ['no cookie header', undefined],
    ['another cookie only', `iok_session=${token}`],
    ['malformed value', '__Host-iok_session=not-a-token'],
    [
      'duplicate cookies (cookie tossing)',
      `__Host-iok_session=${token}; __Host-iok_session=${token}`,
    ],
  ])('returns undefined for %s', (_label, cookie) => {
    expect(readSessionToken(request(cookie), config)).toBeUndefined();
  });
});
