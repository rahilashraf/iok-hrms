'use client';

import { occurrenceListResponseSchema } from '@iok/contracts';
import { CalendarDays } from 'lucide-react';
import Link from 'next/link';
import { useMemo } from 'react';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { todayInToronto } from '@/lib/format';
import {
  addDays,
  DUTY_STATE,
  dutyState,
  dutyStateLabel,
  formatLongDate,
  timeRange,
} from '@/lib/scheduling';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { useAssignmentNames } from './use-assignment-names';

/**
 * The person profile's Schedule section (ARCHITECTURE §11.2 item 8; P36-10): the next 14 days
 * of duties the API returns to this caller for the Person (its scope and age-protection
 * predicates apply; a hidden Person simply has no section content). Managers also see drafts
 * and pending changes, marked as such.
 */
export function ScheduleSection({ personId }: { personId: string }) {
  const today = todayInToronto();
  const to = addDays(today, 13);
  const duties = useApiQuery(
    `/schedules/occurrences${queryString({ personId, from: today, to, limit: 200 })}`,
    occurrenceListResponseSchema,
  );
  const items = useMemo(
    () => (duties.data?.items ?? []).filter((d) => d.status !== 'CANCELLED' || d.pending),
    [duties.data],
  );
  const names = useAssignmentNames(
    useMemo(() => items.map((d) => d.assignmentId), [items]),
    null,
  );
  return (
    <Card aria-labelledby="schedule-section">
      <CardHeader
        title={<span id="schedule-section">Schedule</span>}
        description="The next 14 days."
        action={
          <Link
            href={`/scheduling/calendar?view=agenda&person=${personId}&date=${today}`}
            className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong px-4 text-sm font-medium text-ink hover:bg-surface-muted"
          >
            <CalendarDays aria-hidden className="size-4" />
            Open in calendar
          </Link>
        }
      />
      <CardBody className="border-b border-line py-3">
        {/* Batch 3.7 (brief §11): this person's overlaps, filtered by the API for the caller. */}
        <Link
          href={`/scheduling/overlaps?person=${personId}&from=${today}&to=${addDays(today, 27)}`}
          className="inline-flex min-h-6 items-center text-sm text-brand-700 underline-offset-2 hover:underline"
        >
          See this person&apos;s overlaps
        </Link>
      </CardBody>

      {duties.error ? (
        <CardBody>
          <ErrorWithReload error={duties.error} onReload={duties.reload} />
        </CardBody>
      ) : !duties.data ? (
        <CardBody>
          <Spinner label="Loading schedule" />
        </CardBody>
      ) : items.length === 0 ? (
        <EmptyState title="No duties in the next 14 days" />
      ) : (
        <ul className="divide-y divide-line">
          {items.map((d) => {
            const state = dutyState(d);
            const n = names(d.assignmentId);
            return (
              <li
                key={d.id}
                className="flex flex-col gap-1 px-5 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="font-medium text-ink">
                    {formatLongDate(d.localDate)} ·{' '}
                    {timeRange(d.localStartTime, d.localEndTime, d.endDayOffset)}
                  </p>
                  <p className="text-ink-muted [overflow-wrap:anywhere]">
                    {d.label ?? n?.positionTitle ?? 'Duty'}
                    {n?.programName ? ` · ${n.programName}` : ''}
                  </p>
                </div>
                <StatusBadge tone={DUTY_STATE[state].tone}>{dutyStateLabel(d)}</StatusBadge>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
