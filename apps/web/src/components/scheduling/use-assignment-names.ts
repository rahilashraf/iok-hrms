'use client';

import { type Assignment, assignmentListResponseSchema, assignmentSchema } from '@iok/contracts';
import { useEffect, useMemo, useState } from 'react';
import { apiRequest } from '@/lib/api-client';
import { useSession } from '@/lib/session-context';
import { queryString } from '@/lib/workforce';

/** What the scheduling screens may display about an assignment (from `GET /assignments`). */
export interface AssignmentName {
  readonly personId: string;
  readonly personName: string;
  readonly programName: string;
  readonly positionTitle: string;
  readonly workLocationName: string | null;
}

/** `null`: the API did not return it to this caller (not visible, or no `workforce.read`). */
export type NameLookup = (assignmentId: string) => AssignmentName | null | undefined;

function toName(a: Assignment): AssignmentName {
  return {
    personId: a.person.id,
    personName: a.person.displayName,
    programName: a.program.name,
    positionTitle: a.position.title,
    workLocationName: a.workLocation?.name ?? null,
  };
}

const CONCURRENCY = 6;

/**
 * Resolves display names for the assignments on screen (P36 G3). Duties carry ids only; names
 * come from `GET /assignments` and `GET /assignments/:id`, which the API filters for the
 * caller's scope and age protection, so nothing hidden can ever be named here. When a program is
 * selected, its assignments are listed first (a few bounded pages) to avoid one request per
 * duty. Held in this component's state only (no shared cache), and dropped on unmount.
 */
export function useAssignmentNames(
  assignmentIds: readonly string[],
  programId: string | null,
): NameLookup {
  const { perms } = useSession();
  const enabled = perms.has('workforce.read');
  const [names, setNames] = useState<ReadonlyMap<string, AssignmentName | null>>(new Map());
  const [listed, setListed] = useState<string | null>(null);

  // A selected program: list its assignments (current, upcoming and ended, ≤ 3 pages each).
  useEffect(() => {
    if (!enabled || !programId || listed === programId) return;
    const controller = new AbortController();
    void (async () => {
      const found = new Map<string, AssignmentName>();
      for (const phase of ['current', 'upcoming', 'ended'] as const) {
        for (let page = 1; page <= 3; page += 1) {
          try {
            const res = await apiRequest(
              `/assignments${queryString({ programId, phase, page, pageSize: 100 })}`,
              { schema: assignmentListResponseSchema, signal: controller.signal },
            );
            for (const a of res.data.items) found.set(a.id, toName(a));
            if (page * res.data.pageSize >= res.data.total) break;
          } catch {
            break; // Fall back to per-assignment lookups below.
          }
        }
      }
      if (controller.signal.aborted) return;
      setNames((previous) => new Map([...previous, ...found]));
      setListed(programId);
    })();
    return () => controller.abort();
  }, [enabled, programId, listed]);

  const missing = useMemo(
    () => [...new Set(assignmentIds)].filter((id) => !names.has(id)).sort(),
    [assignmentIds, names],
  );
  const waitForList = enabled && programId !== null && listed !== programId;

  useEffect(() => {
    if (!enabled || waitForList || missing.length === 0) return;
    const controller = new AbortController();
    void (async () => {
      const found = new Map<string, AssignmentName | null>();
      const queue = [...missing];
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
          for (let id = queue.shift(); id; id = queue.shift()) {
            try {
              const res = await apiRequest(`/assignments/${id}`, {
                schema: assignmentSchema,
                signal: controller.signal,
              });
              found.set(id, toName(res.data));
            } catch {
              if (controller.signal.aborted) return;
              // Not visible to this caller (or unavailable): shown as "Name not available".
              found.set(id, null);
            }
          }
        }),
      );
      if (controller.signal.aborted) return;
      setNames((previous) => new Map([...previous, ...found]));
    })();
    return () => controller.abort();
  }, [enabled, waitForList, missing]);

  return (id: string) => (enabled ? names.get(id) : null);
}
