'use client';

import { personDetailSchema } from '@iok/contracts';
import { useEffect, useMemo, useState } from 'react';
import { apiRequest } from '@/lib/api-client';
import { useSession } from '@/lib/session-context';

const CONCURRENCY = 6;

/**
 * Display names for the Persons on screen. Review items carry ids only; names come from
 * `GET /people/:id`, which the API scopes and age-protects for the caller, so a Person the
 * caller may not see is never named (`null`: shown as a generic label). Without `workforce.read`
 * nothing is requested. Held in component state only; nothing is cached or stored.
 */
export function usePersonNames(ids: readonly string[]): (id: string) => string | null {
  const { perms } = useSession();
  const enabled = perms.has('workforce.read');
  const [names, setNames] = useState<ReadonlyMap<string, string | null>>(new Map());
  const wanted = useMemo(() => [...new Set(ids)].sort().join(','), [ids]);

  useEffect(() => {
    if (!enabled || !wanted) return;
    const missing = wanted.split(',').filter((id) => !names.has(id));
    if (missing.length === 0) return;
    const controller = new AbortController();
    void (async () => {
      const found = new Map<string, string | null>();
      let next = 0;
      const worker = async () => {
        while (next < missing.length && !controller.signal.aborted) {
          const id = missing[next++]!;
          try {
            const res = await apiRequest(`/people/${id}`, {
              schema: personDetailSchema,
              signal: controller.signal,
            });
            found.set(id, res.data.id === id ? res.data.displayName : null);
          } catch {
            found.set(id, null);
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      if (!controller.signal.aborted) {
        setNames((prev) => new Map([...prev, ...found]));
      }
    })();
    return () => controller.abort();
    // `names` is read to skip known ids; refetching when it changes is unnecessary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, wanted]);

  return (id: string) => names.get(id) ?? null;
}
