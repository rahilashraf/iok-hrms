import { describe, expect, it } from 'vitest';
import { dutyStarted } from './workforce-impact.service.js';

describe('workforce impact: started duties (security review L2)', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const past = new Date('2026-12-01T09:00:00Z');
  const future = new Date('2026-12-01T15:00:00Z');

  it('a duty has started when its working or its published start has passed', () => {
    expect(dutyStarted({ start_at: future, published_start_at: null }, now)).toBe(false);
    expect(dutyStarted({ start_at: future, published_start_at: future }, now)).toBe(false);
    expect(dutyStarted({ start_at: past, published_start_at: null }, now)).toBe(true);
    // Published for 09:00, moved to 15:00 without publishing: employees saw it start.
    expect(dutyStarted({ start_at: future, published_start_at: past }, now)).toBe(true);
    expect(dutyStarted({ start_at: now, published_start_at: null }, now)).toBe(true);
  });
});
