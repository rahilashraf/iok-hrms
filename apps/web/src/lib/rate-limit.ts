import type { ApiError } from '@/lib/api-client';

/**
 * P38C-L2: the per-user preview limit answers `429 RATE_LIMITED` with `Retry-After` (seconds).
 * These helpers turn that refusal into a plain message and say when retrying makes sense. They
 * never retry by themselves.
 */

/** The wait in whole seconds from `Retry-After`, or null when it is missing or unreadable. */
export function retryAfterSeconds(error: ApiError): number | null {
  const value = error.retryAfter;
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return Math.ceil(value);
}

/** Whether the error is the preview rate limit (the only 429 a preview answers). */
export function isRateLimited(error: ApiError | null): error is ApiError {
  return error !== null && error.status === 429 && error.code === 'RATE_LIMITED';
}

/** The message shown for a refused preview; the number is left out when it is not known. */
export function previewRateLimitMessage(seconds: number | null): string {
  if (seconds === null) return 'Too many previews in a short time. Wait a moment, then try again.';
  return `Too many previews in a short time. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
}

/** How long "Try again" stays disabled after the refusal (0: at once, when the wait is unknown). */
export function retryDelayMs(seconds: number | null): number {
  return seconds === null ? 0 : seconds * 1000;
}
