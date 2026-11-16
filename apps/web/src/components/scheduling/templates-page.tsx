'use client';

import {
  type ScheduleTemplate,
  scheduleTemplateSchema,
  TEMPLATE_STATUSES,
  templateListResponseSchema,
} from '@iok/contracts';
import { CalendarRange, Plus, Repeat } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { Detail, ErrorWithReload } from '@/components/workforce/ui';
import { formatDateTime, todayInToronto } from '@/lib/format';
import {
  CHANGE_REASON_LABEL,
  formatLongDate,
  recurrenceText,
  TEMPLATE_STATUS_LABEL,
  timeRange,
} from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { useProgramOptions } from './schedule-ui';
import {
  changeMessage,
  CreateTemplateDialog,
  EditTemplateDialog,
  TemplateActionDialog,
} from './template-dialogs';
import { type NameLookup, useAssignmentNames } from './use-assignment-names';

/**
 * Schedule templates (Batch 3.6): the structured weekly rule per assignment (ARCHITECTURE
 * §2.1). Lists are filtered by the API for the caller's scope; actions appear only for
 * templates the caller may change, and the API still decides each one.
 */
export function TemplatesPage() {
  const { perms } = useSession();
  const canManage = perms.hasUnit('schedules.manage');
  const { programs } = useProgramOptions();
  const [programId, setProgramId] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const list = useApiQuery(
    `/schedules/templates${queryString({ programId, status })}`,
    templateListResponseSchema,
  );
  const items = useMemo(
    () =>
      [...(list.data?.items ?? [])].sort(
        (a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id),
      ),
    [list.data],
  );
  const names = useAssignmentNames(
    useMemo(() => items.map((t) => t.assignmentId), [items]),
    programId || null,
  );

  return (
    <div className="space-y-5">
      <PageHeading
        title="Schedule templates"
        description="Recurring weekly schedules. Templates create draft duties; nothing is visible to employees until published."
        actions={
          canManage ? (
            <Button
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => setCreating(true)}
            >
              New template
            </Button>
          ) : null
        }
      />
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {announcement ? <Alert tone="success">{announcement}</Alert> : null}
      <Card>
        <CardBody className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            label="Program"
            value={programId}
            onChange={(e) => setProgramId(e.target.value)}
            options={[
              { value: '', label: 'All programs I can see' },
              ...programs.map((p) => ({ value: p.id, label: p.name })),
            ]}
          />
          <Select
            label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            options={[
              { value: '', label: 'Any status' },
              ...TEMPLATE_STATUSES.map((s) => ({
                value: s,
                label: TEMPLATE_STATUS_LABEL[s]?.label ?? s,
              })),
            ]}
          />
        </CardBody>
      </Card>
      {list.error ? (
        <ErrorWithReload error={list.error} onReload={list.reload} />
      ) : list.loading && !list.data ? (
        <Spinner label="Loading templates" />
      ) : items.length === 0 ? (
        <Card>
          <EmptyState icon={<Repeat aria-hidden className="size-8" />} title="No templates">
            {canManage
              ? 'Create a template to schedule a weekly pattern.'
              : 'No templates match these filters.'}
          </EmptyState>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-line" aria-label="Templates">
            {items.map((t) => (
              <TemplateRow key={t.id} template={t} names={names} onOpen={() => setOpen(t.id)} />
            ))}
          </ul>
        </Card>
      )}
      {creating ? (
        <CreateTemplateDialog
          defaultProgramId={programId || null}
          defaultStartDate={todayInToronto()}
          onClose={() => setCreating(false)}
          onDone={(t, message) => {
            setCreating(false);
            setAnnouncement(message);
            list.reload();
            setOpen(t.id);
          }}
        />
      ) : null}
      {open ? (
        <TemplateDrawer
          key={open}
          id={open}
          names={names}
          onClose={() => setOpen(null)}
          onChanged={(message) => {
            setAnnouncement(message);
            list.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function TemplateRow({
  template: t,
  names,
  onOpen,
}: {
  template: ScheduleTemplate;
  names: NameLookup;
  onOpen: () => void;
}) {
  const name = names(t.assignmentId);
  const status = TEMPLATE_STATUS_LABEL[t.status];
  return (
    <li className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">
          {t.label ?? name?.positionTitle ?? 'Template'}
          <span className="font-normal text-ink-muted">
            {' '}
            · {name === undefined ? 'Loading…' : (name?.personName ?? 'Name not available')}
            {name?.programName ? ` · ${name.programName}` : ''}
          </span>
        </p>
        <p className="text-sm text-ink-muted">
          {recurrenceText(t.weekdays, t.intervalWeeks)},{' '}
          {timeRange(t.localStartTime, t.localEndTime, t.endDayOffset)} ·{' '}
          {formatLongDate(t.startDate)}
          {t.endDate ? ` to ${formatLongDate(t.endDate)}` : ', no end date'}
        </p>
        <div className="flex flex-wrap gap-1">
          <StatusBadge tone={status?.tone}>{status?.label ?? t.status}</StatusBadge>
          {t.horizonWarning ? <StatusBadge tone="warning">Extend soon</StatusBadge> : null}
          {t.selfPrepared ? (
            <StatusBadge tone="warning">Prepared by the person it concerns</StatusBadge>
          ) : null}
        </div>
      </div>
      <Button
        variant="secondary"
        onClick={onOpen}
        aria-label={`Open template ${t.label ?? name?.positionTitle ?? ''}`.trim()}
      >
        Open
      </Button>
    </li>
  );
}

function TemplateDrawer({
  id,
  names,
  onClose,
  onChanged,
}: {
  id: string;
  names: NameLookup;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const { perms } = useSession();
  const template = useApiQuery(`/schedules/templates/${id}`, scheduleTemplateSchema);
  const [dialog, setDialog] = useState<'edit' | 'activate' | 'extend' | 'end' | 'cancel' | null>(
    null,
  );
  const [result, setResult] = useState('');
  const t = template.data;
  const name = t ? names(t.assignmentId) : undefined;
  const canManage = perms.hasUnit('schedules.manage');
  const done = (message: string) => {
    setDialog(null);
    setResult(message);
    template.reload();
    onChanged(message);
  };
  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={t ? (t.label ?? name?.positionTitle ?? 'Template') : 'Template'}
      description={t ? recurrenceText(t.weekdays, t.intervalWeeks) : undefined}
    >
      {template.error ? (
        <ErrorWithReload error={template.error} onReload={template.reload} />
      ) : !t ? (
        <Spinner label="Loading template" />
      ) : (
        <div className="space-y-5">
          {result ? <Alert tone="success">{result}</Alert> : null}
          {t.horizonWarning ? (
            <Alert tone="warning" title="Duties end soon">
              Duties are created only through{' '}
              {t.materializedThrough ? formatLongDate(t.materializedThrough) : 'no date yet'}.
              Extend the schedule to continue it.
            </Alert>
          ) : null}
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <Detail term="Person">{name?.personName ?? 'Name not available'}</Detail>
            <Detail term="Program">{name?.programName ?? 'Not available'}</Detail>
            <Detail term="Position">{name?.positionTitle ?? 'Not available'}</Detail>
            <Detail term="Status">{TEMPLATE_STATUS_LABEL[t.status]?.label ?? t.status}</Detail>
            <Detail term="Pattern">{recurrenceText(t.weekdays, t.intervalWeeks)}</Detail>
            <Detail term="Time">
              {timeRange(t.localStartTime, t.localEndTime, t.endDayOffset)}
            </Detail>
            <Detail term="First date">{formatLongDate(t.startDate)}</Detail>
            <Detail term="Last date">
              {t.endDate ? formatLongDate(t.endDate) : 'No end date'}
            </Detail>
            {t.intervalWeeks > 1 ? (
              <Detail term="Counting from">{formatLongDate(t.anchorDate)}</Detail>
            ) : null}
            <Detail term="Duties created through">
              {t.materializedThrough ? formatLongDate(t.materializedThrough) : 'None yet'}
            </Detail>
          </dl>
          <Link
            href={`/scheduling/calendar?view=agenda&template=${t.id}&date=${t.startDate > todayInToronto() ? t.startDate : todayInToronto()}`}
            className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong px-4 text-sm font-medium text-ink hover:bg-surface-muted"
          >
            <CalendarRange aria-hidden className="size-4" />
            View generated duties in the calendar
          </Link>
          {canManage ? (
            <div className="flex flex-wrap gap-2">
              {t.status === 'DRAFT' || t.status === 'ACTIVE' ? (
                <Button variant="secondary" onClick={() => setDialog('edit')}>
                  Edit
                </Button>
              ) : null}
              {t.status === 'DRAFT' ? (
                <Button onClick={() => setDialog('activate')}>Activate</Button>
              ) : null}
              {t.status === 'ACTIVE' ? (
                <Button variant="secondary" onClick={() => setDialog('extend')}>
                  Extend schedule
                </Button>
              ) : null}
              {t.status === 'ACTIVE' ? (
                <Button variant="secondary" onClick={() => setDialog('end')}>
                  End template
                </Button>
              ) : null}
              {t.status === 'DRAFT' || t.status === 'ACTIVE' ? (
                <Button variant="secondary" onClick={() => setDialog('cancel')}>
                  Cancel template
                </Button>
              ) : null}
            </div>
          ) : null}
          {t.revisions && t.revisions.length > 0 ? (
            <section aria-labelledby="template-history">
              <h3 id="template-history" className="mb-2 text-sm font-semibold text-ink">
                History
              </h3>
              <ol className="space-y-2">
                {[...t.revisions].reverse().map((r) => (
                  <li
                    key={r.revision}
                    className="rounded-control border border-line px-3 py-2 text-sm"
                  >
                    <span className="font-medium text-ink">Version {r.revision}</span>{' '}
                    <span className="text-ink-muted">
                      {CHANGE_REASON_LABEL[r.changeReason] ?? r.changeReason}
                    </span>
                    {r.reasonNote ? (
                      <p className="text-ink-muted [overflow-wrap:anywhere]">
                        Note: {r.reasonNote}
                      </p>
                    ) : null}
                    <p className="text-xs text-ink-subtle">{formatDateTime(r.recordedAt)}</p>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
        </div>
      )}
      {t && dialog === 'edit' ? (
        <EditTemplateDialog
          template={t}
          onClose={() => setDialog(null)}
          onDone={(r) => done(`Template saved. ${changeMessage(r)}`)}
          onReload={template.reload}
        />
      ) : null}
      {t && dialog && dialog !== 'edit' ? (
        <TemplateActionDialog
          template={t}
          kind={dialog}
          onClose={() => setDialog(null)}
          onDone={done}
          onReload={template.reload}
        />
      ) : null}
    </Dialog>
  );
}
