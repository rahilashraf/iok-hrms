'use client';

import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { ApiError } from '@/lib/api-client';
import { previewRateLimitMessage, retryAfterSeconds, retryDelayMs } from '@/lib/rate-limit';

/**
 * P38C-L2: a preview refused by the per-user preview limit (`429 RATE_LIMITED`). The message
 * gives the wait from `Retry-After` when it is known; "Try again" stays disabled until the wait
 * is over and never retries by itself. Announced politely (`role="status"`, warning tone).
 */
export function PreviewRateLimitNotice({
  error,
  onRetry,
  retrying = false,
}: {
  error: ApiError;
  onRetry: () => void;
  /** A retry is in flight: the button shows progress and cannot send another. */
  retrying?: boolean;
}) {
  const seconds = retryAfterSeconds(error);
  const delay = retryDelayMs(seconds);
  // The refusal whose wait is over (a new refusal starts a new wait).
  const [waited, setWaited] = useState<ApiError | null>(null);
  const ready = delay === 0 || waited === error;
  useEffect(() => {
    if (delay === 0) return;
    const timer = window.setTimeout(() => setWaited(error), delay);
    return () => window.clearTimeout(timer);
  }, [error, delay]);

  return (
    // No support reference: a wait needs none (and the warning tone's footer text is below the
    // WCAG contrast ratio, a pre-existing Alert issue reported separately).
    <Alert tone="warning" title="The preview was not loaded">
      <p>{previewRateLimitMessage(seconds)}</p>
      {ready && seconds !== null ? <p>You can try again now.</p> : null}
      <Button
        variant="secondary"
        className="mt-2"
        disabled={!ready}
        loading={retrying}
        onClick={onRetry}
      >
        Try again
      </Button>
    </Alert>
  );
}
