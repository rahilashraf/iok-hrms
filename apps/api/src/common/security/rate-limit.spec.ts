import { describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.js';
import { FixedWindowRateLimiter } from './rate-limit.js';

describe('FixedWindowRateLimiter', () => {
  it('allows up to the limit per window, then blocks', () => {
    const limiter = new FixedWindowRateLimiter(new ManualClock(), 3, 60_000);
    const decisions = Array.from({ length: 4 }, () => limiter.hit('client-a'));

    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
    expect(decisions.map((d) => d.remaining)).toEqual([2, 1, 0, 0]);
    expect(decisions[3]?.resetSeconds).toBe(60);
  });

  it('tracks clients independently', () => {
    const limiter = new FixedWindowRateLimiter(new ManualClock(), 1, 60_000);
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('b').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
  });

  it('resets when the window elapses and reports the remaining wait', () => {
    const clock = new ManualClock();
    const limiter = new FixedWindowRateLimiter(clock, 1, 10_000);
    limiter.hit('a');

    clock.advance(4_500);
    const blocked = limiter.hit('a');
    expect(blocked.allowed).toBe(false);
    expect(blocked.resetSeconds).toBe(6);

    clock.advance(5_500);
    expect(limiter.hit('a').allowed).toBe(true);
  });

  it('caps memory: evicts expired, then oldest, keys when full', () => {
    const clock = new ManualClock();
    const limiter = new FixedWindowRateLimiter(clock, 5, 1_000, 3);
    ['a', 'b', 'c'].forEach((k) => limiter.hit(k));
    expect(limiter.size).toBe(3);

    limiter.hit('d'); // full, nothing expired: oldest ("a") evicted
    expect(limiter.size).toBe(3);

    clock.advance(1_000);
    limiter.hit('e'); // everything expired: swept
    expect(limiter.size).toBe(1);
  });
});
