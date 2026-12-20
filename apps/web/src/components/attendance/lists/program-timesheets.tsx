'use client';

import {
  ATTENDANCE_READ_ROUTES,
  ATTENDANCE_TIMESHEET_PAGE_LIMIT,
  type AttendanceTimesheet,
  attendanceTimesheetListSchema,
} from '@iok/contracts';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CursorPager, ReviewError, useCursorStack } from '@/components/attendance/review/review-ui';
import { usePersonNames } from '@/components/attendance/review/use-person-names';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { type Period, periodQuery } from '@/lib/attendance-lists';
import { queryString } from '@/lib/workforce';
import { useApiQuery } from '@/lib/use-api';
import { PeriodPicker } from './period-picker';
import { samePeriod, usePeriodParam } from './person-timesheet';
import { type AssignmentLabel, TimesheetDays, TimesheetSummary } from './timesheet-view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Program timesheets (FRONTEND-AND-UX §2.4; `GET /attendance/timesheets`). One program and one
 * period, at most 10 people per page (the API's limit, unchanged), keyset-paged with the API's
 * cursor. Only organization-wide or program attendance readers may list a program; supervision
 * alone never does, and a program outside the reader's access is an empty list. The API decides
 * each Person, each date (historical scope) and FULL or CLIPPED; nothing is totalled across
 * people here.
 */
export function ProgramTimesheets() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { period, problem, today, setPeriod } = usePeriodParam();
  const { programs, loading: programsLoading } = useProgramOptions();
  const requested = params.get('programId');
  const programId = requested && UUID.test(requested) ? requested.toLowerCase() : '';
  const [refreshes, setRefreshes] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const setProgram = (id: string) =>
    router.replace(
      `${pathname}${queryString({ ...periodQuery(period), programId: id || undefined })}`,
      {
        scroll: false,
      },
    );

  return (
    <div className="space-y-5">
      <PageHeading
        title="Program timesheets"
        description={`Calculated time for the people in one program, ${ATTENDANCE_TIMESHEET_PAGE_LIMIT} people per page. These figures are not approved and are not payroll figures.`}
      />
      <PeriodPicker
        key={JSON.stringify(period)}
        period={period}
        today={today}
        onPeriod={setPeriod}
        onRefresh={() => setRefreshes((n) => n + 1)}
        refreshing={refreshing}
        problem={problem}
      >
        <Select
          label="Program"
          value={programId}
          disabled={programsLoading}
          onChange={(e) => setProgram(e.target.value)}
          options={[
            { value: '', label: 'Choose a program' },
            ...programs.map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
      </PeriodPicker>
      {programId ? (
        <ProgramPage
          key={`${programId}|${JSON.stringify(period)}`}
          programId={programId}
          period={period}
          refreshes={refreshes}
          onLoading={setRefreshing}
        />
      ) : (
        <Alert tone="info" title="Choose a program">
          Program timesheets are listed one program at a time.
        </Alert>
      )}
    </div>
  );
}

function ProgramPage({
  programId,
  period,
  refreshes,
  onLoading,
}: {
  programId: string;
  period: Period;
  /** Incremented by the Refresh button: reload the current page (the cursor is kept). */
  refreshes: number;
  /** Reports loading to the period controls (the Refresh button's busy state). */
  onLoading: (loading: boolean) => void;
}) {
  const pages = useCursorStack();
  const list = useApiQuery(
    `${ATTENDANCE_READ_ROUTES.timesheets}${queryString({
      ...periodQuery(period),
      programId,
      limit: ATTENDANCE_TIMESHEET_PAGE_LIMIT,
      cursor: pages.cursor,
    })}`,
    attendanceTimesheetListSchema,
  );
  useEffect(() => onLoading(list.loading), [list.loading, onLoading]);
  const seen = useRef(refreshes);
  const { reload } = list;
  useEffect(() => {
    if (seen.current === refreshes) return;
    seen.current = refreshes;
    reload();
  }, [refreshes, reload]);
  const data = list.data && !list.loading && samePeriod(list.data, period) ? list.data : null;
  const items = useMemo(() => data?.items ?? [], [data]);
  const personName = usePersonNames(items.map((i) => i.personId));
  const assignmentName = useAssignmentNames(
    items.flatMap((i) => i.assignments.map((a) => a.assignmentId)),
    // Per-assignment lookups for the people shown only (no program-wide prefetch).
    null,
  );
  const assignmentLabel: AssignmentLabel = (id) => {
    const n = assignmentName(id);
    return n ? `${n.positionTitle} · ${n.programName}` : null;
  };

  if (list.error && !list.loading) {
    return <ReviewError read error={list.error} onRefresh={list.reload} />;
  }
  if (!data) return <Spinner label="Loading timesheets" />;
  return (
    <Card>
      <CardBody className="space-y-4">
        {items.length === 0 ? (
          <p className="text-sm text-ink-muted">
            {pages.hasPrevious
              ? 'No more people on this page.'
              : 'No timesheets to show for this program and period with your access.'}
          </p>
        ) : (
          <ul className="divide-y divide-line" aria-label="Timesheets">
            {items.map((sheet) => (
              <PersonSheet
                key={sheet.personId}
                sheet={sheet}
                period={period}
                name={personName(sheet.personId) ?? 'Person'}
                assignmentLabel={assignmentLabel}
              />
            ))}
          </ul>
        )}
        <CursorPager
          hasPrevious={pages.hasPrevious}
          nextCursor={data.nextCursor}
          shown={items.length}
          onPrevious={pages.previous}
          onNext={pages.next}
        />
      </CardBody>
    </Card>
  );
}

function PersonSheet({
  sheet,
  period,
  name,
  assignmentLabel,
}: {
  sheet: AttendanceTimesheet;
  period: Period;
  name: string;
  assignmentLabel: AssignmentLabel;
}) {
  const base = `/attendance/people/${sheet.personId}`;
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-ink [overflow-wrap:anywhere]">
          <Link
            href={`${base}/timesheet${queryString(periodQuery(period))}`}
            className="hover:underline"
          >
            {name}
          </Link>
        </h2>
        {sheet.visibility === 'CLIPPED' ? (
          <StatusBadge tone="neutral">Limited view</StatusBadge>
        ) : null}
      </div>
      <TimesheetSummary sheet={sheet} />
      <details className="rounded-control border border-line">
        <summary className="min-h-11 cursor-pointer px-3 py-2.5 text-sm font-medium text-ink">
          Days<span className="sr-only"> for {name}</span> ({sheet.days.length})
        </summary>
        <div className="px-3 pb-3">
          <TimesheetDays
            sheet={sheet}
            dayHref={(date) => `${base}${queryString({ date })}`}
            assignmentLabel={assignmentLabel}
          />
        </div>
      </details>
    </li>
  );
}
