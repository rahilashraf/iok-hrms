'use client';

import {
  ATTENDANCE_READ_ROUTES,
  type AttendanceDayListItem,
  attendanceDayListSchema,
} from '@iok/contracts';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo } from 'react';
import { CursorPager, ReviewError, useCursorStack } from '@/components/attendance/review/review-ui';
import { usePersonNames } from '@/components/attendance/review/use-person-names';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { isCalendarDateParam } from '@/lib/attendance';
import {
  approvalChip,
  derivationChips,
  mondayOf,
  rowFigures,
  rowStatus,
  rowTimes,
} from '@/lib/attendance-lists';
import { todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { DayNav } from '../day-nav';
import { Chips, Figures } from './timesheet-view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** People per page (the API allows up to 100; names are looked up for the rows shown). */
export const DAY_LIST_PAGE_SIZE = 25;

const LINK =
  'inline-flex min-h-11 items-center font-medium text-brand-700 hover:underline focus-visible:outline-2 focus-visible:outline-focus';

/**
 * Daily attendance (FRONTEND-AND-UX §2.2; API-CONTRACTS §6, `GET /attendance/day`). One row per
 * Person the API lists for the reader on the date, keyset-paged with the API's cursor. The API
 * decides who is listed and how much each row shows (FULL or CLIPPED, historical scope on the
 * date, age protection). Nothing is counted, totalled or inferred here: a Person who is not
 * listed is not "absent", and a CLIPPED row has no live status. `?date=` and `?programId=` keep
 * the filters in the address so the page can be linked and reloaded.
 */
export function DailyAttendance() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const today = todayInToronto();
  const requestedDate = params.get('date');
  const date = isCalendarDateParam(requestedDate) ? requestedDate : today;
  const requestedProgram = params.get('programId');
  const programId =
    requestedProgram && UUID.test(requestedProgram) ? requestedProgram.toLowerCase() : '';
  const { programs, loading: programsLoading } = useProgramOptions();
  const org = perms.hasOrg('attendance.read');

  const go = (next: { date?: string; programId?: string }) =>
    router.replace(
      `${pathname}${queryString({
        date: next.date ?? date,
        programId: (next.programId ?? programId) || undefined,
      })}`,
      { scroll: false },
    );

  return (
    <div className="space-y-5">
      <PageHeading
        title="Daily attendance"
        description="Recorded clock times, calculated time and review state for one day, for the people your access covers."
      />
      <DayNavWithList
        key={`${date}|${programId}`}
        date={date}
        today={today}
        programId={programId}
        onDate={(d) => go({ date: d })}
        filter={
          <Card>
            <CardBody className="space-y-2">
              <Select
                label="Program"
                value={programId}
                disabled={programsLoading}
                hint="A program filter lists people through organization-wide or program access only. People you only supervise appear under “All people you can see”."
                onChange={(e) => go({ programId: e.target.value })}
                options={[
                  { value: '', label: org ? 'All programs' : 'All people you can see' },
                  ...programs.map((p) => ({ value: p.id, label: p.name })),
                ]}
                className="max-w-md"
              />
            </CardBody>
          </Card>
        }
      />
    </div>
  );
}

