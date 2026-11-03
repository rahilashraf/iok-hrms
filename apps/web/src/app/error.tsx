'use client';

import { Button } from '@/components/ui/button';

/** Unexpected rendering error. Shows the digest (a reference), never internal detail. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold text-ink">Something went wrong</h1>
      <p className="max-w-md text-sm text-ink-muted">
        The page could not be loaded. Please try again. If the problem continues, contact support
        {error.digest ? ` and quote reference ${error.digest}` : ''}.
      </p>
      <Button onClick={reset}>Try again</Button>
    </main>
  );
}
