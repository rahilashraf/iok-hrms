'use client';

import type { Assignment, Engagement, PersonDetail } from '@iok/contracts';
import { Ban, Briefcase, CalendarX, Layers, Pencil, Plus } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, StatusBadge } from '@/components/ui/feedback';
import {
  ASSIGNMENT_KIND,
  EMPLOYMENT_CATEGORY,
  END_REASON_CATEGORY,
  ENGAGEMENT_KIND,
} from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { formatPeriod } from '@/lib/workforce';
import { PhaseBadge } from './ui';
import { MoveDutiesDialog } from '@/components/scheduling/move-duties-dialog';
import { AssignmentDialog, CancelDialog, EndDialog, EngagementDialog } from './work-dialogs';

type Open =
  | { kind: 'add-engagement' }
  | { kind: 'correct-engagement'; engagement: Engagement }
  | { kind: 'end-engagement'; engagement: Engagement }
  | { kind: 'cancel-engagement'; engagement: Engagement }
  | { kind: 'add-assignment'; engagement: Engagement }
  | { kind: 'correct-assignment'; engagement: Engagement; assignment: Assignment }
  | { kind: 'end-assignment'; assignment: Assignment }
  | { kind: 'cancel-assignment'; assignment: Assignment }
  | { kind: 'move-duties'; assignment: Assignment };

/**
 * Relationships (engagements) and program assignments (ARCHITECTURE §11.2, sections 2 and 3).
 * One Person may hold several engagements at once (paid and volunteer) and assignments in
 * several programs and positions; overlaps are shown side by side, never as errors. Phases come
 * from the API. Engagement changes need organization-wide `workforce.manage`; assignment
 * changes need `assignments.manage`. The API decides every request.
 */
