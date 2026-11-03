import { describe, expect, it } from 'vitest';
import { AuditThrottle } from './audit-throttle.js';

describe('AuditThrottle', () => {
  it('records a key at most once per interval', () => {
    const throttle = new AuditThrottle(1000);
    expect(throttle.shouldRecord('a', 0)).toBe(true);
    expect(throttle.shouldRecord('a', 999)).toBe(false);
    expect(throttle.shouldRecord('b', 999)).toBe(true);
    expect(throttle.shouldRecord('a', 1000)).toBe(true);
  });

  it('bounds memory by evicting the oldest key', () => {
    const throttle = new AuditThrottle(1000, 2);
    throttle.shouldRecord('a', 0);
    throttle.shouldRecord('b', 0);
    throttle.shouldRecord('c', 0); // evicts "a"
    expect(throttle.shouldRecord('a', 1)).toBe(true);
    expect(throttle.shouldRecord('c', 1)).toBe(false);
  });
});
