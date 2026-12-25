import { Inject, Injectable } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth-context.js';
import { APP_CONFIG, type AppConfig } from '../../config/app-config.js';
import { Clock } from '../clock.js';
import { AppException } from '../errors/app-exception.js';
import { FixedWindowRateLimiter } from './rate-limit.js';

/**
 * The expensive previews limited per user and per route (P38C-L2). Each one either takes the
 * organization-wide exclusive access lock, or runs a dry run of the write it previews:
 *
 * - `scheduleImpact`: `GET /assignments/:id/schedule-impact` (the workforce impact preview);
 * - `moveFutureDutiesPreview`: `GET /schedules/assignments/:id/move-future-duties/preview`
 *   (the move itself under the exclusive access lock, always rolled back);
 * - `attendanceRecalculationPreview`: `POST /attendance/recalculations/preview` (a dry-run
 *   derivation of up to 500 Person-days under the recalculation lock).
 *
 * The commits (`POST …/move-future-duties`, `POST /attendance/recalculations`) and every other
 * route keep only the global per-IP limit.
 */
export const PREVIEW_ROUTES = [
  'scheduleImpact',
  'moveFutureDutiesPreview',
  'attendanceRecalculationPreview',
] as const;
export type PreviewRoute = (typeof PREVIEW_ROUTES)[number];

/**
 * Per-authenticated-user, per-route limit of the expensive previews (Phase 3 production control
 * P38C-L2). Two checks, both answering the existing `429 RATE_LIMITED` with `Retry-After`:
 *
 * 1. at most `max` requests per user per route in a fixed window of `windowMs`;
 * 2. at most `concurrency` requests per user per route in progress at once.
 *
 * Keyed by the authenticated user's id, never the client IP. It runs in the route handler, after
 * authentication, authorization and request validation, and before the service is called, so a
 * refused request takes no lock and writes nothing. Counters live in process memory, like every
 * other limiter (one API instance is a deployment requirement, docs/SECURITY-OPERATIONS.md).
 * The values are an Owner policy decision (PENDING); the defaults are proposals.
 */
@Injectable()
export class PreviewRateLimit {
  private readonly window: FixedWindowRateLimiter;
  private readonly concurrency: number;
  private readonly inFlight = new Map<string, number>();

  constructor(clock: Clock, @Inject(APP_CONFIG) config: AppConfig) {
    this.window = new FixedWindowRateLimiter(
      clock,
      config.previewRateLimit.max,
      config.previewRateLimit.windowMs,
    );
    this.concurrency = config.previewRateLimit.concurrency;
  }

  /** Admits the request (or throws `429 RATE_LIMITED`), runs `work`, then releases the slot. */
  async run<T>(auth: AuthContext, route: PreviewRoute, work: () => Promise<T>): Promise<T> {
    const key = `${route}:${auth.user.id}`;
    const decision = this.window.hit(key);
    if (!decision.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many previews. Please wait before trying again.',
        headers: { 'Retry-After': String(decision.resetSeconds) },
      });
    }
    const running = this.inFlight.get(key) ?? 0;
    if (running >= this.concurrency) {
      throw new AppException('RATE_LIMITED', {
        detail: 'A preview is already running. Please wait for it to finish.',
        headers: { 'Retry-After': '1' },
      });
    }
    this.inFlight.set(key, running + 1);
    try {
      return await work();
    } finally {
      const left = (this.inFlight.get(key) ?? 1) - 1;
      if (left > 0) this.inFlight.set(key, left);
      else this.inFlight.delete(key);
    }
  }

  /** Requests in progress (for tests and diagnostics). */
  get running(): number {
    let total = 0;
    for (const n of this.inFlight.values()) total += n;
    return total;
  }
}
