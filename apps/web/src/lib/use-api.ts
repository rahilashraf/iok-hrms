'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';

export interface ApiQuery<T> {
  readonly data: T | null;
  readonly error: ApiError | null;
  /** A request for the current path is in flight (previous data stays visible). */
  readonly loading: boolean;
  /** When `data` arrived (ms since epoch), for time-dependent display such as expiry. */
  readonly loadedAt: number;
  /** Fetch again (after a change, or from a Retry button). */
  readonly reload: () => void;
}

interface Result<T> {
  readonly key: string;
  readonly data: T | null;
  readonly error: ApiError | null;
  readonly loadedAt: number;
}

/**
 * Loads a GET endpoint (null path: nothing to load). Ended sessions and missing MFA send the
 * user to sign in; other errors are returned for the page to show with a retry action.
 */
export function useApiQuery<S extends z.ZodType>(
  path: string | null,
  schema: S,
): ApiQuery<z.output<S>> {
  const router = useRouter();
  const [nonce, setNonce] = useState(0);
  const [result, setResult] = useState<Result<z.output<S>>>({
    key: '',
    data: null,
    error: null,
    loadedAt: 0,
  });
  const schemaRef = useRef(schema);
  const key = path === null ? '' : `${path}#${nonce}`;

  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    apiRequest(path, { schema: schemaRef.current, signal: controller.signal })
      .then((res) => {
        setResult({ key, data: res.data, error: null, loadedAt: Date.now() });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const to = authRedirectFor(err);
        if (to) {
          router.replace(to);
          return;
        }
        setResult((previous) => ({ ...previous, key, error: toApiError(err) }));
      });
    return () => controller.abort();
  }, [path, key, router]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return {
    data: result.data,
    error: result.error,
    loading: path !== null && result.key !== key,
    loadedAt: result.loadedAt,
    reload,
  };
}

/** Convert anything thrown by a mutation into an ApiError for display. */
export function toApiError(err: unknown): ApiError {
  return err instanceof ApiError
    ? err
    : new ApiError(0, 'INTERNAL_ERROR', 'Something went wrong. Please try again.', [], null, null);
}
