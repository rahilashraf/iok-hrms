'use client';

import type { ShiftOccurrence } from '@iok/contracts';
import { LifeBuoy } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { queryString } from '@/lib/workforce';
import {
  type CoverageAction,
  CoverageActionDialog,
  RequirementCard,
  useCoverageBoard,
} from './coverage-board';
import { RequestCoverageDialog } from './coverage-dialogs';

/**
 * Batch 3.7 (brief §11): the cover requests of one duty in the duty drawer. Read from the
 * Coverage Board for the duty's program and date (G9: there is no read by id), then narrowed to
 * this duty. The API decides what each caller sees.
 */
export function DutyCoverage({
  duty,
  canManage,
  onChanged,
}: {
  duty: ShiftOccurrence;
  canManage: boolean;
  onChanged: (message: string) => void;
}) {
  const query = useMemo(
    () => ({ programId: duty.programId, from: duty.localDate, to: duty.localDate, state: '' }),
    [duty.programId, duty.localDate],
  );
  const board = useCoverageBoard(query);
  const [action, setAction] = useState<CoverageAction | null>(null);
  const [requesting, setRequesting] = useState(false);
  const mine = (board.items ?? []).filter((q) => q.occurrenceId === duty.id);
  const active = mine.filter(
    (q) => q.releaseState === 'EXPLORING' || q.releaseState === 'RELEASED',
  );
  const done = (message: string) => {
    setAction(null);
    setRequesting(false);
    board.reload();
    onChanged(message);
  };

  return (
    <section aria-labelledby="duty-coverage" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="duty-coverage" className="text-sm font-semibold text-ink">
          Cover
        </h3>
        <Link
          className="inline-flex min-h-6 items-center gap-1 text-sm text-brand-700 underline-offset-2 hover:underline"
          href={`/scheduling/coverage${queryString({ program: duty.programId, from: duty.localDate, to: duty.localDate })}`}
        >
          <LifeBuoy aria-hidden className="size-4" /> Open in the Coverage Board
        </Link>
      </div>
      {board.error ? (
        <ErrorWithReload error={board.error} onReload={board.reload} />
      ) : !board.items ? (
        <Spinner label="Loading cover" />
      ) : mine.length === 0 ? (
        <p className="text-sm text-ink-muted">No cover requests for this duty.</p>
      ) : (
        <ul className="space-y-3">
          {mine.map((q) => (
            <RequirementCard
              key={q.id}
              q={q}
              programName={null}
              canManage={canManage}
              act={setAction}
            />
          ))}
        </ul>
      )}
      {canManage && duty.status !== 'CANCELLED' && active.length === 0 ? (
        <Button variant="secondary" onClick={() => setRequesting(true)}>
          Request cover
        </Button>
      ) : null}
      {requesting ? (
        <RequestCoverageDialog
          occurrenceId={duty.id}
          dutyStart={duty.localStartTime}
          dutyEnd={duty.localEndTime}
          localDate={duty.localDate}
          onClose={() => setRequesting(false)}
          onDone={(_q, message) => done(message)}
        />
      ) : null}
      <CoverageActionDialog
        action={action}
        onClose={() => setAction(null)}
        onDone={done}
        onReload={() => {
          setAction(null);
          board.reload();
        }}
      />
    </section>
  );
}
