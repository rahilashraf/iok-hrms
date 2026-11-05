'use client';

import { type ProtectedDetails, protectedDetailsSchema } from '@iok/contracts';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';
import { toApiError } from '@/lib/use-api';

/**
 * Reveal protected details on request and conceal them reliably.
 *
 * - Nothing is fetched until `show()`, the only call that reveals (an explicit user action).
 * - `refresh()` (a background re-read, e.g. after a save) re-reads only while the user's last
 *   choice is "shown"; after `hide()` it does nothing, so a mutation that completes after the
 *   user concealed the section can never reopen it.
 * - `hide()` clears the data AND cancels any request in flight: the request is aborted and
 *   its generation is invalidated, so a response (or an error) that arrives afterwards is
 *   discarded and can never re-display what was hidden.
 * - Leaving the component (another Person: the parent remounts it by key; sign-out or
 *   navigation: it unmounts) aborts and invalidates the same way.
 * - Values live only in this component's state: never in storage, the URL or logs.
 */
export function useProtectedReveal(path: string) {
  const router = useRouter();
  const [details, setDetails] = useState<ProtectedDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  /** The user's last explicit choice: true after Show, false after Hide (and initially). */
  const wanted = useRef(false);

  const cancel = useCallback(() => {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
  }, []);

  const fetchDetails = useCallback(async () => {
    cancel();
    const mine = generation.current;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest(path, { schema: protectedDetailsSchema, signal: abort.signal });
      if (generation.current === mine) setDetails(res.data);
    } catch (err) {
      if (generation.current !== mine || abort.signal.aborted) return;
      const apiError = toApiError(err);
      const to = authRedirectFor(apiError);
      if (to) {
        router.replace(to);
        return;
      }
      setError(apiError);
    } finally {
      if (generation.current === mine) {
        setBusy(false);
        controller.current = null;
      }
    }
  }, [cancel, path, router]);

  const show = useCallback(() => {
    wanted.current = true;
    return fetchDetails();
  }, [fetchDetails]);

  const refresh = useCallback(() => {
    // A background re-read never reveals: only while the user still wants the details shown.
    if (!wanted.current) return Promise.resolve();
    return fetchDetails();
  }, [fetchDetails]);

  const hide = useCallback(() => {
    wanted.current = false;
    cancel();
    setDetails(null);
    setError(null);
    setBusy(false);
  }, [cancel]);

  // Unmount (another Person, navigation, sign-out): nothing may arrive afterwards.
  useEffect(() => cancel, [cancel]);

  return {
    details,
    busy,
    error,
    /** Revealed, or a reveal in progress (the Hide control is offered for both). */
    open: details !== null || busy,
    /** Reveal (explicit user action). */
    show,
    /** Re-read after a change; a no-op once the user has hidden the details. */
    refresh,
    hide,
  };
}
