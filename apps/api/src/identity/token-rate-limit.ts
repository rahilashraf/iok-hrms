import { Inject, Injectable } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { FixedWindowRateLimiter } from '../common/security/rate-limit.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

/**
 * Per-client-IP limit for the public one-time-link endpoints (activation and password reset,
 * verify and complete together). Tokens carry 256 bits, so guessing is already infeasible;
 * this bounds password-hashing work and noisy probing. Applied before any database lookup,
 * identically for valid and invalid tokens, so a 429 reveals nothing.
 */
@Injectable()
export class TokenEndpointRateLimit {
  private readonly perIp: FixedWindowRateLimiter;

  constructor(clock: Clock, @Inject(APP_CONFIG) config: AppConfig) {
    this.perIp = new FixedWindowRateLimiter(
      clock,
      config.accounts.tokenRateLimitPerIp,
      config.auth.loginRateLimit.windowMs,
    );
  }

  enforce(ipAddress: string | undefined): void {
    const decision = this.perIp.hit(`ip:${ipAddress ?? 'unknown'}`);
    if (!decision.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many attempts. Please wait before trying again.',
        headers: { 'Retry-After': String(decision.resetSeconds) },
      });
    }
  }
}
