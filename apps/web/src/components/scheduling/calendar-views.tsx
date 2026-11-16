'use client';

import type { ShiftOccurrence } from '@iok/contracts';
import { CalendarX2 } from 'lucide-react';
import { EmptyState, StatusBadge } from '@/components/ui/feedback';
import { cx } from '@/lib/cx';
import {
  type CalendarView,
  DUTY_STATE,
  datesFrom,
  dutyState,
  dutyStateLabel,
  formatDayHeading,
  formatLongDate,
  rangeFor,
  timeRange,
} from '@/lib/scheduling';
import { STATE_EDGE } from './schedule-ui';
import type { CoverageMark, OverlapMark } from './use-calendar-data';
import type { NameLookup } from './use-assignment-names';

const COVERAGE_TEXT: Record<CoverageMark, string> = {
  COVERED: 'Covered',
  PARTIALLY_COVERED: 'Partly covered',
  OPEN: 'Cover needed',
};

export interface ViewProps {
  readonly view: CalendarView;
  readonly date: string;
  readonly today: string;
  readonly duties: readonly ShiftOccurrence[];
  readonly names: NameLookup;
  readonly overlaps: ReadonlyMap<string, OverlapMark>;
  readonly coverage: ReadonlyMap<string, CoverageMark>;
  readonly onOpen: (duty: ShiftOccurrence) => void;
  readonly onDay: (date: string) => void;
}

function byStart(a: ShiftOccurrence, b: ShiftOccurrence): number {
  return a.startAt.localeCompare(b.startAt) || a.id.localeCompare(b.id);
}

export function groupByDate(duties: readonly ShiftOccurrence[]): Map<string, ShiftOccurrence[]> {
  const map = new Map<string, ShiftOccurrence[]>();
  for (const d of [...duties].sort(byStart)) {
    const list = map.get(d.localDate) ?? [];
    list.push(d);
    map.set(d.localDate, list);
  }
  return map;
}

/** One duty: a button that opens the detail drawer. Everything shown has a text equivalent. */
export function DutyCard({
  duty,
  names,
  overlap,
  coverage,
  onOpen,
  compact = false,
}: {
  duty: ShiftOccurrence;
  names: NameLookup;
  overlap?: OverlapMark;
  coverage?: CoverageMark;
  onOpen: (duty: ShiftOccurrence) => void;
  compact?: boolean;
}) {
  const state = dutyState(duty);
  const name = names(duty.assignmentId);
  const who = name === undefined ? 'Loading name…' : (name?.personName ?? 'Name not available');
  const title = duty.label ?? name?.positionTitle ?? 'Duty';
  const time = timeRange(duty.localStartTime, duty.localEndTime, duty.endDayOffset);
  return (
    <button
      type="button"
      onClick={() => onOpen(duty)}
      className={cx(
        'group block w-full rounded-control border border-l-4 border-line bg-surface text-left shadow-card transition-colors hover:bg-surface-muted',
        STATE_EDGE[state],
        state === 'cancelled' && 'opacity-80',
        compact ? 'px-2 py-1' : 'px-3 py-2',
      )}
    >
      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span
          className={cx(
            'text-sm font-medium text-ink break-words',
            state === 'cancelled' && 'line-through',
          )}
        >
          {time}
        </span>
        <span className="sr-only">, {dutyStateLabel(duty)}</span>
      </span>
      <span className="block text-sm text-ink break-words">{title}</span>
      {!compact ? (
        <span className="block text-xs text-ink-muted break-words">
          {who}
          {name?.programName ? ` · ${name.programName}` : ''}
        </span>
      ) : (
        <span className="block truncate text-xs text-ink-muted">{who}</span>
      )}
      <span className="mt-1 flex flex-wrap gap-1">
        {state !== 'published' ? (
          <StatusBadge tone={DUTY_STATE[state].tone} wrap>
            {dutyStateLabel(duty)}
          </StatusBadge>
        ) : null}
        {overlap === 'UNAUTHORIZED' ? (
          <StatusBadge tone="danger" wrap>
            Overlap
          </StatusBadge>
        ) : null}
        {overlap === 'AUTHORIZED' ? (
          <StatusBadge tone="neutral" wrap>
            Approved overlap
          </StatusBadge>
        ) : null}
        {coverage ? (
          <StatusBadge tone="info">Coverage: {COVERAGE_TEXT[coverage]}</StatusBadge>
        ) : null}
        {duty.dstFlags.length > 0 ? <StatusBadge tone="neutral">DST</StatusBadge> : null}
      </span>
    </button>
  );
}

function DayList({
  date,
  duties,
  props,
  compact,
}: {
  date: string;
  duties: readonly ShiftOccurrence[];
  props: ViewProps;
  compact?: boolean;
}) {
  if (duties.length === 0) {
    return <p className="px-1 py-2 text-xs text-ink-subtle">No duties</p>;
  }
  return (
    <ul className="space-y-2" aria-label={`Duties on ${formatLongDate(date)}`}>
      {duties.map((d) => (
        <li key={d.id}>
          <DutyCard
            duty={d}
            names={props.names}
            overlap={props.overlaps.get(d.id)}
            coverage={props.coverage.get(d.id)}
            onOpen={props.onOpen}
            compact={compact}
          />
        </li>
      ))}
    </ul>
  );
}

