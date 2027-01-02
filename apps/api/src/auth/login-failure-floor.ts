import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

/** Monotonic time and a timer wait. Injected so unit tests can use a fake. */
export interface FloorTimer {
  /** Milliseconds on a monotonic clock (never the wall clock or the injected `Clock`). */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const LOGIN_FAILURE_FLOOR_TIMER = Symbol('LOGIN_FAILURE_FLOOR_TIMER');

const monotonicTimer: FloorTimer = {
  now: () => performance.now(),
  sleep: (ms) => sleep(ms),
};

/** At most one overrun log line per this interval; the line carries the count since the last. */
export const FLOOR_OVERRUN_LOG_INTERVAL_MS = 60_000;

/**
 * SF-2 option A: minimum response time of a refused password sign-in.
 *
 * `AuthService.login` takes `start()` before the rate-limit check. Once the limiter has let the
 * attempt through, every outcome other than a session or an MFA challenge calls `hold(start)`
 * before the error propagates, so an unknown email, an unusable account, a locked account and a
 * wrong password all respond no sooner than `auth.loginFailureMinMs` after the attempt started.
 * The wait is a timer (no CPU, no database work). When a refusal already took longer than the
 * floor it is not held further; that overrun is counted and logged, aggregated to at most one
 * line per minute (no email, password, account or address: only counts and durations), so a
 * flood of slow attempts cannot become a log flood.
 */
@Injectable()
export class LoginFailureFloor {
  private readonly logger = new Logger('LoginFailureFloor');
  private readonly timer: FloorTimer;
  private overruns = 0;
  private unreported = 0;
  private unreportedSlowestMs = 0;
  private lastReportAt = Number.NEGATIVE_INFINITY;
  private holding = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() @Inject(LOGIN_FAILURE_FLOOR_TIMER) timer?: FloorTimer,
  ) {
    this.timer = timer ?? monotonicTimer;
  }

  get floorMs(): number {
    return this.config.auth.loginFailureMinMs;
  }

  /** Refusals that were already slower than the floor, since the process started. */
  get overrunCount(): number {
    return this.overruns;
  }

  /** Refusals currently waiting for the floor (one pending timer each). */
  get holdingCount(): number {
    return this.holding;
  }

  /** Mark the start of a sign-in attempt. */
  start(): number {
    return this.timer.now();
  }

  /** Resolve no sooner than `floorMs` after `startedAt` (immediately if already past it). */
  async hold(startedAt: number): Promise<void> {
    const floor = this.floorMs;
    if (floor <= 0) return;
    let remaining = floor - (this.timer.now() - startedAt);
    if (remaining <= 0) {
      this.recordOverrun(floor - remaining);
      return;
    }
    this.holding += 1;
    try {
      // Timers have millisecond resolution and may fire a fraction early: re-check, so the
      // response is never sent before the floor.
      while (remaining > 0) {
        await this.timer.sleep(Math.max(1, Math.ceil(remaining)));
        remaining = floor - (this.timer.now() - startedAt);
      }
    } finally {
      this.holding -= 1;
    }
  }

  private recordOverrun(elapsedMs: number): void {
    this.overruns += 1;
    this.unreported += 1;
    this.unreportedSlowestMs = Math.max(this.unreportedSlowestMs, elapsedMs);
    const now = this.timer.now();
    if (now - this.lastReportAt < FLOOR_OVERRUN_LOG_INTERVAL_MS) return;
    this.logger.warn(
      `Refused sign-ins slower than the ${this.floorMs} ms response floor: ${this.unreported} ` +
        `since the last report (slowest ${Math.round(this.unreportedSlowestMs)} ms, ` +
        `${this.overruns} since start). Consider raising LOGIN_FAILURE_MIN_MS.`,
    );
    this.lastReportAt = now;
    this.unreported = 0;
    this.unreportedSlowestMs = 0;
  }
}
