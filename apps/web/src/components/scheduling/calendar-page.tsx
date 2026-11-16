'use client';

import type { ShiftOccurrence } from '@iok/contracts';
import { CalendarPlus, ChevronLeft, ChevronRight, LifeBuoy, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { ErrorWithReload } from '@/components/workforce/ui';
import { PersonPicker } from '@/components/workforce/person-picker';
import { cx } from '@/lib/cx';
import { todayInToronto } from '@/lib/format';
import {
  CALENDAR_MAX_DUTIES,
  CALENDAR_VIEWS,
  type CalendarView,
  isDate,
  periodTitle,
  rangeFor,
  stepDate,
} from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { queryString } from '@/lib/workforce';
import { CalendarBody } from './calendar-views';
import { CreateDutyDialog } from './duty-dialogs';
import { DutyDrawer } from './duty-drawer';
import { CalendarLegend, useProgramOptions } from './schedule-ui';
import { useAssignmentNames } from './use-assignment-names';
import { type CalendarFilters, useCalendarData } from './use-calendar-data';

const VIEW_LABEL: Record<CalendarView, string> = {
  week: 'Week',
  day: 'Day',
  month: 'Month',
  agenda: 'Agenda',
};

const STATUSES = ['', 'DRAFT', 'PUBLISHED', 'CANCELLED'] as const;
const STATUS_LABEL: Record<string, string> = {
  '': 'Any status',
  DRAFT: 'Draft (never published)',
  PUBLISHED: 'Published',
  CANCELLED: 'Cancelled',
};

/** The narrow-screen default (ARCHITECTURE §11.2: agenda below 768 px). */
const NARROW = '(max-width: 767px)';
function subscribeNarrow(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}
function useNarrowScreen(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

/**
 * The scheduling calendar (P36-2/P36-3). View, date and filters live in the URL query (ids
 * only), so reloads, links and back/forward keep them. Data comes from the API, scoped to the
 * caller; managers see working copies and readers published ones.
 */
export function CalendarPage() {
  const { perms } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayInToronto();
  const canManage = perms.hasUnit('schedules.manage');
  const narrow = useNarrowScreen();

  const rawView = params.get('view');
  const view: CalendarView = (CALENDAR_VIEWS as readonly string[]).includes(rawView ?? '')
    ? (rawView as CalendarView)
    : narrow
      ? 'agenda'
      : 'week';
  const rawDate = params.get('date') ?? '';
  const date = isDate(rawDate) ? rawDate : today;
  const filters: CalendarFilters = useMemo(
    () => ({
      programId: params.get('program'),
      personId: params.get('person'),
      assignmentId: params.get('assignment'),
      templateId: params.get('template'),
      status:
        (['DRAFT', 'PUBLISHED', 'CANCELLED'] as const).find((s) => s === params.get('status')) ??
        null,
      pending: params.get('pending') === 'true',
    }),
    [params],
  );
  const range = useMemo(() => rangeFor(view, date), [view, date]);
  const data = useCalendarData(range, filters);
  const assignmentIds = useMemo(() => data.duties.map((d) => d.assignmentId), [data.duties]);
  const names = useAssignmentNames(assignmentIds, filters.programId);
  const { programs } = useProgramOptions();
  const [open, setOpen] = useState<ShiftOccurrence | null>(null);
  const [creating, setCreating] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [pickedName, setPickedName] = useState<string | null>(null);

  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };

  const title = periodTitle(view, date);
  const loaded = data.loading
    ? ''
    : `${title}: ${data.duties.length} ${data.duties.length === 1 ? 'duty' : 'duties'} shown.`;

  const personName = filters.personId
    ? (pickedName ??
      data.duties
        .map((d) => names(d.assignmentId))
        .find((n) => n && n.personId === filters.personId)?.personName ??
      'Selected person')
    : null;
  const assignmentName = filters.assignmentId ? names(filters.assignmentId) : null;

  return (
    <div className="space-y-5">
      <PageHeading
        title="Calendar"
        description="Duties you may see. Drafts and pending changes are visible to schedule managers only."
        actions={
          <div className="flex flex-wrap gap-2">
            {/* Batch 3.7 (brief §11): the same program and period on the Coverage Board. */}
            <Link
              href={`/scheduling/coverage${queryString({
                ...(filters.programId ? { program: filters.programId } : {}),
                from: range.from,
                to: range.to,
              })}`}
              className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong px-4 text-sm font-medium text-ink hover:bg-surface-muted"
            >
              <LifeBuoy aria-hidden className="size-4" />
              Coverage Board
            </Link>
            {canManage ? (
              <Button
                icon={<CalendarPlus aria-hidden className="size-4" />}
                onClick={() => setCreating(true)}
              >
                New duty
              </Button>
            ) : null}
          </div>
        }
      />

      <Card>
        <CardBody className="space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={() => update({ date: today })}>
                Today
              </Button>
              <Button
                variant="ghost"
                aria-label={`Previous ${VIEW_LABEL[view].toLowerCase()}`}
                onClick={() => update({ date: stepDate(view, date, -1) })}
                icon={<ChevronLeft aria-hidden className="size-5" />}
              />
              <Button
                variant="ghost"
                aria-label={`Next ${VIEW_LABEL[view].toLowerCase()}`}
                onClick={() => update({ date: stepDate(view, date, 1) })}
                icon={<ChevronRight aria-hidden className="size-5" />}
              />
              <h2 className="text-lg font-semibold text-ink">{title}</h2>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <Field
                label="Go to date"
                type="date"
                value={date}
                className="w-44"
                onChange={(e) => {
                  if (isDate(e.target.value)) update({ date: e.target.value });
                }}
              />
              <div
                role="group"
                aria-label="Calendar view"
                className="flex rounded-control border border-line-strong p-0.5"
              >
                {CALENDAR_VIEWS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={view === v}
                    onClick={() => update({ view: v })}
                    className={cx(
                      'min-h-10 rounded-[0.375rem] px-3 text-sm font-medium transition-colors',
                      view === v
                        ? 'bg-brand-600 text-white'
                        : 'text-ink-muted hover:bg-canvas hover:text-ink',
                    )}
                  >
                    {VIEW_LABEL[v]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="grid gap-3 border-t border-line pt-4 sm:grid-cols-2 lg:grid-cols-4">
            <Select
              label="Program"
              value={filters.programId ?? ''}
              onChange={(e) => update({ program: e.target.value })}
              options={[
                { value: '', label: 'All programs I can see' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <Select
              label="Status"
              value={filters.status ?? ''}
              onChange={(e) => update({ status: e.target.value })}
              options={STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] ?? s }))}
            />
            {perms.has('workforce.read') && !filters.personId ? (
              <PersonPicker
                label="Person"
                value={null}
                onChange={(p) => {
                  setPickedName(p?.displayName ?? null);
                  update({ person: p?.id ?? null });
                }}
              />
            ) : null}
            {canManage ? (
              <label className="flex min-h-11 items-center gap-2 self-end text-sm text-ink">
                <input
                  type="checkbox"
                  className="size-4"
                  checked={filters.pending}
                  onChange={(e) => update({ pending: e.target.checked ? 'true' : null })}
                />
                Only duties with unpublished changes
              </label>
            ) : null}
          </div>
          {filters.personId || filters.assignmentId || filters.templateId ? (
            <ul className="flex flex-wrap gap-2" aria-label="Active filters">
              {filters.personId ? (
                <FilterChip
                  label={`Person: ${personName}`}
                  onRemove={() => {
                    setPickedName(null);
                    update({ person: null });
                  }}
                />
              ) : null}
              {filters.assignmentId ? (
                <FilterChip
                  label={`Assignment: ${assignmentName ? `${assignmentName.personName} — ${assignmentName.positionTitle}` : 'selected'}`}
                  onRemove={() => update({ assignment: null })}
                />
              ) : null}
              {filters.templateId ? (
                <FilterChip
                  label="Template: selected"
                  onRemove={() => update({ template: null })}
                />
              ) : null}
            </ul>
          ) : null}
          <CalendarLegend />
        </CardBody>
      </Card>

      <p role="status" aria-live="polite" className="sr-only">
        {announcement || loaded}
      </p>
      {data.error ? (
        <ErrorWithReload error={data.error} onReload={data.reload} />
      ) : (
        <Card>
          <CardBody>
            {data.loading && data.duties.length === 0 ? (
              <Spinner label="Loading duties" />
            ) : (
              <div
                className={cx('space-y-4', data.loading && 'opacity-60')}
                aria-busy={data.loading}
              >
                {data.truncated ? (
                  <Alert tone="warning" title="Not every duty is shown">
                    More than {CALENDAR_MAX_DUTIES.toLocaleString('en-CA')} duties match. Choose a
                    program or a shorter view to see them all.
                  </Alert>
                ) : null}
                {data.badgesUnavailable ? (
                  <p className="text-xs text-ink-muted">
                    Overlap and coverage markers could not be loaded for this period.
                  </p>
                ) : null}
                <CalendarBody
                  view={view}
                  date={date}
                  today={today}
                  duties={data.duties}
                  names={names}
                  overlaps={data.overlaps}
                  coverage={data.coverage}
                  onOpen={setOpen}
                  onDay={(d) => update({ view: 'day', date: d })}
                />
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {open ? (
        <DutyDrawer
          key={open.id}
          id={open.id}
          names={names}
          overlap={data.overlaps.get(open.id)}
          onClose={() => setOpen(null)}
          onChanged={data.reload}
        />
      ) : null}
      {creating ? (
        <CreateDutyDialog
          defaultDate={date < today ? today : date}
          defaultProgramId={filters.programId}
          onClose={() => setCreating(false)}
          onCreated={(duty) => {
            setCreating(false);
            setAnnouncement('Draft duty saved. It is not visible to employees until published.');
            update({ date: duty.localDate });
            data.reload();
            setOpen(duty);
          }}
        />
      ) : null}
    </div>
  );
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <li className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas py-1 pr-1 pl-3 text-sm text-ink">
      <span className="[overflow-wrap:anywhere]">{label}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove filter ${label}`}
        className="inline-flex size-8 items-center justify-center rounded-full text-ink-muted hover:bg-surface hover:text-ink"
      >
        <X aria-hidden className="size-4" />
      </button>
    </li>
  );
}
