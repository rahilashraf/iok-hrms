'use client';

import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { isCalendarDateParam } from '@/lib/attendance';
import { addDays, formatLongDate } from '@/lib/scheduling';

/** Previous / Today / Next, a date picker and Refresh for one attendance day. */
export function DayNav({
  date,
  today,
  onDate,
  onRefresh,
  refreshing,
}: {
  date: string;
  today: string;
  onDate: (date: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const inputId = useId();
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <Card>
      <CardBody className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button
            variant="secondary"
            aria-label="Previous day"
            icon={<ChevronLeft aria-hidden className="size-4" />}
            onClick={() => onDate(addDays(date, -1))}
          />
          <Button
            variant="secondary"
            onClick={() => onDate(today)}
            aria-current={date === today ? 'date' : undefined}
          >
            Today
          </Button>
          <Button
            variant="secondary"
            aria-label="Next day"
            icon={<ChevronRight aria-hidden className="size-4" />}
            onClick={() => onDate(addDays(date, 1))}
          />
        </div>
        <p className="text-sm font-medium text-ink" aria-live="polite">
          {formatLongDate(date)}
          {date === today ? ' (today)' : ''}
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <label htmlFor={inputId} className="block text-sm font-medium text-ink">
              Go to date
            </label>
            <input
              id={inputId}
              type="date"
              value={typed ?? date}
              onChange={(e) => {
                setTyped(e.target.value);
                if (isCalendarDateParam(e.target.value)) {
                  onDate(e.target.value);
                  setTyped(null);
                }
              }}
              className="block min-h-11 rounded-control border border-line-strong bg-surface px-3 text-base text-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-focus sm:text-sm"
            />
          </div>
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
