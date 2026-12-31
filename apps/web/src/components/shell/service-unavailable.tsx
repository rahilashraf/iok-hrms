'use client';

import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * Shown when the API could not confirm the session (rate limited, a server error or
 * unreachable). The visitor may still be signed in, so they are not sent to sign in again
 * (BL6); "Try again" reloads the page they asked for.
 */
export function ServiceUnavailable() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold text-ink">Service temporarily unavailable</h1>
      <p className="max-w-md text-sm text-ink-muted">
        IOK HRMS could not check your sign-in just now. You have not been signed out. Wait a moment
        and try again. If the problem continues, contact support.
      </p>
      <Button
        icon={<RotateCw aria-hidden className="size-4" />}
        onClick={() => window.location.reload()}
      >
        Try again
      </Button>
    </main>
  );
}
