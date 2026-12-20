'use client';

import { ATTENDANCE_TIMESHEET_DAYS_MAX } from '@iok/contracts';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { isCalendarDateParam } from '@/lib/attendance';
import {
  mondayOf,
  type Period,
  periodBounds,
  periodLabel,
  shiftPeriod,
} from '@/lib/attendance-lists';
import { rangeProblem } from '@/lib/attendance-review';

interface Draft {
  readonly kind: Period['kind'];
  readonly week: string;
  readonly from: string;
  readonly to: string;
}

function draftOf(p: Period): Draft {
  const { from, to } = periodBounds(p);
  return { kind: p.kind, week: p.kind === 'WEEK' ? p.week : mondayOf(from), from, to };
}

/**
 * The timesheet period: a Monday–Sunday week, or a custom range of at most 31 days (P4-D23).
 * Previous and Next move by a week (or by the custom range's length). The API validates again.
 */
export function PeriodPicker({
  period,
  today,
  onPeriod,
  onRefresh,
  refreshing,
  problem,
  children,
}: {
  period: Period;
  today: string;
  onPeriod: (p: Period) => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** A problem with the period the URL asked for (the default week is shown instead). */
  problem?: string | null;
  /** Extra filters (for example, the program), placed before the Show button. */
  children?: ReactNode;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(period));
  const [error, setError] = useState<string | null>(null);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    if (draft.kind === 'WEEK') {
      if (!isCalendarDateParam(draft.week)) {
        setError('Enter a date in the week.');
        return;
      }
      setError(null);
      onPeriod({ kind: 'WEEK', week: mondayOf(draft.week) });
      return;
    }
    const p = rangeProblem(draft.from, draft.to, ATTENDANCE_TIMESHEET_DAYS_MAX);
    setError(p);
    if (!p) onPeriod({ kind: 'CUSTOM', from: draft.from, to: draft.to });
  };
  const move = (direction: -1 | 1) => {
    const next = shiftPeriod(period, direction);
    setDraft(draftOf(next));
    setError(null);
    onPeriod(next);
  };

  return (
    <Card>
      <CardBody className="space-y-4">
        <form onSubmit={apply} noValidate className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            label="Period"
            value={draft.kind}
            onChange={(e) => setDraft({ ...draft, kind: e.target.value as Period['kind'] })}
            options={[
              { value: 'WEEK', label: 'Week (Monday to Sunday)' },
              {
                value: 'CUSTOM',
                label: `Custom range (up to ${ATTENDANCE_TIMESHEET_DAYS_MAX} days)`,
              },
            ]}
          />
          {draft.kind === 'WEEK' ? (
            <Field
              label="A date in the week"
              type="date"
              value={draft.week}
              onChange={(e) => setDraft({ ...draft, week: e.target.value })}
              error={error ?? undefined}
            />
          ) : (
            <>
              <Field
                label="From"
                type="date"
                value={draft.from}
                onChange={(e) => setDraft({ ...draft, from: e.target.value })}
              />
              <Field
                label="To"
                type="date"
                value={draft.to}
                onChange={(e) => setDraft({ ...draft, to: e.target.value })}
                error={error ?? undefined}
              />
            </>
          )}
          {children}
          <div className="flex flex-wrap items-end gap-2 sm:col-span-2 lg:col-span-4">
            <Button type="submit">Show timesheet</Button>
          </div>
        </form>
        {problem ? (
          <p className="text-sm text-warning-700" role="status">
            {problem} Showing the current week instead.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              aria-label={period.kind === 'WEEK' ? 'Previous week' : 'Previous period'}
              icon={<ChevronLeft aria-hidden className="size-4" />}
              onClick={() => move(-1)}
            />
            <Button
              variant="secondary"
              onClick={() => {
                const p: Period = { kind: 'WEEK', week: mondayOf(today) };
                setDraft(draftOf(p));
                setError(null);
                onPeriod(p);
              }}
            >
              This week
            </Button>
            <Button
              variant="secondary"
              aria-label={period.kind === 'WEEK' ? 'Next week' : 'Next period'}
              icon={<ChevronRight aria-hidden className="size-4" />}
              onClick={() => move(1)}
            />
          </div>
          <p className="text-sm font-medium text-ink" aria-live="polite">
            {periodLabel(period)}
          </p>
          <Button
            variant="secondary"
            loading={refreshing}
            icon={<RefreshCw aria-hidden className="size-4" />}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}
