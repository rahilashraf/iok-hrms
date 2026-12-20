'use client';

import {
  ATTENDANCE_READ_ROUTES,
  type AttendanceTimesheet,
  attendanceTimesheetSchema,
} from '@iok/contracts';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ReviewError } from '@/components/attendance/review/review-ui';
import { usePersonNames } from '@/components/attendance/review/use-person-names';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { type Period, parsePeriod, periodBounds, periodQuery } from '@/lib/attendance-lists';
import { todayInToronto } from '@/lib/format';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PeriodPicker } from './period-picker';
import { TimesheetView } from './timesheet-view';

/** The period in the address (`?week=` or `?from=&to=`), and a way to change it. */
export function usePeriodParam(): {
  period: Period;
  problem: string | null;
  today: string;
  setPeriod: (p: Period) => void;
} {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayInToronto();
  const { period, problem } = parsePeriod(
    { week: params.get('week'), from: params.get('from'), to: params.get('to') },
    today,
  );
  const setPeriod = (p: Period) => {
    const next = new URLSearchParams(params.toString());
    next.delete('week');
    next.delete('from');
    next.delete('to');
    next.delete('cursor');
    for (const [k, v] of Object.entries(periodQuery(p))) next.set(k, v);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };
  return { period, problem, today, setPeriod };
}

/** Same period as requested? (Never show another period's figures while one loads.) */
export function samePeriod(sheet: { from: string; to: string }, p: Period): boolean {
  const { from, to } = periodBounds(p);
  return sheet.from === from && sheet.to === to;
}

/**
 * One Person's timesheet (FRONTEND-AND-UX §2.4; `GET /attendance/people/:id/timesheet`). The API
 * decides coverage on each date (historical scope), FULL or CLIPPED, and age protection; a
 * hidden or unknown Person is the generic "not available". Totals are the API's sums of
 * calculated days, shown with every caveat; nothing is summed here.
 */
export function PersonTimesheet({ personId }: { personId: string }) {
  const { period, problem, today, setPeriod } = usePeriodParam();
  const sheet = useApiQuery(
    `${ATTENDANCE_READ_ROUTES.personTimesheet(personId)}${queryString(periodQuery(period))}`,
    attendanceTimesheetSchema,
  );
  const data: AttendanceTimesheet | null =
    sheet.data &&
    !sheet.loading &&
    sheet.data.personId === personId &&
    samePeriod(sheet.data, period)
      ? sheet.data
      : null;
  const personName = usePersonNames([personId]);
  const name = personName(personId) ?? 'Person';
  const assignmentName = useAssignmentNames(
    data?.assignments.map((a) => a.assignmentId) ?? [],
    null,
  );
  const assignmentLabel = (id: string) => {
    const n = assignmentName(id);
    return n ? `${n.positionTitle} · ${n.programName}` : null;
  };

  return (
    <div className="space-y-5">
      <Link
        href="/attendance/daily"
        className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
      >
        <ArrowLeft aria-hidden className="size-4" />
        Daily attendance
      </Link>
      <PageHeading
        title={<span className="break-words">Timesheet: {name}</span>}
        description="Calculated time for each day of the period. These figures are not approved and are not payroll figures."
      />
      <PeriodPicker
        key={JSON.stringify(period)}
        period={period}
        today={today}
        onPeriod={setPeriod}
        onRefresh={sheet.reload}
        refreshing={sheet.loading}
        problem={problem}
      />
      {sheet.error && !sheet.loading ? (
        <ReviewError read error={sheet.error} onRefresh={sheet.reload} />
      ) : !data ? (
        <Spinner label="Loading timesheet" />
      ) : (
        <TimesheetView
          sheet={data}
          dayHref={(date) => `/attendance/people/${personId}${queryString({ date })}`}
          assignmentLabel={assignmentLabel}
        />
      )}
    </div>
  );
}
