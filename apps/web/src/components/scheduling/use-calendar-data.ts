'use client';

import {
  type CoverageBoardResponse,
  type OccurrenceListResponse,
  coverageBoardResponseSchema,
  occurrenceListResponseSchema,
  overlapListResponseSchema,
  type ShiftOccurrence,
} from '@iok/contracts';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { type ApiError, type ApiResponse, apiRequest, authRedirectFor } from '@/lib/api-client';
import { CALENDAR_MAX_DUTIES, CALENDAR_PAGE_SIZE } from '@/lib/scheduling';
import { toApiError } from '@/lib/use-api';
import { useSession } from '@/lib/session-context';
import { queryString } from '@/lib/workforce';

export interface CalendarFilters {
  readonly programId: string | null;
  readonly personId: string | null;
  readonly assignmentId: string | null;
  readonly templateId: string | null;
  readonly status: 'DRAFT' | 'PUBLISHED' | 'CANCELLED' | null;
  readonly pending: boolean;
}

export type OverlapMark = 'AUTHORIZED' | 'UNAUTHORIZED';
export type CoverageMark = 'OPEN' | 'PARTIALLY_COVERED' | 'COVERED';

export interface CalendarData {
  readonly duties: readonly ShiftOccurrence[];
  /** More duties exist than were loaded (P36-3: narrow the filters). */
  readonly truncated: boolean;
  readonly overlaps: ReadonlyMap<string, OverlapMark>;
  readonly coverage: ReadonlyMap<string, CoverageMark>;
  /** The badge lists could not be loaded (the duties still show). */
  readonly badgesUnavailable: boolean;
  readonly loading: boolean;
  readonly error: ApiError | null;
  readonly reload: () => void;
}

/**
 * Loads one view's duties (a bounded range, pages of 500 up to 2,000) and the overlap and
 * published-coverage badges for the same range. Every list is filtered by the API for the
 * caller's scope; nothing here widens or narrows access.
 */
export function useCalendarData(
  range: { from: string; to: string },
  filters: CalendarFilters,
): CalendarData {
  const router = useRouter();
  const { perms } = useSession();
  const managing = perms.hasUnit('schedules.manage');
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<Omit<CalendarData, 'reload'>>({
    duties: [],
    truncated: false,
    overlaps: new Map(),
    coverage: new Map(),
    badgesUnavailable: false,
    loading: true,
    error: null,
  });
  const key = JSON.stringify({ range, filters, nonce });

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setState((s) => ({ ...s, loading: true, error: null }));
    void (async () => {
      try {
        const duties: ShiftOccurrence[] = [];
        let cursor: string | null = null;
        let truncated = false;
        do {
          const res: ApiResponse<OccurrenceListResponse> = await apiRequest(
            `/schedules/occurrences${queryString({
              from: range.from,
              to: range.to,
              programId: filters.programId,
              personId: filters.personId,
              assignmentId: filters.assignmentId,
              templateId: filters.templateId,
              status: filters.status,
              pending: filters.pending ? 'true' : undefined,
              limit: CALENDAR_PAGE_SIZE,
              cursor,
            })}`,
            { schema: occurrenceListResponseSchema, signal },
          );
          duties.push(...res.data.items);
          cursor = res.data.nextCursor;
          if (cursor && duties.length >= CALENDAR_MAX_DUTIES) {
            truncated = true;
            break;
          }
        } while (cursor);

        let badgesUnavailable = false;
        const overlaps = new Map<string, OverlapMark>();
        const coverage = new Map<string, CoverageMark>();
        try {
          const res = await apiRequest(
            `/schedules/overlaps${queryString({
              from: range.from,
              to: range.to,
              programId: filters.programId,
              personId: filters.personId,
              view: managing ? 'WORKING' : 'PUBLISHED',
              limit: 500,
            })}`,
            { schema: overlapListResponseSchema, signal },
          );
          for (const o of res.data.items) {
            for (const side of [o.a, o.b]) {
              if (side.visibility !== 'FULL') continue;
              if (overlaps.get(side.occurrenceId) !== 'UNAUTHORIZED') {
                overlaps.set(side.occurrenceId, o.status);
              }
            }
          }
        } catch (error) {
          if (signal.aborted) return;
          if (authRedirectFor(error)) throw error;
          badgesUnavailable = true;
        }
        if (filters.programId) {
          try {
            let next: string | null = null;
            let pages = 0;
            do {
              const res: ApiResponse<CoverageBoardResponse> = await apiRequest(
                `/schedules/coverage${queryString({
                  programId: filters.programId,
                  from: range.from,
                  to: range.to,
                  limit: 200,
                  cursor: next,
                })}`,
                { schema: coverageBoardResponseSchema, signal },
              );
              // Published state only (P36 G6): never a reason, note, pay or substitute name.
              for (const q of res.data.items) {
                if (q.published?.releaseState === 'RELEASED' && q.published.fill) {
                  coverage.set(q.occurrenceId, q.published.fill);
                }
              }
              next = res.data.nextCursor;
              pages += 1;
            } while (next && pages < 5);
          } catch (error) {
            if (signal.aborted) return;
            if (authRedirectFor(error)) throw error;
            badgesUnavailable = true;
          }
        }
        if (signal.aborted) return;
        setState({
          duties,
          truncated,
          overlaps,
          coverage,
          badgesUnavailable,
          loading: false,
          error: null,
        });
      } catch (error) {
        if (signal.aborted) return;
        const to = authRedirectFor(error);
        if (to) {
          router.replace(to);
          return;
        }
        setState((s) => ({ ...s, loading: false, error: toApiError(error) }));
      }
    })();
    return () => controller.abort();
    // `key` captures range, filters and reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, managing, router]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}
