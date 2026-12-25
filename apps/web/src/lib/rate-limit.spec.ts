import { describe, expect, it } from 'vitest';
import { ApiError } from './api-client';
import {
  isRateLimited,
  previewRateLimitMessage,
  retryAfterSeconds,
  retryDelayMs,
} from './rate-limit';

const limited = (retryAfter: number | null) =>
  new ApiError(429, 'RATE_LIMITED', 'Too many previews.', [], 'cid-1', retryAfter);

describe('preview rate limit message (P38C-L2)', () => {
  it('recognizes only the 429 RATE_LIMITED refusal', () => {
    expect(isRateLimited(limited(42))).toBe(true);
    expect(isRateLimited(null)).toBe(false);
    expect(isRateLimited(new ApiError(409, 'CONFLICT', 'x', [], null, null))).toBe(false);
    expect(isRateLimited(new ApiError(429, 'INTERNAL_ERROR', 'x', [], null, 5))).toBe(false);
  });

  it('gives the wait from Retry-After', () => {
    expect(retryAfterSeconds(limited(42))).toBe(42);
    expect(previewRateLimitMessage(retryAfterSeconds(limited(42)))).toBe(
      'Too many previews in a short time. Try again in 42 seconds.',
    );
    expect(previewRateLimitMessage(1)).toBe(
      'Too many previews in a short time. Try again in 1 second.',
    );
    // A fractional value rounds up, never down to an early retry.
    expect(retryAfterSeconds(limited(1.2))).toBe(2);
  });

  it('leaves the number out when Retry-After is missing or unreadable', () => {
    for (const value of [null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(retryAfterSeconds(limited(value))).toBeNull();
    }
    const message = previewRateLimitMessage(null);
    expect(message).toBe('Too many previews in a short time. Wait a moment, then try again.');
    expect(message).not.toMatch(/\d/);
  });

  it('keeps "Try again" off until the wait is over, and on at once when the wait is unknown', () => {
    expect(retryDelayMs(42)).toBe(42_000);
    expect(retryDelayMs(1)).toBe(1_000);
    expect(retryDelayMs(null)).toBe(0);
  });
});
