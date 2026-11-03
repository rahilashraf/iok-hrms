import { Inject, Injectable } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { FixedWindowRateLimiter } from '../common/security/rate-limit.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface AttemptClaim {
  /** False when the account is in a temporary lockout: do not check the password. */
  readonly allowed: boolean;
  /** Consecutive failures including this attempt (if allowed). */
  readonly failedCount: number;
  /** Set when this attempt reached the lockout threshold. */
  readonly lockedUntil: Date | null;
}

/** Bound on the lockout exponent so `power(2, n)` can never overflow. */
const MAX_LOCKOUT_EXPONENT = 30;

/**
 * Brute-force protection for sign-in, in two layers:
 *
 * 1. In-memory rate limits per client IP and per normalised email, checked before any
 *    database work or password hashing. They apply identically to existing and unknown
 *    accounts, so a 429 reveals nothing about which emails exist.
 *
 * 2. A database-backed, progressive, temporary per-account lockout. Each attempt atomically
 *    claims a failure slot *before* the password is verified (pessimistic accounting); a
 *    successful verification then resets the counter. Concurrent guesses therefore cannot
 *    exceed the threshold: once the threshold-th attempt is claimed, the lock is already
 *    set and later claims are refused. Lock duration is
 *    min(base × 2^(failures − threshold), max): after a lock expires, each further wrong
 *    password locks again for twice as long, up to the cap. Locks always expire.
 */
@Injectable()
export class LoginProtection {
  private readonly perIp: FixedWindowRateLimiter;
  private readonly perAccount: FixedWindowRateLimiter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    const { windowMs, perIp, perAccount } = config.auth.loginRateLimit;
    this.perIp = new FixedWindowRateLimiter(clock, perIp, windowMs);
    this.perAccount = new FixedWindowRateLimiter(clock, perAccount, windowMs);
  }

  /** Throws RATE_LIMITED (429 + Retry-After) when either limit is exhausted. */
  enforceRateLimits(ipAddress: string | undefined, normalizedEmail: string): void {
    const byIp = this.perIp.hit(`ip:${ipAddress ?? 'unknown'}`);
    const byAccount = this.perAccount.hit(`account:${normalizedEmail}`);
    const blocked = [byIp, byAccount].filter((decision) => !decision.allowed);
    if (blocked.length > 0) {
      const retryAfter = Math.max(...blocked.map((decision) => decision.resetSeconds));
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many sign-in attempts. Please wait before trying again.',
        headers: { 'Retry-After': String(retryAfter) },
      });
    }
  }

  /**
   * Per-IP limit only, for steps that are not keyed by an email (MFA challenges). Shares the
   * sign-in per-IP budget, so splitting guesses across password and MFA steps gains nothing.
   */
  enforceIpRateLimit(ipAddress: string | undefined): void {
    const byIp = this.perIp.hit(`ip:${ipAddress ?? 'unknown'}`);
    if (!byIp.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many sign-in attempts. Please wait before trying again.',
        headers: { 'Retry-After': String(byIp.resetSeconds) },
      });
    }
  }

  /** Atomically count this attempt as a failure unless the account is locked. */
  async claimAttempt(userId: string): Promise<AttemptClaim> {
    return this.claim(userId, true);
  }

  /**
   * Count a second-factor attempt (pessimistically, before checking it) WITHOUT being refused
   * by a lock. MFA attempts are already bounded by their challenge, and a challenge is issued
   * only when the password step was allowed (account not locked). Counting them here makes
   * every failure lengthen the next lockout, so password + MFA guessing shares one
   * progressive budget, while a lock set by the user's own password step can never block the
   * second factor of that same sign-in (which would make the lockout permanent).
   */
  async countSecondFactorAttempt(userId: string): Promise<AttemptClaim> {
    return this.claim(userId, false);
  }

  private async claim(userId: string, gated: boolean): Promise<AttemptClaim> {
    const now = this.clock.now();
    const { threshold, baseSeconds, maxSeconds } = this.config.auth.lockout;

    const rows = await this.prisma.$queryRaw<
      { failed_login_count: number; locked_until: Date | null }[]
    >`
      UPDATE users SET
        failed_login_count = failed_login_count + 1,
        locked_until = CASE
          WHEN failed_login_count + 1 >= ${threshold}
          THEN ${now}::timestamptz + make_interval(secs => LEAST(
            ${maxSeconds}::double precision,
            ${baseSeconds}::double precision * power(
              2::double precision,
              LEAST(failed_login_count + 1 - ${threshold}, ${MAX_LOCKOUT_EXPONENT})::double precision
            )
          ))
          ELSE NULL
        END,
        updated_at = ${now}::timestamptz
      WHERE id = ${userId}::uuid
        AND (NOT ${gated} OR locked_until IS NULL OR locked_until <= ${now}::timestamptz)
      RETURNING failed_login_count, locked_until`;

    const row = rows[0];
    if (!row) return { allowed: false, failedCount: 0, lockedUntil: null };
    return { allowed: true, failedCount: row.failed_login_count, lockedUntil: row.locked_until };
  }
}
