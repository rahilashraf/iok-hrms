'use client';

import { MY_SCHEDULE_ROUTES, type MyScheduleItem, myScheduleResponseSchema } from '@iok/contracts';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { intervalText } from '@/lib/coverage';
import { todayInToronto } from '@/lib/format';
import {
  addDays,
  datesFrom,
  daysBetween,
  formatDayHeading,
  formatLongDate,
  isDate,
  weekStart,
} from '@/lib/scheduling';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';

const colleague = (c: { displayName: string | null; withheld: boolean } | null) =>
  c && !c.withheld && c.displayName ? c.displayName : 'a colleague';

/** One published duty or cover, for the person themselves (no reasons, pay or drafts). */
function DutyItem({ item }: { item: MyScheduleItem }) {
  const covering = item.role === 'COVERAGE';
  const partlyMine =
    !covering &&
    item.expected.length > 0 &&
    (item.coveredBy.length > 0 || item.released.length > 0);
  const notMine = !covering && item.expected.length === 0;
  return (
    <li
      className={`rounded-card border border-line border-l-4 bg-surface p-3 ${
        covering ? 'border-l-info-700' : notMine ? 'border-l-line' : 'border-l-success-700'
      }`}
    >
      <p className="font-medium text-ink">
        {intervalText(item.interval)}
        <span className="text-ink-muted"> · {item.label ?? item.positionName}</span>
      </p>
      <p className="text-sm text-ink-muted [overflow-wrap:anywhere]">
        {item.programName} · {item.positionName}
        {item.workLocationName ? ` · ${item.workLocationName}` : ''}
      </p>
      <div className="mt-1 flex flex-wrap gap-1">
        <StatusBadge tone="success">Published</StatusBadge>
        {covering ? (
          <StatusBadge tone="info" wrap>
            Covering for {colleague(item.coveringFor)}
          </StatusBadge>
        ) : null}
        {notMine ? <StatusBadge tone="neutral">You are not working this duty</StatusBadge> : null}
        {partlyMine ? <StatusBadge tone="warning">Part of this duty only</StatusBadge> : null}
      </div>
      {!covering && (item.coveredBy.length > 0 || item.released.length > 0) ? (
        <ul className="mt-2 space-y-0.5 text-sm text-ink-muted">
          {item.expected.length > 0 ? (
            <li>You work: {item.expected.map((e) => intervalText(e)).join(', ')}</li>
          ) : null}
          {item.coveredBy.map((c) => (
            <li key={c.interval.startAt}>
              {intervalText(c.interval)} covered by {colleague(c.by)}
            </li>
          ))}
          {item.released.map((r) => (
            <li key={r.startAt}>{intervalText(r)}: you are released from this time</li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * My Schedule (brief §9; `GET /me/schedule`). Published duties and cover of the account's linked
 * Person only, grouped by local date; agenda by default on phones. No clock or presence
 * controls (Phase 4).
 */
export function MySchedule() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayInToronto();
  const linkedFrom = params.get('from');
  const linkedTo = params.get('to');
  // The concise agenda is the default on every screen (brief §9); the week grid is optional.
  const view = params.get('view') === 'week' ? 'week' : 'agenda';
  const anchor = isDate(params.get('date') ?? '') ? (params.get('date') as string) : today;
  const range = useMemo(() => {
    if (
      isDate(linkedFrom ?? '') &&
      isDate(linkedTo ?? '') &&
      (linkedTo as string) >= (linkedFrom as string)
    ) {
      const from = linkedFrom as string;
      const to =
        daysBetween(from, linkedTo as string) > 92 ? addDays(from, 92) : (linkedTo as string);
      return { from, to };
    }
    if (view === 'week') {
      const from = weekStart(anchor);
      return { from, to: addDays(from, 6) };
    }
    return { from: anchor, to: addDays(anchor, 13) };
  }, [linkedFrom, linkedTo, view, anchor]);
  const schedule = useApiQuery(
    `${MY_SCHEDULE_ROUTES.schedule}${queryString(range)}`,
    myScheduleResponseSchema,
  );
  const go = (patch: Record<string, string>) => {
    const next = new URLSearchParams({ view, date: anchor, ...patch });
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };
  const byDate = useMemo(() => {
    const map = new Map<string, MyScheduleItem[]>();
    for (const item of schedule.data?.items ?? []) {
      const list = map.get(item.localDate) ?? [];
      list.push(item);
      map.set(item.localDate, list);
    }
    for (const list of map.values())
      list.sort((a, b) => a.interval.startAt.localeCompare(b.interval.startAt));
    return map;
  }, [schedule.data]);
  const days = datesFrom(range.from, daysBetween(range.from, range.to) + 1);
  const step = view === 'week' ? 7 : 14;

  if (schedule.error?.code === 'NOT_FOUND') {
    return (
      <div className="space-y-5">
        <PageHeading title="My Schedule" />
        <Alert tone="info" title="No schedule to show">
          Your account is not linked to a person record. Ask an administrator if you expected to see
          your duties here.
        </Alert>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeading
        title="My Schedule"
        description="Your published duties and the cover you do for others. Changes still being prepared are not shown until they are published."
      />
      <Card>
        <CardBody className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              aria-label={view === 'week' ? 'Previous week' : 'Previous two weeks'}
              icon={<ChevronLeft aria-hidden className="size-4" />}
              onClick={() => go({ date: addDays(range.from, -step) })}
            />
            <Button variant="secondary" onClick={() => go({ date: today })}>
              Today
            </Button>
            <Button
              variant="secondary"
              aria-label={view === 'week' ? 'Next week' : 'Next two weeks'}
              icon={<ChevronRight aria-hidden className="size-4" />}
              onClick={() => go({ date: addDays(range.from, step) })}
            />
          </div>
          <p className="text-sm font-medium text-ink" aria-live="polite">
            {formatLongDate(range.from)} to {formatLongDate(range.to)}
          </p>
          <div role="group" aria-label="Schedule view" className="flex gap-1">
            <Button
              variant={view === 'agenda' ? 'primary' : 'secondary'}
              aria-pressed={view === 'agenda'}
              onClick={() => go({ view: 'agenda' })}
            >
              Agenda
            </Button>
            <Button
              variant={view === 'week' ? 'primary' : 'secondary'}
              aria-pressed={view === 'week'}
              onClick={() => go({ view: 'week' })}
            >
              Week
            </Button>
          </div>
        </CardBody>
      </Card>

      {schedule.error ? (
        <ErrorWithReload error={schedule.error} onReload={schedule.reload} />
      ) : !schedule.data ? (
        <Spinner label="Loading your schedule" />
      ) : schedule.data.items.length === 0 ? (
        <Card>
          <EmptyState title="No duties in this period">
            You have no published duties between {formatLongDate(range.from)} and{' '}
            {formatLongDate(range.to)}.
          </EmptyState>
        </Card>
      ) : view === 'week' ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {days.map((d) => (
            <section key={d} aria-labelledby={`day-${d}`} className="min-w-0 space-y-2">
              <h2
                id={`day-${d}`}
                className={`text-sm font-semibold ${d === today ? 'text-brand-700' : 'text-ink'}`}
              >
                {formatDayHeading(d)}
                {d === today ? <span className="sr-only"> (today)</span> : null}
              </h2>
              {(byDate.get(d) ?? []).length === 0 ? (
                <p className="text-sm text-ink-subtle">Nothing</p>
              ) : (
                <ul className="space-y-2">
                  {(byDate.get(d) ?? []).map((item) => (
                    <DutyItem
                      key={`${item.role}-${item.coverageId ?? item.occurrenceId}`}
                      item={item}
                    />
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {days
            .filter((d) => byDate.has(d))
            .map((d) => (
              <section key={d} aria-labelledby={`day-${d}`} className="space-y-2">
                <h2 id={`day-${d}`} className="text-sm font-semibold text-ink">
                  {formatLongDate(d)}
                  {d === today ? ' (today)' : ''}
                </h2>
                <ul className="space-y-2">
                  {(byDate.get(d) ?? []).map((item) => (
                    <DutyItem
                      key={`${item.role}-${item.coverageId ?? item.occurrenceId}`}
                      item={item}
                    />
                  ))}
                </ul>
              </section>
            ))}
        </div>
      )}
    </div>
  );
}
