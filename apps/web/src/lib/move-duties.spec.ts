import { MOVE_BLOCKER_CODES, MOVE_HELD_REASONS } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { BLOCKER_LABEL, HELD_REASON_LABEL } from './move-duties';

describe('move-future-duties labels (Batch 3.8C, D-2)', () => {
  it('labels every held reason and every blocker the API can return', () => {
    expect(Object.keys(HELD_REASON_LABEL).sort()).toEqual([...MOVE_HELD_REASONS].sort());
    expect(Object.keys(BLOCKER_LABEL).sort()).toEqual([...MOVE_BLOCKER_CODES].sort());
    for (const b of Object.values(BLOCKER_LABEL)) {
      expect(b.title.length).toBeGreaterThan(0);
      expect(b.help).toMatch(/\.$/);
    }
  });
});
