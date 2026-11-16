'use client';

import {
  type ShiftOccurrence,
  occurrenceRevisionsResponseSchema,
  shiftOccurrenceSchema,
} from '@iok/contracts';
import { useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Spinner, StatusBadge } from '@/components/ui/feedback';
import Link from 'next/link';
import { queryString } from '@/lib/workforce';
import { DutyCoverage } from './duty-coverage';
import { useOrganizationReference } from '@/components/workforce/reference';
import { Detail, ErrorWithReload } from '@/components/workforce/ui';
import { formatDateTime } from '@/lib/format';
import {
  CANCELLATION_CATEGORY_LABEL,
  CHANGE_REASON_LABEL,
  DST_FLAG_LABEL,
  DUTY_STATE,
  dutyState,
  dutyStateLabel,
  formatLongDate,
  OCCURRENCE_ORIGIN_LABEL,
  timeRange,
} from '@/lib/scheduling';
import { useApiQuery } from '@/lib/use-api';
import { CancelDutyDialog, DiscardChangeDialog, EditDutyDialog } from './duty-dialogs';
import type { OverlapMark } from './use-calendar-data';
import type { NameLookup } from './use-assignment-names';

type Revision = ReturnType<typeof occurrenceRevisionsResponseSchema.parse>['items'][number];