export function CalendarBody(props: ViewProps) {
  const { view, date, duties } = props;
  const byDate = groupByDate(duties);
  const { from, to } = rangeFor(view, date);

  if (view === 'day') {
    const list = byDate.get(date) ?? [];
    return list.length === 0 ? (
      <NoDuties text="No duties on this day for the selected filters." />
    ) : (
      <DayList date={date} duties={list} props={props} />
    );
  }

  if (view === 'agenda') {
    const days = datesFrom(from, 14).filter((d) => (byDate.get(d)?.length ?? 0) > 0);
    if (days.length === 0) {
      return <NoDuties text="No duties in these two weeks for the selected filters." />;
    }
    return (
      <div className="space-y-5">
        {days.map((d) => (
          <section key={d} aria-labelledby={`agenda-${d}`}>
            <h3
              id={`agenda-${d}`}
              className={cx(
                'mb-2 text-sm font-semibold text-ink',
                d === props.today && 'text-brand-700',
              )}
            >
              {formatLongDate(d)}
              {d === props.today ? ' (today)' : ''}
            </h3>
            <DayList date={d} duties={byDate.get(d) ?? []} props={props} />
          </section>
        ))}
      </div>
    );
  }

  if (view === 'week') {
    const days = datesFrom(from, 7);
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 xl:gap-2">
        {days.map((d) => (
          <section
            key={d}
            aria-labelledby={`week-${d}`}
            className={cx(
              'min-w-0 rounded-card border border-line bg-surface-muted p-2',
              d === props.today && 'border-brand-200 bg-brand-50/40',
            )}
          >
            <h3 id={`week-${d}`} className="mb-2 px-1">
              <button
                type="button"
                onClick={() => props.onDay(d)}
                className="min-h-8 rounded-control px-1 text-sm font-semibold text-ink hover:text-brand-700 hover:underline"
              >
                {formatDayHeading(d)}
                <span className="sr-only">{d === props.today ? ', today' : ''}, open day view</span>
              </button>
            </h3>
            <DayList date={d} duties={byDate.get(d) ?? []} props={props} compact />
          </section>
        ))}
      </div>
    );
  }

  // Month: a 6-week grid; small screens show counts, wider screens up to three duties a day.
  const days = datesFrom(from, 42);
  const month = date.slice(0, 7);
  return (
    <div>
      <div
        aria-hidden
        className="mb-1 grid grid-cols-7 gap-1 text-center text-xs font-medium text-ink-muted"
      >
        {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <ul className="grid grid-cols-7 gap-1" aria-label={`Duties from ${from} to ${to}`}>
        {days.map((d) => {
          const list = byDate.get(d) ?? [];
          const inMonth = d.startsWith(month);
          return (
            <li
              key={d}
              className={cx(
                'min-h-16 min-w-0 rounded-control border border-line p-1 sm:min-h-28',
                inMonth ? 'bg-surface' : 'bg-canvas',
                d === props.today && 'border-brand-500',
              )}
            >
              <button
                type="button"
                onClick={() => props.onDay(d)}
                className="min-h-8 w-full rounded-control px-1 text-left text-xs font-semibold text-ink hover:text-brand-700"
              >
                {Number(d.slice(8))}
                <span className="sr-only">
                  {' '}
                  {formatLongDate(d)}: {list.length} {list.length === 1 ? 'duty' : 'duties'}, open
                  day view
                </span>
                {list.length > 0 ? (
                  <span aria-hidden className="ml-1 font-normal text-ink-muted sm:hidden">
                    · {list.length}
                  </span>
                ) : null}
              </button>
              <ul className="mt-1 hidden space-y-1 sm:block">
                {list.slice(0, 3).map((duty) => (
                  <li key={duty.id}>
                    <DutyCard
                      duty={duty}
                      names={props.names}
                      overlap={props.overlaps.get(duty.id)}
                      coverage={props.coverage.get(duty.id)}
                      onOpen={props.onOpen}
                      compact
                    />
                  </li>
                ))}
                {list.length > 3 ? (
                  <li>
                    <button
                      type="button"
                      onClick={() => props.onDay(d)}
                      className="min-h-6 px-1 text-xs font-medium text-brand-700 hover:underline"
                    >
                      +{list.length - 3} more
                      <span className="sr-only"> on {formatLongDate(d)}</span>
                    </button>
                  </li>
                ) : null}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function NoDuties({ text }: { text: string }) {
  return (
    <EmptyState icon={<CalendarX2 aria-hidden className="size-8" />} title="Nothing scheduled">
      {text}
    </EmptyState>
  );
}