export function EngagementsSection({
  person,
  onChanged,
  onReload,
}: {
  person: PersonDetail;
  onChanged: (text: string) => void;
  onReload: () => void;
}) {
  const { perms } = useSession();
  const [open, setOpen] = useState<Open | null>(null);
  const canEngage = perms.hasOrg('workforce.manage') && person.status === 'ACTIVE';
  const canAssign = perms.hasOrg('assignments.manage');
  // Batch 3.7: moving future duties needs schedule management (the API checks every duty).
  const canMoveDuties = perms.hasUnit('schedules.manage');
  const close = () => setOpen(null);
  const done = (message: string) => {
    setOpen(null);
    onChanged(message);
  };
  const reload = () => {
    setOpen(null);
    onReload();
  };

  const byProgram = new Map<string, { name: string; items: { a: Assignment; e: Engagement }[] }>();
  for (const e of person.engagements) {
    for (const a of e.assignments) {
      if (a.phase === 'ENDED') continue;
      const group = byProgram.get(a.program.id) ?? { name: a.program.name, items: [] };
      group.items.push({ a, e });
      byProgram.set(a.program.id, group);
    }
  }

  return (
    <>
      <Card aria-labelledby="relationships-heading">
        <CardHeader
          title={<span id="relationships-heading">Relationships</span>}
          description="Engagements with IOK and the assignments within each."
          action={
            canEngage ? (
              <Button
                variant="secondary"
                onClick={() => setOpen({ kind: 'add-engagement' })}
                icon={<Plus aria-hidden className="size-4" />}
              >
                Add engagement
              </Button>
            ) : null
          }
        />
        {person.engagements.length === 0 ? (
          <EmptyState icon={<Briefcase aria-hidden className="size-6" />} title="No engagements">
            {canEngage
              ? 'Add an employment, temporary paid or volunteer engagement.'
              : 'This person has no engagements.'}
          </EmptyState>
        ) : (
          <CardBody className="space-y-4">
            {person.engagements.map((e) => (
              <EngagementCard
                key={e.id}
                engagement={e}
                canEngage={canEngage}
                canAssign={canAssign}
                canMoveDuties={canMoveDuties}
                onOpen={setOpen}
              />
            ))}
          </CardBody>
        )}
      </Card>

      <Card aria-labelledby="assignments-heading">
        <CardHeader
          title={<span id="assignments-heading">Program assignments</span>}
          description="Current and upcoming assignments, grouped by program. Overlapping dates are allowed."
        />
        {byProgram.size === 0 ? (
          <EmptyState
            icon={<Layers aria-hidden className="size-6" />}
            title="No current assignments"
          >
            Assignments are added within an engagement above.
          </EmptyState>
        ) : (
          <CardBody className="space-y-4">
            {[...byProgram.entries()].map(([programId, group]) => (
              <section key={programId} aria-label={group.name} className="space-y-2">
                <h3 className="text-sm font-semibold text-ink">{group.name}</h3>
                <ul className="divide-y divide-line rounded-control border border-line">
                  {group.items.map(({ a, e }) => (
                    <li key={a.id} className="flex flex-col gap-1 px-4 py-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">{a.position.title}</span>
                        <StatusBadge tone="neutral">{ASSIGNMENT_KIND[a.kind]?.label}</StatusBadge>
                        <PhaseBadge phase={a.phase} status={a.status} />
                      </div>
                      <p className="text-ink-muted">
                        {formatPeriod(a.startDate, a.endDate)}
                        {a.workLocation ? ` · ${a.workLocation.name}` : ''} ·{' '}
                        {ENGAGEMENT_KIND[e.kind]?.label} engagement
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </CardBody>
        )}
      </Card>

      {open?.kind === 'add-engagement' ? (
        <EngagementDialog personId={person.id} onClose={close} onSaved={done} onReload={reload} />
      ) : null}
      {open?.kind === 'correct-engagement' ? (
        <EngagementDialog
          personId={person.id}
          engagement={open.engagement}
          onClose={close}
          onSaved={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'end-engagement' ? (
        <EndDialog
          record={open.engagement}
          subject="engagement"
          onClose={close}
          onEnded={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'cancel-engagement' ? (
        <CancelDialog
          record={open.engagement}
          subject="engagement"
          onClose={close}
          onCancelled={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'add-assignment' ? (
        <AssignmentDialog
          engagement={open.engagement}
          onClose={close}
          onSaved={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'correct-assignment' ? (
        <AssignmentDialog
          engagement={open.engagement}
          assignment={open.assignment}
          onClose={close}
          onSaved={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'end-assignment' ? (
        <EndDialog
          record={open.assignment}
          subject="assignment"
          onClose={close}
          onEnded={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'move-duties' ? (
        <MoveDutiesDialog
          from={open.assignment}
          targets={person.engagements
            .flatMap((e) => e.assignments)
            .filter(
              (a) => a.id !== open.assignment.id && a.status === 'ACTIVE' && a.phase !== 'ENDED',
            )}
          onClose={close}
          onDone={done}
          onReload={reload}
        />
      ) : null}
      {open?.kind === 'cancel-assignment' ? (
        <CancelDialog
          record={open.assignment}
          subject="assignment"
          onClose={close}
          onCancelled={done}
          onReload={reload}
        />
      ) : null}
    </>
  );
}

function EngagementCard({
  engagement: e,
  canEngage,
  canAssign,
  canMoveDuties,
  onOpen,
}: {
  engagement: Engagement;
  canEngage: boolean;
  canAssign: boolean;
  canMoveDuties: boolean;
  onOpen: (open: Open) => void;
}) {
  const live = e.status === 'ACTIVE' && e.phase !== 'ENDED';
  const label = ENGAGEMENT_KIND[e.kind]?.label ?? e.kind;
  return (
    <section
      aria-label={`${label} engagement`}
      className="space-y-3 rounded-control border border-line p-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-ink">{label}</h3>
            <PhaseBadge phase={e.phase} status={e.status} />
            {e.employmentCategory ? (
              <StatusBadge tone="neutral">{EMPLOYMENT_CATEGORY[e.employmentCategory]}</StatusBadge>
            ) : null}
          </div>
          <p className="text-sm text-ink-muted">
            {formatPeriod(e.startDate, e.endDate)}
            {e.legalEmployer ? ` · ${e.legalEmployer.legalName}` : ''}
            {e.endReasonCategory ? ` · ${END_REASON_CATEGORY[e.endReasonCategory]}` : ''}
          </p>
        </div>
        {canEngage && e.status === 'ACTIVE' ? (
          <div className="flex flex-wrap gap-1">
            <Button
              variant="ghost"
              icon={<Pencil aria-hidden className="size-4" />}
              aria-label={`Correct ${label} engagement`}
              onClick={() => onOpen({ kind: 'correct-engagement', engagement: e })}
            >
              Correct
            </Button>
            {live ? (
              <Button
                variant="ghost"
                icon={<CalendarX aria-hidden className="size-4" />}
                aria-label={`End ${label} engagement`}
                onClick={() => onOpen({ kind: 'end-engagement', engagement: e })}
              >
                End
              </Button>
            ) : null}
            <Button
              variant="ghost"
              icon={<Ban aria-hidden className="size-4" />}
              aria-label={`Cancel ${label} engagement`}
              onClick={() => onOpen({ kind: 'cancel-engagement', engagement: e })}
            >
              Cancel
            </Button>
          </div>
        ) : null}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-medium tracking-wide text-ink-muted uppercase">
            Assignments
          </h4>
          {canAssign && live ? (
            <Button
              variant="ghost"
              icon={<Plus aria-hidden className="size-4" />}
              aria-label={`Add assignment to ${label} engagement`}
              onClick={() => onOpen({ kind: 'add-assignment', engagement: e })}
            >
              Add assignment
            </Button>
          ) : null}
        </div>
        {e.assignments.length === 0 ? (
          <p className="text-sm text-ink-muted">No assignments in this engagement.</p>
        ) : (
          <ul className="divide-y divide-line rounded-control border border-line">
            {e.assignments.map((a) => (
              <li
                key={a.id}
                className="flex flex-col gap-2 px-3 py-3 text-sm sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">
                      {a.program.name} · {a.position.title}
                    </span>
                    <StatusBadge tone="neutral">{ASSIGNMENT_KIND[a.kind]?.label}</StatusBadge>
                    <PhaseBadge phase={a.phase} status={a.status} />
                  </div>
                  <p className="text-ink-muted">
                    {formatPeriod(a.startDate, a.endDate)}
                    {a.workLocation ? ` · ${a.workLocation.name}` : ''}
                    {a.endReasonCategory ? ` · ${END_REASON_CATEGORY[a.endReasonCategory]}` : ''}
                  </p>
                </div>
                {(canAssign || canMoveDuties) && a.status === 'ACTIVE' ? (
                  <div className="flex flex-wrap gap-1">
                    {canMoveDuties && a.phase !== 'ENDED' ? (
                      <Button
                        variant="ghost"
                        aria-label={`Move duties of ${a.program.name} ${a.position.title}`}
                        onClick={() => onOpen({ kind: 'move-duties', assignment: a })}
                      >
                        Move duties
                      </Button>
                    ) : null}
                    {canAssign ? (
                      <>
                        <Button
                          variant="ghost"
                          icon={<Pencil aria-hidden className="size-4" />}
                          aria-label={`Correct or transfer ${a.program.name} ${a.position.title}`}
                          onClick={() =>
                            onOpen({ kind: 'correct-assignment', engagement: e, assignment: a })
                          }
                        >
                          Correct
                        </Button>
                        {a.phase !== 'ENDED' ? (
                          <Button
                            variant="ghost"
                            icon={<CalendarX aria-hidden className="size-4" />}
                            aria-label={`End ${a.program.name} ${a.position.title}`}
                            onClick={() => onOpen({ kind: 'end-assignment', assignment: a })}
                          >
                            End
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          icon={<Ban aria-hidden className="size-4" />}
                          aria-label={`Cancel ${a.program.name} ${a.position.title}`}
                          onClick={() => onOpen({ kind: 'cancel-assignment', assignment: a })}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