/** The values employees see versus the values being prepared (P36-5). */
function Comparison({
  working,
  published,
  locationName,
}: {
  working: ShiftOccurrence;
  published: Revision;
  locationName: (id: string | null) => string;
}) {
  const rows: { field: string; before: string; after: string }[] = [
    {
      field: 'Date',
      before: formatLongDate(published.localDate),
      after: formatLongDate(working.localDate),
    },
    {
      field: 'Time',
      before: timeRange(published.localStartTime, published.localEndTime, published.endDayOffset),
      after: timeRange(working.localStartTime, working.localEndTime, working.endDayOffset),
    },
    {
      field: 'Location',
      before: locationName(published.workLocationId),
      after: locationName(working.workLocationId),
    },
    { field: 'Label', before: published.label ?? '—', after: working.label ?? '—' },
    {
      field: 'Status',
      before: published.status === 'CANCELLED' ? 'Cancelled' : 'Scheduled',
      after: working.status === 'CANCELLED' ? 'Cancelled' : 'Scheduled',
    },
  ];
  return (
    <div
      className="overflow-x-auto rounded-control border border-warning-700/30"
      tabIndex={0}
      role="region"
      aria-label="Published and working values"
    >
      <table className="w-full text-left text-sm">
        <caption className="bg-warning-50 px-3 py-2 text-left font-medium text-warning-700">
          Pending change: not published yet
        </caption>
        <thead className="bg-surface-muted text-xs text-ink-muted">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">
              Field
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Published (what employees see)
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Working (being prepared)
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const changed = r.before !== r.after;
            return (
              <tr key={r.field} className="border-t border-line">
                <th scope="row" className="px-3 py-2 font-medium text-ink">
                  {r.field}
                </th>
                <td className="px-3 py-2 text-ink-muted">{r.before}</td>
                <td
                  className={
                    changed ? 'px-3 py-2 font-semibold text-ink' : 'px-3 py-2 text-ink-muted'
                  }
                >
                  {r.after}
                  {changed ? <span className="sr-only"> (changed)</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The duty detail drawer. Shows only what the API returned to this caller: the working copy
 * for managers with working access, the published copy for readers (the `view` field). No
 * coverage reasons, qualification details or pay arrangements are shown here.
 */
export function DutyDrawer({
  id,
  names,
  overlap,
  onClose,
  onChanged,
}: {
  id: string;
  names: NameLookup;
  overlap?: OverlapMark;
  onClose: () => void;
  onChanged: () => void;
}) {
  const duty = useApiQuery(`/schedules/occurrences/${id}`, shiftOccurrenceSchema);
  const revisions = useApiQuery(
    `/schedules/occurrences/${id}/revisions`,
    occurrenceRevisionsResponseSchema,
  );
  const reference = useOrganizationReference();
  const [dialog, setDialog] = useState<'edit' | 'cancel' | 'discard' | null>(null);
  const [announcement, setAnnouncement] = useState('');
  /** Focus lands here after an action whose button may no longer exist (UX review M5). */
  const top = useRef<HTMLDivElement>(null);
  const d = duty.data;
  const name = d ? names(d.assignmentId) : undefined;
  const locationName = (locationId: string | null) => {
    if (locationId === null) return 'No location';
    const fromReference = reference.data?.workLocations?.find((l) => l.id === locationId)?.name;
    if (fromReference) return fromReference;
    return name?.workLocationName ?? 'Location set (name not available)';
  };
  const items = revisions.data?.items ?? [];
  const publishedRevision =
    d && d.publishedRevision !== null
      ? items.find((r) => r.revision === d.publishedRevision)
      : undefined;
  const working = d?.view === 'working';
  const state = d ? dutyState(d) : null;
  const reload = () => {
    duty.reload();
    revisions.reload();
  };
  const changed = (message: string) => {
    setDialog(null);
    setAnnouncement(message);
    reload();
    onChanged();
    requestAnimationFrame(() => top.current?.focus());
  };

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={d ? (d.label ?? name?.positionTitle ?? 'Duty') : 'Duty'}
      description={
        d
          ? `${formatLongDate(d.localDate)} · ${timeRange(d.localStartTime, d.localEndTime, d.endDayOffset)}`
          : undefined
      }
    >
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {duty.error ? (
        duty.error.code === 'NOT_FOUND' ? (
          <Alert tone="danger" title="This duty is not available">
            It may have been removed from your view.
          </Alert>
        ) : (
          <ErrorWithReload error={duty.error} />
        )
      ) : !d ? (
        <Spinner label="Loading duty" />
      ) : (
        <div ref={top} tabIndex={-1} className="space-y-5 focus:outline-none">
          {announcement ? <Alert tone="success">{announcement}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            {state ? (
              <StatusBadge tone={DUTY_STATE[state].tone}>{dutyStateLabel(d)}</StatusBadge>
            ) : null}
            {overlap === 'UNAUTHORIZED' ? (
              <StatusBadge tone="danger">Overlap not authorized</StatusBadge>
            ) : null}
            {overlap === 'AUTHORIZED' ? (
              <StatusBadge tone="neutral">Approved overlap</StatusBadge>
            ) : null}
            {d.started ? <StatusBadge tone="neutral">Started</StatusBadge> : null}
            {d.selfPrepared ? (
              <StatusBadge tone="warning">Prepared by the person it concerns</StatusBadge>
            ) : null}
          </div>
          {state ? <p className="text-sm text-ink-muted">{DUTY_STATE[state].description}</p> : null}
          {overlap === 'UNAUTHORIZED' ? (
            <Alert tone="warning" title="Overlap needs approval">
              This person has another duty at the same time without an approved overlap. It cannot
              be published until the overlap is approved or one duty changes.
            </Alert>
          ) : null}
          {!working && d.publishedRevision !== null ? (
            <Alert tone="info">You are viewing the published version.</Alert>
          ) : null}
          {d.dstFlags.length > 0 ? (
            <Alert tone="info" title="Daylight-saving time">
              <ul className="list-disc pl-5">
                {d.dstFlags.map((f) => (
                  <li key={f}>{DST_FLAG_LABEL[f] ?? f}</li>
                ))}
              </ul>
            </Alert>
          ) : null}

          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <Detail term="Person">
              {name === undefined ? 'Loading…' : (name?.personName ?? 'Name not available')}
            </Detail>
            <Detail term="Program">{name?.programName ?? 'Not available'}</Detail>
            <Detail term="Position">{name?.positionTitle ?? 'Not available'}</Detail>
            <Detail term="Work location">{locationName(d.workLocationId)}</Detail>
            <Detail term="Date">{formatLongDate(d.localDate)}</Detail>
            <Detail term="Time">
              {timeRange(d.localStartTime, d.localEndTime, d.endDayOffset)}
            </Detail>
            <Detail term="Origin">{OCCURRENCE_ORIGIN_LABEL[d.origin] ?? d.origin}</Detail>
            <Detail term="Publication">
              {d.publishedRevision === null
                ? 'Never published'
                : `Published version ${d.publishedRevision}${publishedRevision ? ` (${formatDateTime(publishedRevision.recordedAt)})` : ''}`}
            </Detail>
            {d.slotId ? (
              <Detail term="Responsibility slot" wide>
                Part of a timetable responsibility slot. Change who is responsible in Timetables.
              </Detail>
            ) : null}
            {d.detached ? (
              <Detail term="Template link" wide>
                Changed individually: later template changes do not update this duty.
              </Detail>
            ) : null}
          </dl>

          {working && d.pending && publishedRevision ? (
            <Comparison working={d} published={publishedRevision} locationName={locationName} />
          ) : null}

          {working ? (
            <div className="flex flex-wrap gap-2">
              {d.status !== 'CANCELLED' ? (
                <Button variant="secondary" onClick={() => setDialog('edit')}>
                  Edit
                </Button>
              ) : null}
              {d.status !== 'CANCELLED' ? (
                <Button variant="secondary" onClick={() => setDialog('cancel')}>
                  Cancel duty
                </Button>
              ) : null}
              {d.pending && d.publishedRevision !== null ? (
                <Button variant="secondary" onClick={() => setDialog('discard')}>
                  Discard pending change
                </Button>
              ) : null}
            </div>
          ) : null}

          {d.status !== 'CANCELLED' || d.publishedRevision !== null ? (
            <DutyCoverage duty={d} canManage={working} onChanged={changed} />
          ) : null}

          {overlap && name?.personId ? (
            <p className="text-sm">
              <Link
                className="inline-flex min-h-6 items-center text-brand-700 underline-offset-2 hover:underline"
                href={`/scheduling/overlaps${queryString({ person: name.personId, from: d.localDate, to: d.localDate })}`}
              >
                See this overlap in Overlaps
              </Link>
            </p>
          ) : null}

          <section aria-labelledby="duty-history">
            <h3 id="duty-history" className="mb-2 text-sm font-semibold text-ink">
              Revision history
            </h3>
            {revisions.error ? (
              <ErrorWithReload error={revisions.error} />
            ) : revisions.loading && items.length === 0 ? (
              <Spinner label="Loading history" />
            ) : (
              <ol className="space-y-2">
                {[...items].reverse().map((r) => (
                  <li
                    key={r.revision}
                    className="rounded-control border border-line px-3 py-2 text-sm"
                  >
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink">Version {r.revision}</span>
                      <span className="text-ink-muted">
                        {CHANGE_REASON_LABEL[r.changeReason] ?? r.changeReason}
                      </span>
                      {r.revision === d.publishedRevision ? (
                        <StatusBadge tone="success">Published</StatusBadge>
                      ) : null}
                      {r.status === 'CANCELLED' ? (
                        <StatusBadge tone="info">Cancelled</StatusBadge>
                      ) : null}
                    </p>
                    <p className="text-ink-muted">
                      {formatLongDate(r.localDate)} ·{' '}
                      {timeRange(r.localStartTime, r.localEndTime, r.endDayOffset)}
                    </p>
                    {r.cancellationCategory ? (
                      <p className="text-ink-muted">
                        Category:{' '}
                        {CANCELLATION_CATEGORY_LABEL[r.cancellationCategory] ??
                          r.cancellationCategory}
                      </p>
                    ) : null}
                    {r.reasonNote ? (
                      <p className="text-ink-muted [overflow-wrap:anywhere]">
                        Note: {r.reasonNote}
                      </p>
                    ) : null}
                    <p className="text-xs text-ink-subtle">{formatDateTime(r.recordedAt)}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}
      {d && dialog === 'edit' ? (
        <EditDutyDialog
          duty={d}
          onClose={() => setDialog(null)}
          onSaved={() => changed('Pending change saved. Publish it from the Publication Centre.')}
          onReload={reload}
        />
      ) : null}
      {d && dialog === 'cancel' ? (
        <CancelDutyDialog
          duty={d}
          onClose={() => setDialog(null)}
          onSaved={() => changed('Cancellation saved.')}
          onReload={reload}
        />
      ) : null}
      {d && dialog === 'discard' ? (
        <DiscardChangeDialog
          duty={d}
          onClose={() => setDialog(null)}
          onSaved={() => changed('Pending change discarded. The published version is restored.')}
          onReload={reload}
        />
      ) : null}
    </Dialog>
  );
}
