'use client';

import { ATTENDANCE_READ_ROUTES, attendanceTimesheetSchema } from '@iok/contracts';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { ReviewError } from '@/components/attendance/review/review-ui';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { periodQuery } from '@/lib/attendance-lists';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PeriodPicker } from './period-picker';
import { samePeriod, usePeriodParam } from './person-timesheet';
import { TimesheetView } from './timesheet-view';

/**
 * My timesheet (FRONTEND-AND-UX §3; `GET /me/attendance/timesheet`, SELF). The caller's own
 * calculated time for a week or a custom range. Assignment names are not looked up (a SELF
 * reader may not read assignments); each day links to My Attendance for that day.
 */
export function MyTimesheet() {
  const { period, problem, today, setPeriod } = usePeriodParam();
  const sheet = useApiQuery(
    `${ATTENDANCE_READ_ROUTES.myTimesheet}${queryString(periodQuery(period))}`,
    attendanceTimesheetSchema,
  );
  const data = sheet.data && !sheet.loading && samePeriod(sheet.data, period) ? sheet.data : null;

  return (
    <div className="space-y-5">
      <Link
        href="/my-attendance"
        className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
      >
        <ArrowLeft aria-hidden className="size-4" />
        My attendance
      </Link>
      <PageHeading
        title="My timesheet"
        description="Your calculated time for each day of the period. These figures are not approved and are not payroll figures."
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
        <Spinner label="Loading your timesheet" />
      ) : (
        <TimesheetView
          sheet={data}
          dayHref={(date) => `/my-attendance${queryString({ date })}`}
          assignmentLabel={() => null}
        />
      )}
    </div>
  );
}