/** The list for one date and filter; remounted when either changes, so paging restarts. */
function DayNavWithList({
  date,
  today,
  programId,
  onDate,
  filter,
}: {
  date: string;
  today: string;
  programId: string;
  onDate: (d: string) => void;
  filter: React.ReactNode;
}) {
  const pages = useCursorStack();
  const list = useApiQuery(
    `${ATTENDANCE_READ_ROUTES.programDay}${queryString({
      date,
      programId: programId || undefined,
      limit: DAY_LIST_PAGE_SIZE,
      cursor: pages.cursor,
    })}`,
    attendanceDayListSchema,
  );
  // Never show another date's rows while the requested date loads (stale-data guard).
  const data = list.data && list.data.date === date && !list.loading ? list.data : null;
  const items = useMemo(() => data?.items ?? [], [data]);
  const personName = usePersonNames(items.map((i) => i.personId));
  const assignmentName = useAssignmentNames(
    items.flatMap((i) => i.assignments.map((a) => a.assignmentId)),
    // Per-assignment lookups for the rows shown only (no program-wide prefetch).
    null,
  );
  const assignmentLabel = (id: string) => {
    const n = assignmentName(id);
    return n ? `${n.positionTitle} · ${n.programName}` : null;
  };
  const clipped = items.some((i) => i.visibility === 'CLIPPED');

  return (
    <>
      <DayNav
        date={date}
        today={today}
        onDate={onDate}
        onRefresh={list.reload}
        refreshing={list.loading}
      />
      {filter}
      {list.error && !list.loading ? (
        <ReviewError read error={list.error} onRefresh={list.reload} />
      ) : !data ? (
        <Spinner label="Loading daily attendance" />
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {clipped ? (
              <Alert tone="info" title="Some rows are a limited view">
                A limited view shows only time within duties you cover. It has no live status and no
                daily totals.
              </Alert>
            ) : null}
            {items.length === 0 ? (
              <p className="text-sm text-ink-muted">
                {pages.hasPrevious
                  ? 'No more people on this page.'
                  : 'No people to show for this date and filter with your access.'}
              </p>
            ) : (
              <ul className="divide-y divide-line" aria-label="People">
                {items.map((item) => (
                  <DayRow
                    key={item.personId}
                    item={item}
                    date={date}
                    name={personName(item.personId) ?? 'Person'}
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
      )}
    </>
  );
}

function DayRow({
  item,
  date,
  name,
  assignmentLabel,
}: {
  item: AttendanceDayListItem;
  date: string;
  name: string;
  assignmentLabel: (id: string) => string | null;
}) {
  const status = rowStatus(item);
  const times = rowTimes(item);
  const chips = derivationChips(item.derivation, item.exceptions);
  const base = `/attendance/people/${item.personId}`;
  const forName = <span className="sr-only"> for {name}</span>;
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-ink [overflow-wrap:anywhere]">
          <Link href={`${base}${queryString({ date })}`} className="hover:underline">
            {name}
          </Link>
        </h2>
        {status ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
        {item.visibility === 'CLIPPED' ? (
          <StatusBadge tone="neutral">Limited view</StatusBadge>
        ) : null}
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div className="flex justify-between gap-3 border-b border-line py-1">
          <dt className="text-ink-muted">{times.startTerm}</dt>
          <dd className="font-medium whitespace-nowrap text-ink">{times.start}</dd>
        </div>
        <div className="flex justify-between gap-3 border-b border-line py-1">
          <dt className="text-ink-muted">{times.endTerm}</dt>
          <dd className="font-medium whitespace-nowrap text-ink">{times.end}</dd>
        </div>
        <div className="flex justify-between gap-3 border-b border-line py-1">
          <dt className="text-ink-muted">Sessions</dt>
          <dd className="font-medium whitespace-nowrap text-ink">{item.sessions.count}</dd>
        </div>
      </dl>
      <Figures figures={rowFigures(item)} />
      <Chips chips={chips} />
      {item.assignments.length > 0 ? (
        <ul className="space-y-1 text-sm" aria-label={`Approval by assignment for ${name}`}>
          {item.assignments.map((a) => {
            const chip = approvalChip(a);
            return (
              <li
                key={a.assignmentId}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span className="text-ink-muted [overflow-wrap:anywhere]">
                  {assignmentLabel(a.assignmentId) ?? 'Assignment (name not available)'}
                </span>
                <StatusBadge tone={chip.tone} wrap>
                  {chip.label}
                </StatusBadge>
              </li>
            );
          })}
        </ul>
      ) : null}
      <nav aria-label={`Links for ${name}`} className="flex flex-wrap gap-x-4 text-sm">
        <Link href={`${base}${queryString({ date })}`} className={LINK}>
          Day detail and exceptions{forName}
        </Link>
        <Link href={`${base}/timesheet${queryString({ week: mondayOf(date) })}`} className={LINK}>
          Timesheet{forName}
        </Link>
        <Link href={`${base}/events${queryString({ from: date, to: date })}`} className={LINK}>
          Records{forName}
        </Link>
        <Link href={`${base}/approvals${queryString({ date })}`} className={LINK}>
          Approvals{forName}
        </Link>
      </nav>
    </li>
  );
}
