'use client';

import {
  ATTENDANCE_DAY_ROUTES,
  type AttendanceCorrectionRequest,
  attendanceDayViewSchema,
  MY_SCHEDULE_ROUTES,
  myScheduleResponseSchema,
} from '@iok/contracts';
import { History, KeyRound, MessageSquareWarning, Table2 } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { currentStatus, isCalendarDateParam } from '@/lib/attendance';
import { mondayOf } from '@/lib/attendance-lists';
import { formatDateTime, formatTime, todayInToronto } from '@/lib/format';
import { formatLongDate } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { CorrectionRequestDialog } from './correction-dialog';
import { AttendanceDayDetail } from './day-detail';
import { DayNav } from './day-nav';
import type { ExpectedItem } from './timeline';

export const LINK_BUTTON =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';

/**
 * My Attendance (FRONTEND-AND-UX §3): today by default, or any day (`?date=`). Reads only the
 * caller's own day (`GET /me/attendance/day`, SELF `attendance.read`) and, when the caller can
 * read their schedule, their published duties (`GET /me/schedule`). The web never captures
 * attendance (kiosk only). The caller's own correction requests, with withdrawal of those still
 * waiting for review, are on `/my-attendance/requests` (`GET /me/attendance/correction-requests`).
 */
export function MyAttendance() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const today = todayInToronto();
  const requested = params.get('date');
  const date = isCalendarDateParam(requested) ? requested : today;
  const [reporting, setReporting] = useState(false);
  const [submitted, setSubmitted] = useState<AttendanceCorrectionRequest | null>(null);

  const day = useApiQuery(
    `${ATTENDANCE_DAY_ROUTES.myDay}${queryString({ date })}`,
    attendanceDayViewSchema,
  );
  const canReadSchedule = perms.has('schedules.read');
  const schedule = useApiQuery(
    canReadSchedule
      ? `${MY_SCHEDULE_ROUTES.schedule}${queryString({ from: date, to: date })}`
      : null,
    myScheduleResponseSchema,
  );

  // Never show another day's figures while the requested day loads (stale-data guard).
  const view = day.data && day.data.date === date && !day.loading ? day.data : null;
  const scheduleItems = useMemo(
    () =>
      schedule.data && !schedule.loading
        ? schedule.data.items.filter((i) => i.localDate === date)
        : [],
    [schedule.data, schedule.loading, date],
  );
  const expected = useMemo<ExpectedItem[]>(
    () =>
      scheduleItems.flatMap((item) => {
        const label = `${item.label ?? item.positionName} · ${item.programName}`;
        const parts = item.role === 'COVERAGE' ? [item.interval] : item.expected;
        return parts.map((p) => ({
          key: `${item.role}-${item.coverageId ?? item.occurrenceId}-${p.startAt}`,
          assignmentId: item.assignmentId,
          startAt: p.startAt,
          endAt: p.endAt,
          label: item.role === 'COVERAGE' ? `Covering: ${label}` : label,
        }));
      }),
    [scheduleItems],
  );
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of scheduleItems) map.set(i.assignmentId, `${i.positionName} · ${i.programName}`);
    return map;
  }, [scheduleItems]);

  const go = (next: string) => {
    setSubmitted(null);
    router.replace(`${pathname}?${new URLSearchParams({ date: next }).toString()}`, {
      scroll: false,
    });
  };

  const heading = (
    <PageHeading
      title="My Attendance"
      description="Your clocked time, breaks and confirmations as recorded at the kiosk."
      actions={
        <div className="flex flex-wrap gap-2">
          <Link
            href={`/my-attendance/timesheet${queryString({ week: mondayOf(date) })}`}
            className={LINK_BUTTON}
          >
            <Table2 aria-hidden className="size-4" />
            My timesheet
          </Link>
          <Link href="/my-attendance/requests" className={LINK_BUTTON}>
            <History aria-hidden className="size-4" />
            My requests
          </Link>
          <Link href="/my-attendance/pin" className={LINK_BUTTON}>
            <KeyRound aria-hidden className="size-4" />
            Kiosk PIN
          </Link>
        </div>
      }
    />
  );

  if (!day.loading && day.error?.code === 'NOT_FOUND') {
    return (
      <div className="space-y-5">
        {heading}
        <Alert tone="info" title="No attendance to show">
          Your account is not linked to a person record. Ask an administrator if you expected to see
          your attendance here.
        </Alert>
      </div>
    );
  }

  const status = view && date === today ? currentStatus(view.sessions) : null;

  return (
    <div className="space-y-5">
      {heading}
      <DayNav
        date={date}
        today={today}
        onDate={go}
        onRefresh={() => {
          day.reload();
          schedule.reload();
        }}
        refreshing={day.loading}
      />
      {submitted ? (
        <Alert tone="success" title="Your request was sent">
          Sent {formatDateTime(submitted.submittedAt)} for {formatLongDate(submitted.localDate)}. A
          reviewer will decide it; your attendance does not change until then.{' '}
          <Link href="/my-attendance/requests" className="font-medium underline">
            See your requests
          </Link>
        </Alert>
      ) : null}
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
        <Spinner label="Loading your attendance" />
      ) : (
        <>
          {status ? (
            <Card>
              <CardBody>
                <p className="text-lg font-semibold text-ink" data-testid="current-status">
                  {status.kind === 'ON_BREAK'
                    ? `On break since ${formatTime(status.since)}`
                    : status.kind === 'CLOCKED_IN'
                      ? `Clocked in since ${formatTime(status.since)}`
                      : status.kind === 'CLOCKED_OUT'
                        ? `Clocked out at ${formatTime(status.at)}`
                        : 'Not clocked in today'}
                </p>
                <p className="text-sm text-ink-muted">
                  Clock in and out at an attendance kiosk. This page does not record attendance.
                </p>
              </CardBody>
            </Card>
          ) : null}
          {canReadSchedule && schedule.error ? (
            <Alert tone="warning" title="Your duties could not be loaded">
              Your attendance is shown without your published duties.
            </Alert>
          ) : null}
          <AttendanceDayDetail
            view={view}
            expected={expected}
            expectedAvailable={canReadSchedule && !schedule.error}
            label={(id) => names.get(id) ?? null}
            loadedAt={day.loadedAt}
          />
          <Card>
            <CardBody className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-ink-muted">
                Is something missing or wrong for {formatLongDate(date)}?
              </p>
              <Button
                variant="secondary"
                icon={<MessageSquareWarning aria-hidden className="size-4" />}
                onClick={() => setReporting(true)}
                disabled={date > today}
              >
                Something&apos;s wrong
              </Button>
            </CardBody>
          </Card>
        </>
      )}
      <CorrectionRequestDialog
        open={reporting}
        date={date}
        onClose={() => setReporting(false)}
        onSubmitted={(request) => {
          setReporting(false);
          setSubmitted(request);
        }}
      />
    </div>
  );
}
