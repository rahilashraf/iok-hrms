import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DuplicateTokens } from './duplicate-token.js';

const claims = {
  actorUserId: '00000000-0000-7000-8000-000000000001',
  requestHash: 'a'.repeat(64),
  candidatesHash: 'b'.repeat(64),
  expiresAt: 1_000_000,
};

describe('duplicate confirmation tokens', () => {
  const tokens = new DuplicateTokens(randomBytes(32));

  it('round-trips genuine, unexpired claims', () => {
    expect(tokens.verify(tokens.issue(claims), 999_999)).toEqual(claims);
  });

  it('refuses expired, tampered, foreign or malformed tokens', () => {
    const token = tokens.issue(claims);
    expect(tokens.verify(token, 1_000_000)).toBeNull();
    const [payload, signature] = token.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims, actorUserId: 'someone-else' })).toString(
      'base64url',
    );
    expect(tokens.verify(`${forged}.${signature}`, 0)).toBeNull();
    expect(tokens.verify(`${payload}.${signature}x`, 0)).toBeNull();
    expect(new DuplicateTokens(randomBytes(32)).verify(token, 0)).toBeNull();
    for (const bad of ['', 'x', 'a.b.c', `${payload}.`]) expect(tokens.verify(bad, 0)).toBeNull();
  });
});
