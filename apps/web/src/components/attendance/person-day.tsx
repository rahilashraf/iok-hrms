'use client';

import {
  ATTENDANCE_DAY_ROUTES,
  attendanceDayViewSchema,
  expectedSegmentsResponseSchema,
  personDetailSchema,
  SCHEDULE_ROUTES,
} from '@iok/contracts';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo } from 'react';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { isCalendarDateParam } from '@/lib/attendance';
import { mondayOf } from '@/lib/attendance-lists';
import { todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { AttendanceDayDetail } from './day-detail';
import { DayNav } from './day-nav';
import type { ExpectedItem } from './timeline';

/**
 * Person-day detail (FRONTEND-AND-UX §2.3; `GET /attendance/people/:id/day`). The API decides
 * access and visibility: ORGANIZATION readers get FULL, PROGRAM and supervisor readers CLIPPED,
 * and hidden or protected Persons are indistinguishable from missing ones (404). The page shows
 * exactly what came back. Expected duties come from the schedule API, which filters them for
 * the caller; for a CLIPPED view they are further narrowed to the assignments the attendance
 * view returned, so the page never shows a duty the attendance view withheld.
 */
export function PersonAttendanceDay({ personId }: { personId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const today = todayInToronto();
  const requested = params.get('date');
  const date = isCalendarDateParam(requested) ? requested : today;

  const day = useApiQuery(
    `${ATTENDANCE_DAY_ROUTES.personDay(personId)}${queryString({ date })}`,
    attendanceDayViewSchema,
  );
  // Never show another Person's or day's figures while the requested one loads.
  const view =
    day.data && day.data.personId === personId && day.data.date === date && !day.loading
      ? day.data
      : null;

  const canReadSchedule = perms.hasUnit('schedules.read');
  const segments = useApiQuery(
    canReadSchedule && view
      ? `${SCHEDULE_ROUTES.expectedSegments}${queryString({ personId, from: date, to: date })}`
      : null,
    expectedSegmentsResponseSchema,
  );
  const person = useApiQuery(
    perms.has('workforce.read') && view ? `/people/${personId}` : null,
    personDetailSchema,
  );

  const allowed = useMemo(
    () => (view ? new Set(view.assignments.map((a) => a.assignmentId)) : new Set<string>()),
    [view],
  );
  const segmentItems = useMemo(() => {
    const data = segments.data;
    if (!view || !data || segments.loading || data.personId !== personId) return [];
    return data.items.filter(
      (s) =>
        s.role !== 'UNCOVERED' &&
        s.personId === personId &&
        s.localDate === date &&
        s.assignmentId !== null &&
        (view.visibility === 'FULL' || allowed.has(s.assignmentId)),
    );
  }, [segments.data, segments.loading, view, personId, date, allowed]);

  const ids = useMemo(
    () => [
      ...new Set([
        ...(view?.assignments.map((a) => a.assignmentId) ?? []),
        ...segmentItems.map((s) => s.assignmentId as string),
      ]),
    ],
    [view, segmentItems],
  );
  const names = useAssignmentNames(ids, null);
  const label = (id: string) => {
    const n = names(id);
    return n ? `${n.positionTitle} · ${n.programName}` : null;
  };
  const expected: ExpectedItem[] = segmentItems.map((s) => ({
    key: `${s.role}-${s.occurrenceId}-${s.startAt}`,
    assignmentId: s.assignmentId,
    startAt: s.startAt,
    endAt: s.endAt,
    label: `${s.role === 'COVERAGE' ? 'Covering: ' : ''}${dutyLabel(
      s.label,
      s.assignmentId ? names(s.assignmentId) : null,
    )}`,
  }));

  const go = (next: string) =>
    router.replace(`${pathname}?${new URLSearchParams({ date: next }).toString()}`, {
      scroll: false,
    });
  const name = person.data && person.data.id === personId ? person.data.displayName : 'Person';

  const back = (
    <Link
      href={perms.hasOrg('workforce.read') ? `/workforce/people/${personId}` : '/team'}
      className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
    >
      <ArrowLeft aria-hidden className="size-4" />
      {perms.hasOrg('workforce.read') ? 'Back to the profile' : 'Back to my team'}
    </Link>
  );

  if (!day.loading && (day.error?.code === 'NOT_FOUND' || day.error?.code === 'FORBIDDEN')) {
    return (
      <div className="space-y-4">
        {back}
        <PageHeading title="Attendance" />
        <Alert tone="info" title="This attendance is not available">
          The person does not exist, or their attendance on this date is not visible with your
          access.
        </Alert>
        <Button variant="secondary" onClick={() => go(today)}>
          Show today
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {back}
      <PageHeading
        title={<span className="break-words">Attendance: {name}</span>}
        description="One day of clocked time, breaks and confirmations, as calculated by the system."
      />
      <nav aria-label="Related pages" className="flex flex-wrap gap-x-4 text-sm">
        <Link
          href={`/attendance/people/${personId}/events${queryString({ from: date, to: date })}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          Attendance records and corrections
        </Link>
        <Link
          href={`/attendance/people/${personId}/timesheet${queryString({ week: mondayOf(date) })}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          Timesheet
        </Link>
        <Link
          href={`/attendance/people/${personId}/approvals${queryString({ date })}`}
          className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
        >
          Approvals
        </Link>
        {perms.hasOrg('attendance.read') ? (
          <Link
            href={`/attendance/people/${personId}/allocations${queryString({ date })}`}
            className="inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline"
          >
            Allocation decisions
          </Link>
        ) : null}
      </nav>
      <DayNav
        date={date}
        today={today}
        onDate={go}
        onRefresh={() => {
          day.reload();
          segments.reload();
        }}
        refreshing={day.loading}
      />
      {day.error && !day.loading ? (
        day.error.code === 'SERVICE_UNAVAILABLE' ? (
          <Alert tone="warning" title="Attendance is temporarily unavailable">
            {day.error.detail} Try again in a few minutes.
            <div className="mt-2">
              <Button variant="secondary" onClick={day.reload}>
                Try again
              </Button>
            </div>
          </Alert>
        ) : (
          <ErrorWithReload error={day.error} onReload={day.reload} />
        )
      ) : !view ? (
        <Spinner label="Loading attendance" />
      ) : (
        <AttendanceDayDetail
          view={view}
          expected={expected}
          expectedAvailable={canReadSchedule && !segments.error}
          label={label}
          loadedAt={day.loadedAt}
        />
      )}
    </div>
  );
}

/** The duty's own label (or position) and its program, when the caller may see the names. */
function dutyLabel(
  own: string | null,
  name: { positionTitle: string; programName: string } | null | undefined,
): string {
  if (!name) return own ?? 'Duty';
  return `${own ?? name.positionTitle} · ${name.programName}`;
}
