import { describe, expect, it } from 'vitest';
import { assess, isSelf, selfBasis } from './self-links.js';

const L = 'workforce.account.linked';
const U = 'workforce.account.unlinked';
const P = '11111111-1111-4111-8111-111111111111';
const Q = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';
const e = (action: string, person_id: string | null) => ({ action, person_id });

describe('self-links: D3 with account link history', () => {
  it('a never-linked account is verified and self for nobody', () => {
    const s = assess(null, []);
    expect(s).toMatchObject({ current: null, verified: true });
    expect(isSelf(s, P)).toBe(false);
  });

  it('the current link and every earlier link count; an unrelated Person does not', () => {
    const s = assess(Q, [e(L, P), e(U, P), e(L, Q)]);
    expect(s.verified).toBe(true);
    expect([isSelf(s, P), isSelf(s, Q), isSelf(s, R)]).toEqual([true, true, false]);
    expect([selfBasis(s, P), selfBasis(s, Q)]).toEqual(['history', 'current']);
  });

  it('unlinked now, with a recorded link and unlink: still self for that Person', () => {
    const s = assess(null, [e(L, P), e(U, P)]);
    expect(s.verified).toBe(true);
    expect(isSelf(s, P)).toBe(true);
    expect(isSelf(s, R)).toBe(false);
  });

  it('relinked to the same Person: consistent', () => {
    expect(assess(P, [e(L, P), e(U, P), e(L, P)]).verified).toBe(true);
  });

  it('fails closed when the history does not account for the current state', () => {
    const cases: [string | null, ReturnType<typeof e>[]][] = [
      [P, []], // linked with no record
      [null, [e(L, P)]], // a recorded link, unlinked with no record
      [Q, [e(L, P)]], // linked elsewhere than recorded
      [null, [e(U, P)]], // an unlink without a link
      [P, [e(L, P), e(L, P)]], // two open links
      [null, [e(L, P), e(U, P), e(U, P)]], // more unlinks than links
      [null, [e(L, null)]], // malformed record
    ];
    for (const [current, events] of cases) {
      const s = assess(current, events);
      expect(s.verified).toBe(false);
      expect(isSelf(s, R)).toBe(true);
      expect(selfBasis(s, R)).toBe('unverified');
    }
  });
});
