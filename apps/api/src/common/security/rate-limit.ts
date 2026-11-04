import { clientIp } from '../ip.js';
import type { NextFunction, Request, Response } from 'express';
import type { Clock } from '../clock.js';
import { AppException } from '../errors/app-exception.js';

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  /** Seconds until the current window resets (at least 1). */
  readonly resetSeconds: number;
}

/**
 * Fixed-window counter per key, kept in process memory.
 *
 * Suitable while the API runs as a single instance (no Redis, per the project decision).
 * Running several replicas multiplies the effective limit by the replica count; route-level
 * limits for sensitive endpoints (login, activation) will add database-backed lockouts in
 * later batches rather than rely on this alone.
 */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly clock: Clock,
    readonly limit: number,
    readonly windowMs: number,
    /** Upper bound on tracked keys, so a flood of distinct clients cannot exhaust memory. */
    private readonly maxKeys = 50_000,
  ) {}

  hit(key: string): RateLimitDecision {
    const now = this.clock.nowMs();
    let window = this.windows.get(key);

    if (!window || window.resetAt <= now) {
      if (!window && this.windows.size >= this.maxKeys) this.evict(now);
      window = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, window);
    }

    window.count += 1;
    return {
      allowed: window.count <= this.limit,
      limit: this.limit,
      remaining: Math.max(0, this.limit - window.count),
      resetSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)),
    };
  }

  /** Number of keys currently tracked (for tests and diagnostics). */
  get size(): number {
    return this.windows.size;
  }

  private evict(now: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
    // Still full: drop the oldest entries (Map preserves insertion order).
    const excess = this.windows.size - this.maxKeys + 1;
    if (excess > 0) {
      let removed = 0;
      for (const key of this.windows.keys()) {
        if (removed >= excess) break;
        this.windows.delete(key);
        removed += 1;
      }
    }
  }
}

export interface RateLimitMiddlewareOptions {
  /** Request paths (exact, without query) that are never limited, e.g. platform health checks. */
  readonly exemptPaths?: readonly string[];
}

/**
 * Global per-client limit. Runs for every request, including unknown routes, so probing
 * for endpoints is limited too. The client key is `clientIp(req)`: `req.ip` (honouring
 * TRUST_PROXY_HOPS) when it is a valid IP literal, otherwise the socket peer.
 */
export function rateLimitMiddleware(
  limiter: FixedWindowRateLimiter,
  options: RateLimitMiddlewareOptions = {},
) {
  const exempt = new Set(options.exemptPaths ?? []);
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = (req.originalUrl || req.url).split(/[?#]/, 1)[0] ?? '/';
    if (exempt.has(path)) {
      next();
      return;
    }

    const decision = limiter.hit(clientIp(req));
    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    res.setHeader('RateLimit-Reset', String(decision.resetSeconds));

    if (decision.allowed) {
      next();
      return;
    }
    next(
      new AppException('RATE_LIMITED', {
        detail: 'Too many requests. Please wait before trying again.',
        headers: { 'Retry-After': String(decision.resetSeconds) },
      }),
    );
  };
}
