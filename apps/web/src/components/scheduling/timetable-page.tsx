'use client';

import {
  assignmentListResponseSchema,
  SCHEDULE_MAX_RANGE_DAYS,
  SLOT_HOLDER_LIMIT,
  TIMETABLE_CELL_LIMIT,
  timetableResponseSchema,
  type TimetableSaveResponse,
  timetableSaveResponseSchema,
  type TimetableSlot,
} from '@iok/contracts';
import { ClipboardPaste, Copy, Clock, MoveVertical, Table2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { useOrganizationReference } from '@/components/workforce/reference';
import { ErrorWithReload, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { cx } from '@/lib/cx';
import { todayInToronto } from '@/lib/format';
import {
  addDays,
  CELL_CHANGE_LABEL,
  type CellEdit,
  cellChange,
  cellKey,
  cellLocation,
  columnKey,
  datesFrom,
  daysBetween,
  formatDayHeading,
  formatLongDate,
  isDate,
  isWallTime,
  liveHolders,
  minutesBetween,
  parseColumns,
  parsePastedTimetable,
  seriesLabel,
  shiftWallTime,
  type TimetableColumn,
  weekStart,
} from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { ScheduleError, useProgramOptions } from './schedule-ui';
import { type NameLookup, useAssignmentNames } from './use-assignment-names';

const DEFAULT_SERIES = 'salah:fajr, salah:dhuhr, salah:asr, salah:maghrib, salah:isha';
const COMMON_SERIES = [
  'salah:fajr',
  'salah:dhuhr',
  'salah:asr',
  'salah:maghrib',
  'salah:isha',
  'salah:jumuah',
] as const;
type Edits = ReadonlyMap<string, CellEdit>;

/** The current value of a cell: the edit if any, else the loaded slot. */
function valueOf(
  date: string,
  column: TimetableColumn,
  slots: ReadonlyMap<string, TimetableSlot>,
  edits: Edits,
): CellEdit | null {
  const key = cellKey(date, column);
  const edit = edits.get(key);
  if (edit) return edit;
  const slot = slots.get(key);
  if (!slot || slot.status === 'CANCELLED') return null;
  return {
    localDate: date,
    column,
    localStartTime: slot.localStartTime,
    localEndTime: slot.localEndTime,
    holderMode: slot.holderMode,
    holders: liveHolders(slot),
    cancelled: false,
  };
}

/**
 * The Salah timetable (R7.2, R13.5; P36-8/P36-9). Rows are dates, columns are series. Every
 * fill tool, paste and edit changes cells in this browser only; "Review and save" shows the
 * difference against the loaded server state and sends explicit cells in one `PUT`. The server
 * upserts slots by key, writes only differences as drafts, and returns its own diff.
 */
export function TimetablePage() {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasUnit('schedules.manage');
  const { programs } = useProgramOptions();
  const today = todayInToronto();
  const [programId, setProgramId] = useState('');
  const [from, setFrom] = useState(weekStart(today));
  const [to, setTo] = useState(addDays(weekStart(today), 27));
  const [seriesText, setSeriesText] = useState(DEFAULT_SERIES);
  const [formError, setFormError] = useState<string | null>(null);
  const [query, setQuery] = useState<{
    programId: string;
    from: string;
    to: string;
    columns: TimetableColumn[];
  } | null>(null);
  const timetable = useApiQuery(
    query
      ? `/schedules/series/timetable${queryString({
          programId: query.programId,
          from: query.from,
          to: query.to,
          seriesKeys: [...new Set(query.columns.map((c) => c.seriesKey))].join(','),
        })}`
      : null,
    timetableResponseSchema,
  );
  const [edits, setEdits] = useState<Edits>(new Map());
  const [editing, setEditing] = useState<{ date: string; column: TimetableColumn } | null>(null);
  const [tool, setTool] = useState<'time' | 'shift' | 'paste' | 'copy' | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [saved, setSaved] = useState<TimetableSaveResponse | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const slots = useMemo(() => {
    const map = new Map<string, TimetableSlot>();
    for (const s of timetable.data?.slots ?? []) {
      map.set(
        cellKey(s.localDate, { seriesKey: s.seriesKey, congregationKey: s.congregationKey }),
        s,
      );
    }
    return map;
  }, [timetable.data]);
  const columns = useMemo(() => {
    if (!query) return [];
    const extra = (timetable.data?.slots ?? [])
      .map((s) => ({ seriesKey: s.seriesKey, congregationKey: s.congregationKey }))
      .filter((c) => !query.columns.some((q) => columnKey(q) === columnKey(c)));
    const unique = new Map([...query.columns, ...extra].map((c) => [columnKey(c), c]));
    return [...unique.values()];
  }, [query, timetable.data]);
  const dates = query ? datesFrom(query.from, daysBetween(query.from, query.to) + 1) : [];
  const holderIds = useMemo(
    () => (timetable.data?.slots ?? []).flatMap((s) => s.holders.map((h) => h.assignmentId)),
    [timetable.data],
  );
  const names = useAssignmentNames(holderIds, query?.programId ?? null);
  const changed = [...edits.values()].filter((e) => {
    const c = cellChange(e, slots.get(cellKey(e.localDate, e.column)));
    return c !== 'unchanged';
  });

  useEffect(() => {
    if (changed.length === 0) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed.length]);

  const load = () => {
    setSaved(null);
    const parsed = parseColumns(seriesText);
    if (!programId) return setFormError('Choose a program.');
    if (!isDate(from) || !isDate(to) || to < from) return setFormError('Enter a valid date range.');
    if (daysBetween(from, to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      return setFormError(`The range is at most ${SCHEDULE_MAX_RANGE_DAYS} days.`);
    }
    if (parsed.error) return setFormError(parsed.error);
    if (edits.size > 0 && !window.confirm('Discard your unsaved timetable changes?')) return;
    setFormError(null);
    setEdits(new Map());
    setQuery({ programId, from, to, columns: parsed.columns });
  };

  const applyEdits = (next: readonly CellEdit[], message: string) => {
    setEdits((previous) => {
      const map = new Map(previous);
      for (const e of next) map.set(cellKey(e.localDate, e.column), e);
      return map;
    });
    setAnnouncement(message);
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Timetables"
        description="Salah and other series duties by date. Changes are drafts until published in the Publication Centre."
      />
      <Card>
        <CardBody className="space-y-3">
          <form
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              load();
            }}
          >
            <Select
              label="Program"
              required
              value={programId}
              onChange={(e) => setProgramId(e.target.value)}
              options={[
                { value: '', label: 'Choose a program' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <Field
              label="From"
              type="date"
              required
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <Field
              label="To"
              type="date"
              required
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <Button type="submit" loading={timetable.loading}>
              Load timetable
            </Button>
            <fieldset className="sm:col-span-2 lg:col-span-4">
              <legend className="text-sm font-medium text-ink">Columns</legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {COMMON_SERIES.map((key) => {
                  const keys = seriesText
                    .split(',')
                    .map((k) => k.trim())
                    .filter(Boolean);
                  const on = keys.includes(key);
                  return (
                    <label
                      key={key}
                      className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-line-strong px-3 text-sm has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50"
                    >
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={on}
                        onChange={(e) =>
                          setSeriesText(
                            (e.target.checked
                              ? [...keys, key]
                              : keys.filter((k) => k !== key)
                            ).join(', '),
                          )
                        }
                      />
                      {seriesLabel(key)}
                    </label>
                  );
                })}
              </div>
              <details className="mt-2">
                <summary className="min-h-8 cursor-pointer text-sm font-medium text-brand-700">
                  Other series or a second congregation
                </summary>
                <Field
                  className="mt-2"
                  label="Series keys"
                  hint="Comma-separated, for example salah:taraweeh or salah:jumuah/2 for a second Jumuah congregation."
                  value={seriesText}
                  onChange={(e) => setSeriesText(e.target.value)}
                />
              </details>
            </fieldset>
          </form>
          {formError ? <Alert tone="danger">{formError}</Alert> : null}
        </CardBody>
      </Card>

      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {saved ? <SaveSummary result={saved} /> : null}

      {timetable.error ? (
        <ErrorWithReload error={timetable.error} onReload={timetable.reload} />
      ) : query && !timetable.data ? (
        <Spinner label="Loading the timetable" />
      ) : query && timetable.data ? (
        <Card>
          <CardHeader
            title={`${formatLongDate(query.from)} to ${formatLongDate(query.to)}`}
            description={
              canManage
                ? 'Select a cell to change its time or who is responsible. Changing the person is a reassignment; if someone is only unavailable, request cover instead.'
                : 'Read only: you can view this timetable but not change it.'
            }
            action={
              canManage ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    icon={<Clock aria-hidden className="size-4" />}
                    onClick={() => setTool('time')}
                  >
                    Same time
                  </Button>
                  <Button
                    variant="secondary"
                    icon={<MoveVertical aria-hidden className="size-4" />}
                    onClick={() => setTool('shift')}
                  >
                    Shift times
                  </Button>
                  <Button
                    variant="secondary"
                    icon={<Copy aria-hidden className="size-4" />}
                    onClick={() => setTool('copy')}
                  >
                    Copy previous period
                  </Button>
                  <Button
                    variant="secondary"
                    icon={<ClipboardPaste aria-hidden className="size-4" />}
                    onClick={() => setTool('paste')}
                  >
                    Paste
                  </Button>
                </div>
              ) : null
            }
          />
          <CardBody className="space-y-4">
            {columns.length === 0 ? (
              <EmptyState icon={<Table2 aria-hidden className="size-8" />} title="No columns">
                Enter at least one series key.
              </EmptyState>
            ) : (
              <TimetableGrid
                dates={dates}
                columns={columns}
                slots={slots}
                edits={edits}
                names={names}
                editable={canManage}
                onEdit={(date, column) => setEditing({ date, column })}
              />
            )}
            {canManage ? (
              <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-ink-muted" aria-live="polite">
                  {changed.length === 0
                    ? 'No unsaved changes.'
                    : `${changed.length} unsaved cell${changed.length === 1 ? '' : 's'}.`}
                  {changed.length > TIMETABLE_CELL_LIMIT
                    ? ` At most ${TIMETABLE_CELL_LIMIT} cells can be saved at once.`
                    : ''}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={edits.size === 0}
                    onClick={() => {
                      if (window.confirm('Discard every unsaved timetable change?')) {
                        setEdits(new Map());
                        setAnnouncement('Unsaved changes discarded.');
                      }
                    }}
                  >
                    Discard unsaved changes
                  </Button>
                  <Button
                    disabled={changed.length === 0 || changed.length > TIMETABLE_CELL_LIMIT}
                    onClick={() => setReviewing(true)}
                  >
                    Review and save
                  </Button>
                </div>
              </div>
            ) : null}
          </CardBody>
        </Card>
      ) : null}

      {editing && query ? (
        <CellEditor
          programId={query.programId}
          date={editing.date}
          column={editing.column}
          slot={slots.get(cellKey(editing.date, editing.column))}
          value={valueOf(editing.date, editing.column, slots, edits)}
          names={names}
          onClose={() => setEditing(null)}
          onApply={(edit) => {
            applyEdits(
              [edit],
              `${seriesLabel(edit.column.seriesKey, edit.column.congregationKey)} on ${formatLongDate(edit.localDate)} changed (not saved yet).`,
            );
            setEditing(null);
          }}
        />
      ) : null}
      {tool && query ? (
        <FillTool
          kind={tool}
          range={{ from: query.from, to: query.to }}
          programId={query.programId}
          columns={columns}
          slots={slots}
          edits={edits}
          onClose={() => setTool(null)}
          onApply={(next, message) => {
            applyEdits(next, message);
            setTool(null);
          }}
        />
      ) : null}
      {reviewing && query ? (
        <ReviewDialog
          query={query}
          changed={changed}
          slots={slots}
          names={names}
          csrfToken={csrfToken}
          onClose={() => setReviewing(false)}
          onSaved={(result) => {
            setReviewing(false);
            setSaved(result);
            setEdits(new Map());
            setAnnouncement('Timetable saved as draft changes.');
            timetable.reload();
          }}
          onReload={() => {
            setReviewing(false);
            timetable.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function slotStateBadge(slot: TimetableSlot | undefined) {
  if (!slot) return null;
  if (slot.status === 'CANCELLED') return <StatusBadge tone="info">Cancelled</StatusBadge>;
  if (slot.publishedRevision === null) return <StatusBadge tone="neutral">Draft</StatusBadge>;
  if (slot.pending || slot.holders.some((h) => h.pending))
    return <StatusBadge tone="warning">Pending change</StatusBadge>;
  return <StatusBadge tone="success">Published</StatusBadge>;
}

function holderText(ids: readonly string[], names: NameLookup, withheld = false): string {
  // F3 (2): the API withholds the staffing state of an organization-managed slot from program
  // readers (`unstaffed: null`); never claim "Unassigned" then (security review 3.8 L1).
  if (ids.length === 0) return withheld ? 'Managed by the organization' : 'Unassigned';
  return ids
    .map((id) => {
      const n = names(id);
      return n === undefined ? '…' : (n?.personName ?? 'Name not available');
    })
    .join(', ');
}

/** The grid: a real table (row and column headers) with one button per cell. */
function TimetableGrid({
  dates,
  columns,
  slots,
  edits,
  names,
  editable,
  onEdit,
}: {
  dates: readonly string[];
  columns: readonly TimetableColumn[];
  slots: ReadonlyMap<string, TimetableSlot>;
  edits: Edits;
  names: NameLookup;
  editable: boolean;
  onEdit: (date: string, column: TimetableColumn) => void;
}) {
  return (
    <div
      className="max-h-[70vh] overflow-auto rounded-control border border-line"
      tabIndex={0}
      role="region"
      aria-label="Timetable (scrolls)"
    >
      <table className="w-full min-w-max border-collapse text-left text-sm">
        <caption className="sr-only">Timetable: dates in rows, series in columns</caption>
        <thead className="sticky top-0 z-10 bg-surface-muted">
          <tr>
            <th
              scope="col"
              className="sticky left-0 z-20 bg-surface-muted px-3 py-2 text-xs font-medium text-ink-muted"
            >
              Date
            </th>
            {columns.map((c) => (
              <th
                key={columnKey(c)}
                scope="col"
                className="px-3 py-2 text-xs font-medium text-ink-muted"
              >
                {seriesLabel(c.seriesKey, c.congregationKey)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dates.map((date) => (
            <tr key={date} className="border-t border-line">
              <th
                scope="row"
                className="sticky left-0 bg-surface px-3 py-2 text-xs font-medium whitespace-nowrap text-ink"
              >
                {formatDayHeading(date)}
              </th>
              {columns.map((c) => {
                const key = cellKey(date, c);
                const slot = slots.get(key);
                const edit = edits.get(key);
                const value = valueOf(date, c, slots, edits);
                const change = edit ? cellChange(edit, slot) : 'unchanged';
                const label = `${seriesLabel(c.seriesKey, c.congregationKey)}, ${formatDayHeading(date)}`;
                const content = (
                  <>
                    {value ? (
                      <>
                        <span
                          className={cx(
                            'block font-medium text-ink',
                            edit?.cancelled && 'line-through',
                          )}
                        >
                          {value.localStartTime}–{value.localEndTime}
                        </span>
                        <span className="block max-w-48 text-xs text-ink-muted [overflow-wrap:anywhere]">
                          {holderText(value.holders, names, !edit && slot?.unstaffed === null)}
                          {slot?.hiddenHolders ? ` (+${slot.hiddenHolders} not shown)` : ''}
                        </span>
                      </>
                    ) : edit?.cancelled ? (
                      <span className="block text-xs text-ink-muted line-through">Cancelled</span>
                    ) : (
                      <span className="block text-xs text-ink-subtle">Empty</span>
                    )}
                    <span className="mt-1 flex flex-wrap gap-1">
                      {change !== 'unchanged' ? (
                        <StatusBadge tone="warning">Unsaved</StatusBadge>
                      ) : (
                        slotStateBadge(slot)
                      )}
                      {value?.holderMode === 'JOINT' ? (
                        <StatusBadge tone="neutral">Joint</StatusBadge>
                      ) : null}
                    </span>
                  </>
                );
                return (
                  <td
                    key={key}
                    className={cx(
                      'min-w-36 px-2 py-1 align-top',
                      change !== 'unchanged' && 'bg-warning-50',
                    )}
                  >
                    {editable ? (
                      <button
                        type="button"
                        onClick={() => onEdit(date, c)}
                        className="w-full rounded-control px-1 py-1 text-left hover:bg-surface-muted"
                      >
                        <span className="sr-only">{label}: </span>
                        {content}
                        <span className="sr-only">. Edit</span>
                      </button>
                    ) : (
                      <div className="px-1 py-1">{content}</div>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Edit one cell: times, mode, the responsible people, or cancel the slot. */
function CellEditor({
  programId,
  date,
  column,
  slot,
  value,
  names,
  onClose,
  onApply,
}: {
  programId: string;
  date: string;
  column: TimetableColumn;
  slot: TimetableSlot | undefined;
  value: CellEdit | null;
  names: NameLookup;
  onClose: () => void;
  onApply: (edit: CellEdit) => void;
}) {
  const current = useApiQuery(
    `/assignments${queryString({ programId, phase: 'current', pageSize: 100, sort: 'person' })}`,
    assignmentListResponseSchema,
  );
  const [start, setStart] = useState(value?.localStartTime ?? '');
  const [end, setEnd] = useState(value?.localEndTime ?? '');
  const [mode, setMode] = useState<'SINGLE' | 'JOINT'>(value?.holderMode ?? 'SINGLE');
  const [holders, setHolders] = useState<string[]>([...(value?.holders ?? [])]);
  const [error, setError] = useState<string | null>(null);
  const options = new Map(
    (current.data?.items ?? []).map((a) => [a.id, `${a.person.displayName} — ${a.position.title}`]),
  );
  for (const id of holders) {
    if (!options.has(id)) {
      const n = names(id);
      options.set(
        id,
        n ? `${n.personName} — ${n.positionTitle}` : 'Current holder (name not available)',
      );
    }
  }
  const originalHolders = slot ? liveHolders(slot) : [];
  const reassigning =
    originalHolders.length > 0 &&
    originalHolders.some((h) => !holders.includes(h)) &&
    holders.length > 0;

  const apply = (cancelled: boolean) => {
    if (!cancelled) {
      if (!isWallTime(start) || !isWallTime(end))
        return setError('Enter a start and an end time (HH:MM).');
      if (minutesBetween(start, end) === null)
        return setError('The end must be after the start (Salah duties never cross midnight).');
      if (mode === 'SINGLE' && holders.length > 1)
        return setError('A single-holder slot has at most one responsible person.');
      if (holders.length > SLOT_HOLDER_LIMIT)
        return setError(`At most ${SLOT_HOLDER_LIMIT} people.`);
    }
    onApply({
      localDate: date,
      column,
      localStartTime: cancelled ? (value?.localStartTime ?? start) : start,
      localEndTime: cancelled ? (value?.localEndTime ?? end) : end,
      holderMode: mode,
      holders,
      cancelled,
    });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`${seriesLabel(column.seriesKey, column.congregationKey)} · ${formatLongDate(date)}`}
      description="Changes stay in this browser until you review and save the timetable."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          {slot && slot.status !== 'CANCELLED' ? (
            <Button variant="danger" onClick={() => apply(true)}>
              Mark slot cancelled
            </Button>
          ) : null}
          <Button onClick={() => apply(false)}>Apply</Button>
        </>
      }
    >
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {slot?.management === 'ORGANIZATION' ? (
        <Alert tone="info">
          This slot is managed organization-wide. Only organization-wide schedule managers can save
          changes to it.
        </Alert>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Start time"
          type="time"
          value={start}
          onChange={(e) => setStart(e.target.value)}
        />
        <Field label="End time" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
      </div>
      <Select
        label="Responsibility"
        value={mode}
        onChange={(e) => setMode(e.target.value as 'SINGLE' | 'JOINT')}
        options={[
          { value: 'SINGLE', label: 'One responsible person' },
          { value: 'JOINT', label: 'Shared (jointly responsible)' },
        ]}
      />
      <fieldset>
        <legend className="text-sm font-medium text-ink">
          Responsible {mode === 'SINGLE' ? 'person' : 'people'}
        </legend>
        {current.loading && !current.data ? (
          <Spinner label="Loading people" />
        ) : (
          <div className="mt-2 max-h-56 space-y-1 overflow-y-auto">
            {mode === 'SINGLE' ? (
              <label className="flex items-center gap-2 text-sm text-ink">
                <input
                  type="radio"
                  name="holder"
                  className="size-4"
                  checked={holders.length === 0}
                  onChange={() => setHolders([])}
                />
                Nobody yet (unassigned)
              </label>
            ) : null}
            {[...options].map(([id, label]) => (
              <label key={id} className="flex items-center gap-2 text-sm text-ink">
                <input
                  type={mode === 'SINGLE' ? 'radio' : 'checkbox'}
                  name="holder"
                  className="size-4"
                  checked={holders.includes(id)}
                  onChange={(e) =>
                    setHolders(
                      mode === 'SINGLE'
                        ? [id]
                        : e.target.checked
                          ? [...holders, id]
                          : holders.filter((h) => h !== id),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </div>
        )}
      </fieldset>
      {reassigning ? (
        <Alert tone="info" title="This is a reassignment">
          The previous person&apos;s duty is cancelled and a successor duty is created for the new
          person (both pending until published). If the person is only unavailable on this date,
          keep them and request cover instead.
        </Alert>
      ) : null}
    </Dialog>
  );
}

/** Client-side fill tools producing explicit cells (R7.2). Nothing is sent until saved. */
function FillTool({
  kind,
  range,
  programId,
  columns,
  slots,
  edits,
  onClose,
  onApply,
}: {
  kind: 'time' | 'shift' | 'paste' | 'copy';
  range: { from: string; to: string };
  programId: string;
  columns: readonly TimetableColumn[];
  slots: ReadonlyMap<string, TimetableSlot>;
  edits: Edits;
  onClose: () => void;
  onApply: (next: CellEdit[], message: string) => void;
}) {
  const [column, setColumn] = useState(columns[0] ? columnKey(columns[0]) : '');
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [minutes, setMinutes] = useState('5');
  const [duration, setDuration] = useState('15');
  const [text, setText] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const length = daysBetween(range.from, range.to) + 1;
  const previous = useApiQuery(
    kind === 'copy'
      ? `/schedules/series/timetable${queryString({
          programId,
          from: addDays(range.from, -length),
          to: addDays(range.from, -1),
          seriesKeys: [...new Set(columns.map((c) => c.seriesKey))].join(','),
        })}`
      : null,
    timetableResponseSchema,
  );

  const datesIn = () =>
    isDate(from) && isDate(to) && from <= to && from >= range.from && to <= range.to
      ? datesFrom(from, daysBetween(from, to) + 1)
      : null;
  const selected = columns.filter((c) => column === 'all' || columnKey(c) === column);

  const run = () => {
    const out: CellEdit[] = [];
    const problems: string[] = [];
    if (kind === 'time' || kind === 'shift') {
      const dates = datesIn();
      if (!dates) return setErrors(['Choose dates inside the loaded range.']);
      if (
        kind === 'time' &&
        (!isWallTime(start) || !isWallTime(end) || minutesBetween(start, end) === null)
      ) {
        return setErrors(['Enter a start and a later end time (HH:MM).']);
      }
      const delta = Number(minutes);
      if (kind === 'shift' && (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 180)) {
        return setErrors(['Enter a whole number of minutes between -180 and 180 (not 0).']);
      }
      for (const d of dates) {
        for (const c of selected) {
          const v = valueOf(d, c, slots, edits);
          if (kind === 'time') {
            out.push({
              localDate: d,
              column: c,
              localStartTime: start,
              localEndTime: end,
              holderMode: v?.holderMode ?? 'SINGLE',
              holders: v?.holders ?? [],
              cancelled: false,
            });
          } else if (v) {
            const s = shiftWallTime(v.localStartTime, delta);
            const e = shiftWallTime(v.localEndTime, delta);
            if (!s || !e) {
              problems.push(
                `${formatDayHeading(d)} ${seriesLabel(c.seriesKey, c.congregationKey)} would leave the day.`,
              );
              continue;
            }
            out.push({ ...v, localStartTime: s, localEndTime: e });
          }
        }
      }
    }
    if (kind === 'paste') {
      const parsed = parsePastedTimetable(text, columns, range);
      if (parsed.errors.length > 0) {
        return setErrors(
          parsed.errors.map((e) => `Line ${e.line}, column ${e.column}: ${e.message}`),
        );
      }
      const fallback = Number(duration);
      if (!Number.isInteger(fallback) || fallback < 1 || fallback > 600) {
        return setErrors(['Enter a default length between 1 and 600 minutes.']);
      }
      for (const cell of parsed.cells) {
        const v = valueOf(cell.localDate, cell.column, slots, edits);
        const length = v
          ? (minutesBetween(v.localStartTime, v.localEndTime) ?? fallback)
          : fallback;
        const e = shiftWallTime(cell.localStartTime, length);
        if (!e) {
          problems.push(
            `${cell.localDate} ${seriesLabel(cell.column.seriesKey)}: the duty would end after midnight.`,
          );
          continue;
        }
        out.push({
          localDate: cell.localDate,
          column: cell.column,
          localStartTime: cell.localStartTime,
          localEndTime: e,
          holderMode: v?.holderMode ?? 'SINGLE',
          holders: v?.holders ?? [],
          cancelled: false,
        });
      }
    }
    if (kind === 'copy') {
      if (!previous.data) return setErrors(['The previous period is still loading.']);
      for (const s of previous.data.slots) {
        if (s.status === 'CANCELLED') continue;
        const c = { seriesKey: s.seriesKey, congregationKey: s.congregationKey };
        if (!columns.some((x) => columnKey(x) === columnKey(c))) continue;
        out.push({
          localDate: addDays(s.localDate, length),
          column: c,
          localStartTime: s.localStartTime,
          localEndTime: s.localEndTime,
          holderMode: s.holderMode,
          holders: liveHolders(s),
          cancelled: false,
        });
      }
    }
    if (problems.length > 0) return setErrors(problems);
    onApply(out, `${out.length} cell${out.length === 1 ? '' : 's'} filled (not saved yet).`);
  };

  const titles = {
    time: 'Same time for a date range',
    shift: 'Shift times',
    paste: 'Paste a timetable',
    copy: 'Copy the previous period',
  };
  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title={titles[kind]}
      description="Fills cells in this browser only. Review and save the timetable to keep them."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button loading={kind === 'copy' && previous.loading} onClick={run}>
            Fill cells
          </Button>
        </>
      }
    >
      {errors.length > 0 ? (
        <Alert tone="danger" title="Nothing was filled">
          <ul className="list-disc space-y-1 pl-5">
            {errors.slice(0, 20).map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
          {errors.length > 20 ? <p>and {errors.length - 20} more.</p> : null}
        </Alert>
      ) : null}
      {kind === 'time' || kind === 'shift' ? (
        <>
          <Select
            label="Column"
            value={column}
            onChange={(e) => setColumn(e.target.value)}
            options={[
              ...(kind === 'shift' ? [{ value: 'all', label: 'All columns' }] : []),
              ...columns.map((c) => ({
                value: columnKey(c),
                label: seriesLabel(c.seriesKey, c.congregationKey),
              })),
            ]}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="From"
              type="date"
              value={from}
              min={range.from}
              max={range.to}
              onChange={(e) => setFrom(e.target.value)}
            />
            <Field
              label="To"
              type="date"
              value={to}
              min={range.from}
              max={range.to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
        </>
      ) : null}
      {kind === 'time' ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Start time"
            type="time"
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
          <Field
            label="End time"
            type="time"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
          />
        </div>
      ) : null}
      {kind === 'shift' ? (
        <Field
          label="Minutes (negative for earlier)"
          type="number"
          inputMode="numeric"
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
        />
      ) : null}
      {kind === 'paste' ? (
        <>
          <p className="text-sm text-ink-muted">
            One line per date: the date (YYYY-MM-DD) and then one start time per column, in this
            order: {columns.map((c) => seriesLabel(c.seriesKey, c.congregationKey)).join(', ')}.
            Separate values with tabs (as copied from a spreadsheet), commas or semicolons. Leave a
            value empty to keep that cell.
          </p>
          <TextArea
            label="Timetable text"
            rows={8}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Field
            label="Length for new slots (minutes)"
            hint="Existing slots keep their current length."
            type="number"
            inputMode="numeric"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
          />
        </>
      ) : null}
      {kind === 'copy' ? (
        previous.error ? (
          <ErrorWithReload error={previous.error} onReload={previous.reload} />
        ) : !previous.data ? (
          <Spinner label="Loading the previous period" />
        ) : (
          <p className="text-sm text-ink">
            Copies the times and responsible people of the {length} days before{' '}
            {formatLongDate(range.from)} (
            {previous.data.slots.filter((s) => s.status !== 'CANCELLED').length} slots) onto the
            loaded dates.
          </p>
        )
      ) : null}
    </Dialog>
  );
}

/** The diff preview against the loaded server state, then one `PUT` (R13.5). */
function ReviewDialog({
  query,
  changed,
  slots,
  names,
  csrfToken,
  onClose,
  onSaved,
  onReload,
}: {
  query: { programId: string; from: string; to: string };
  changed: readonly CellEdit[];
  slots: ReadonlyMap<string, TimetableSlot>;
  names: NameLookup;
  csrfToken: string;
  onClose: () => void;
  onSaved: (result: TimetableSaveResponse) => void;
  onReload: () => void;
}) {
  const action = useAction();
  const reference = useOrganizationReference();
  const [reason, setReason] = useState('');
  const [location, setLocation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const locations = reference.data?.workLocations ?? [];
  const locationName = (id: string) => locations.find((l) => l.id === id)?.name ?? 'Work location';
  const sorted = [...changed].sort(
    (a, b) =>
      a.localDate.localeCompare(b.localDate) ||
      columnKey(a.column).localeCompare(columnKey(b.column)),
  );
  // Warning (R7.2): the same person responsible for two overlapping cells on one date.
  const clashes: string[] = [];
  const byDate = new Map<string, CellEdit[]>();
  for (const e of sorted.filter((x) => !x.cancelled))
    byDate.set(e.localDate, [...(byDate.get(e.localDate) ?? []), e]);
  for (const [date, list] of byDate) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        if (!a || !b) continue;
        const overlap = a.localStartTime < b.localEndTime && b.localStartTime < a.localEndTime;
        if (overlap && a.holders.some((h) => b.holders.includes(h))) {
          clashes.push(
            `${formatLongDate(date)}: ${seriesLabel(a.column.seriesKey)} and ${seriesLabel(b.column.seriesKey)} overlap for the same person.`,
          );
        }
      }
    }
  }
  const save = () => {
    if (reason.trim() === '') return setError('Give a reason (it is recorded with each change).');
    setError(null);
    const cells = sorted.map((e) => {
      const slot = slots.get(cellKey(e.localDate, e.column));
      const keep = new Map(
        (slot?.holders ?? [])
          .filter((h) => h.status !== 'CANCELLED')
          .map((h) => [h.assignmentId, h]),
      );
      return {
        localDate: e.localDate,
        seriesKey: e.column.seriesKey,
        congregationKey: e.column.congregationKey,
        localStartTime: e.localStartTime,
        localEndTime: e.localEndTime,
        ...cellLocation(e, slot, location),
        holderMode: e.holderMode,
        holders: e.holders.map((assignmentId) => {
          const h = keep.get(assignmentId);
          // A kept joint holder keeps a declared sub-interval (never silently widened).
          return h &&
            slot &&
            e.holderMode === 'JOINT' &&
            (h.localStartTime !== slot.localStartTime || h.localEndTime !== slot.localEndTime) &&
            e.localStartTime === slot.localStartTime &&
            e.localEndTime === slot.localEndTime
            ? { assignmentId, localStartTime: h.localStartTime, localEndTime: h.localEndTime }
            : { assignmentId };
        }),
        ...(e.cancelled ? { cancelled: true } : {}),
      };
    });
    void action.run(async () => {
      const res = await apiRequest('/schedules/series/timetable', {
        method: 'PUT',
        body: {
          programId: query.programId,
          from: query.from,
          to: query.to,
          cells,
          reason: reason.trim(),
        },
        csrfToken,
        schema: timetableSaveResponseSchema,
      });
      onSaved(res.data);
    });
  };
  return (
    <Dialog
      open
      size="lg"
      onClose={() => {
        if (!action.busy) onClose();
      }}
      title={`Review ${sorted.length} change${sorted.length === 1 ? '' : 's'}`}
      description="Compared with the timetable as loaded. Saved changes are drafts until published."
      footer={
        <>
          <Button variant="secondary" disabled={action.busy} onClick={onClose}>
            Back to the grid
          </Button>
          <Button loading={action.busy} onClick={save}>
            Save {sorted.length} cell{sorted.length === 1 ? '' : 's'}
          </Button>
        </>
      }
    >
      {action.error ? <ScheduleError error={action.error} onReload={onReload} /> : null}
      {clashes.length > 0 ? (
        <Alert tone="warning" title="Check these before saving">
          <ul className="list-disc pl-5">
            {clashes.slice(0, 10).map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      <div
        className="max-h-80 overflow-auto rounded-control border border-line"
        tabIndex={0}
        role="region"
        aria-label="Changes to save (scrolls)"
      >
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Changes to save</caption>
          <thead className="sticky top-0 bg-surface-muted text-xs text-ink-muted">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                Cell
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                Change
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                Now
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                After saving
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((e) => {
              const slot = slots.get(cellKey(e.localDate, e.column));
              const before =
                slot && slot.status !== 'CANCELLED'
                  ? `${slot.localStartTime}–${slot.localEndTime} · ${holderText(liveHolders(slot), names, slot.unstaffed === null)}`
                  : 'Empty';
              const placed = cellLocation(e, slot, location).workLocationId;
              const after = e.cancelled
                ? 'Cancelled'
                : `${e.localStartTime}–${e.localEndTime} · ${holderText(e.holders, names)}${
                    placed ? ` · ${locationName(placed)}` : ''
                  }`;
              return (
                <tr key={cellKey(e.localDate, e.column)} className="border-t border-line align-top">
                  <td className="px-3 py-2 text-ink">
                    {formatDayHeading(e.localDate)} ·{' '}
                    {seriesLabel(e.column.seriesKey, e.column.congregationKey)}
                  </td>
                  <td className="px-3 py-2 text-ink">{CELL_CHANGE_LABEL[cellChange(e, slot)]}</td>
                  <td className="px-3 py-2 text-ink-muted">{before}</td>
                  <td className="px-3 py-2 font-medium text-ink">{after}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {reference.available &&
      sorted.some((e) => cellChange(e, slots.get(cellKey(e.localDate, e.column))) === 'new') ? (
        <Select
          label="Work location for new slots"
          hint="Applies to new slots only; existing slots keep their location. A presence duty (such as a Salah) is covered automatically only by a clock-in at a kiosk of the same location."
          value={location}
          onChange={(e) => setLocation(e.target.value)}
          options={[
            { value: '', label: 'No location' },
            ...locations.map((l) => ({ value: l.id, label: l.name })),
          ]}
        />
      ) : null}
      <TextArea
        label="Reason"
        hint="For example, “Ramadan timetable”. Recorded with each change."
        required
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={error}
      />
    </Dialog>
  );
}

function SaveSummary({ result }: { result: TimetableSaveResponse }) {
  const s = result.summary;
  const parts = [
    s.slotsCreated ? `${s.slotsCreated} slots created` : null,
    s.slotsChanged ? `${s.slotsChanged} slots changed` : null,
    s.slotsCancelled ? `${s.slotsCancelled} slots cancelled` : null,
    s.holdersAdded ? `${s.holdersAdded} people added` : null,
    s.holdersReassigned ? `${s.holdersReassigned} reassigned` : null,
    s.holdersRemoved ? `${s.holdersRemoved} removed` : null,
    s.holdersRetimed ? `${s.holdersRetimed} retimed` : null,
  ].filter(Boolean);
  return (
    <Alert tone="success" title="Timetable saved as drafts">
      {parts.length > 0 ? parts.join(', ') : 'Nothing needed to change'}
      {s.unchanged ? ` (${s.unchanged} unchanged)` : ''}. Publish the changes in the Publication
      Centre.
    </Alert>
  );
}
