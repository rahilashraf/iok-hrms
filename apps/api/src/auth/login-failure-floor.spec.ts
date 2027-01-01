import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/app-config.js';
import {
  FLOOR_OVERRUN_LOG_INTERVAL_MS,
  type FloorTimer,
  LoginFailureFloor,
} from './login-failure-floor.js';

/** Fake monotonic clock: `sleep` advances time by the requested amount (minus `early`). */
class FakeTimer implements FloorTimer {
  current = 1_000;
  readonly sleeps: number[] = [];
  constructor(private readonly early = 0) {}
  now(): number {
    return this.current;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    await Promise.resolve();
    this.current += ms - this.early;
  }
}

function floorWith(minMs: number, timer: FloorTimer): LoginFailureFloor {
  const config = { auth: { loginFailureMinMs: minMs } } as unknown as AppConfig;
  return new LoginFailureFloor(config, timer);
}

describe('LoginFailureFloor (SF-2 option A)', () => {
  it('waits for the remainder of the floor, measured from the start of the attempt', async () => {
    const timer = new FakeTimer();
    const floor = floorWith(300, timer);
    const started = floor.start();
    timer.current += 42; // the refusal itself took 42 ms
    await floor.hold(started);
    expect(timer.sleeps).toEqual([258]);
    expect(timer.now() - started).toBe(300);
    expect(floor.overrunCount).toBe(0);
  });

  it('never responds before the floor, even when the timer fires early', async () => {
    const timer = new FakeTimer(0.6);
    const floor = floorWith(300, timer);
    const started = floor.start();
    timer.current += 10.3;
    await floor.hold(started);
    expect(timer.now() - started).toBeGreaterThanOrEqual(300);
    expect(timer.sleeps.length).toBeGreaterThan(1);
  });

  it('counts concurrent holds while they wait', async () => {
    const timer = new FakeTimer();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: FloorTimer = {
      now: () => timer.now(),
      sleep: async (ms) => {
        await gate;
        timer.current += ms;
      },
    };
    const floor = floorWith(300, slow);
    const waits = [floor.hold(floor.start()), floor.hold(floor.start())];
    await Promise.resolve();
    expect(floor.holdingCount).toBe(2);
    release();
    await Promise.all(waits);
    expect(floor.holdingCount).toBe(0);
  });

  it('does not wait when the refusal already exceeded the floor, and reports the overrun', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const timer = new FakeTimer();
    const floor = floorWith(300, timer);

    const first = floor.start();
    timer.current += 450;
    await floor.hold(first);
    expect(timer.sleeps).toEqual([]);
    expect(floor.overrunCount).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('300 ms response floor');
    expect(line).toContain('slowest 450 ms');
    // Only the message: no extra arguments that could carry request data.
    expect(warn.mock.calls[0]).toHaveLength(1);

    // Further overruns within the interval are counted but not logged (no log flood) ...
    for (let i = 0; i < 5; i++) {
      const started = floor.start();
      timer.current += 310 + i;
      await floor.hold(started);
    }
    expect(floor.overrunCount).toBe(6);
    expect(warn).toHaveBeenCalledTimes(1);

    // ... and reported together once the interval has passed.
    timer.current += FLOOR_OVERRUN_LOG_INTERVAL_MS;
    const later = floor.start();
    timer.current += 305;
    await floor.hold(later);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1]?.[0])).toContain(': 6 since the last report');
    expect(String(warn.mock.calls[1]?.[0])).toContain('slowest 314 ms');
  });

  it('is off at 0 ms', async () => {
    const timer = new FakeTimer();
    const floor = floorWith(0, timer);
    await floor.hold(floor.start());
    expect(timer.sleeps).toEqual([]);
    expect(floor.overrunCount).toBe(0);
  });

  it('uses the real monotonic timer by default', async () => {
    const config = { auth: { loginFailureMinMs: 25 } } as unknown as AppConfig;
    const floor = new LoginFailureFloor(config);
    const started = floor.start();
    const wall = performance.now();
    await floor.hold(started);
    expect(performance.now() - wall).toBeGreaterThanOrEqual(24);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });
});
