import { describe, expect, it } from 'vitest';
import { undeliverableList } from './notices.js';

const A = '0196f1a0-0000-7000-8000-0000000000a1';
const B = '0196f1a0-0000-7000-8000-0000000000b1';
const C = '0196f1a0-0000-7000-8000-0000000000c1';

describe('undeliverableList (P35-9)', () => {
  const reasons = new Map([
    [A, 'NO_ACCOUNT' as const],
    [B, 'ACCOUNT_UNAVAILABLE' as const],
    [C, 'NO_ACCOUNT' as const],
  ]);

  it('lists and counts only visible Persons, sorted by name', () => {
    const visible = new Map([
      [B, 'Bilal Example'],
      [A, 'Amina Example'],
    ]);
    expect(undeliverableList([A, B, C, A], reasons, visible, false)).toEqual({
      count: 2,
      people: [
        { personId: A, displayName: 'Amina Example' },
        { personId: B, displayName: 'Bilal Example' },
      ],
    });
  });

  it('adds the reason only when asked (users.read)', () => {
    const visible = new Map([[B, 'Bilal Example']]);
    expect(undeliverableList([B], reasons, visible, true).people).toEqual([
      { personId: B, displayName: 'Bilal Example', reason: 'ACCOUNT_UNAVAILABLE' },
    ]);
  });

  it('ignores deliverable recipients and hidden ones (no count leaks)', () => {
    const visible = new Map([[C, 'Cara Example']]);
    expect(undeliverableList([A, B], reasons, visible, true)).toEqual({ count: 0, people: [] });
    const none = new Map<string, string>();
    expect(undeliverableList([A, B, C], new Map(), none, true)).toEqual({ count: 0, people: [] });
  });
});
