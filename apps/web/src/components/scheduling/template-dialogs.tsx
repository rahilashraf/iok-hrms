'use client';

import {
  assignmentListResponseSchema,
  SCHEDULE_HORIZON_DAYS,
  materializeResponseSchema,
  type MaterializeResponse,
  type ScheduleTemplate,
  type TemplateChangeResponse,
  templateChangeResponseSchema,
  templateCreatedResponseSchema,
  type TemplateCreatedResponse,
} from '@iok/contracts';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { useOrganizationReference } from '@/components/workforce/reference';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { formatTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import {
  addDays,
  DST_FLAG_LABEL,
  formatLongDate,
  isDate,
  isWallTime,
  WEEKDAY_LABEL,
} from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, queryString } from '@/lib/workforce';
import { ScheduleError, useProgramOptions } from './schedule-ui';

const TEMPLATE_FIELDS = [
  'assignmentId',
  'weekdays',
  'intervalWeeks',
  'anchorDate',
  'startDate',
  'endDate',
  'localStartTime',
  'localEndTime',
  'endDayOffset',
  'workLocationId',
  'label',
  'reason',
  'through',
  'effectiveFrom',
] as const;

interface RuleFields {
  weekdays: number[];
  intervalWeeks: number;
  anchorDate: string;
  startDate: string;
  endDate: string;
  localStartTime: string;
  localEndTime: string;
  overnight: boolean;
  location: string;
  label: string;
}

function validateRule(r: RuleFields): Record<string, string> {
  const e: Record<string, string> = {};
  if (r.weekdays.length === 0) e.weekdays = 'Choose at least one day of the week.';
  if (!isDate(r.startDate)) e.startDate = 'Enter the first date.';
  if (r.endDate && !isDate(r.endDate)) e.endDate = 'Enter a valid date or leave it empty.';
  if (r.endDate && isDate(r.startDate) && r.endDate < r.startDate) {
    e.endDate = 'The last date must not be before the first date.';
  }
  if (r.intervalWeeks > 1 && r.anchorDate && !isDate(r.anchorDate)) {
    e.anchorDate = 'Enter a valid date.';
  }
  if (!isWallTime(r.localStartTime)) e.localStartTime = 'Enter a start time (HH:MM).';
  if (!isWallTime(r.localEndTime)) e.localEndTime = 'Enter an end time (HH:MM).';
  if (!e.localStartTime && !e.localEndTime && !r.overnight && r.localEndTime <= r.localStartTime) {
    e.localEndTime =
      'The end must be after the start. For a duty past midnight, tick "Ends the next day".';
  }
  if (r.label.trim().length > 100) e.label = 'Use at most 100 characters.';
  return e;
}

/** The structured weekly rule (ARCHITECTURE §2.1): days, interval, dates, wall times. */
function RuleInputs({
  value,
  onChange,
  errors,
  locationChoice,
}: {
  value: RuleFields;
  onChange: (next: RuleFields) => void;
  errors: Record<string, string | undefined>;
  locationChoice: 'default' | 'keep';
}) {
  const reference = useOrganizationReference();
  const toggle = (day: number, on: boolean) =>
    onChange({
      ...value,
      weekdays: on
        ? [...value.weekdays, day].sort((a, b) => a - b)
        : value.weekdays.filter((d) => d !== day),
    });
  return (
    <>
      <fieldset aria-describedby={errors.weekdays ? 'weekday-error' : undefined}>
        <legend className="text-sm font-medium text-ink">Days of the week</legend>
        <div className="mt-2 flex flex-wrap gap-2">
          {[1, 2, 3, 4, 5, 6, 7].map((d) => (
            <label
              key={d}
              className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-line-strong px-3 text-sm has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50"
            >
              <input
                type="checkbox"
                className="size-4"
                checked={value.weekdays.includes(d)}
                onChange={(e) => toggle(d, e.target.checked)}
              />
              <span aria-hidden>{WEEKDAY_LABEL[d]?.short}</span>
              <span className="sr-only">{WEEKDAY_LABEL[d]?.long}</span>
            </label>
          ))}
        </div>
        {errors.weekdays ? (
          <p id="weekday-error" className="mt-1 text-sm text-danger-700">
            {errors.weekdays}
          </p>
        ) : null}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          label="Repeats"
          value={String(value.intervalWeeks)}
          onChange={(e) => onChange({ ...value, intervalWeeks: Number(e.target.value) })}
          options={[
            { value: '1', label: 'Every week' },
            { value: '2', label: 'Every 2 weeks' },
            { value: '3', label: 'Every 3 weeks' },
            { value: '4', label: 'Every 4 weeks' },
          ]}
        />
        {value.intervalWeeks > 1 ? (
          <Field
            label="Counting from (optional)"
            hint="The week the interval counts from. Defaults to the first date."
            type="date"
            value={value.anchorDate}
            onChange={(e) => onChange({ ...value, anchorDate: e.target.value })}
            error={errors.anchorDate}
          />
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="First date"
          type="date"
          required
          value={value.startDate}
          onChange={(e) => onChange({ ...value, startDate: e.target.value })}
          error={errors.startDate}
        />
        <Field
          label="Last date (optional)"
          type="date"
          value={value.endDate}
          onChange={(e) => onChange({ ...value, endDate: e.target.value })}
          error={errors.endDate}
        />
        <Field
          label="Start time"
          type="time"
          required
          value={value.localStartTime}
          onChange={(e) => onChange({ ...value, localStartTime: e.target.value })}
          error={errors.localStartTime}
        />
        <Field
          label="End time"
          type="time"
          required
          value={value.localEndTime}
          onChange={(e) => onChange({ ...value, localEndTime: e.target.value })}
          error={errors.localEndTime}
        />
      </div>
      <label className="flex items-start gap-2 text-sm text-ink">
        <input
          type="checkbox"
          className="mt-1 size-4"
          checked={value.overnight}
          onChange={(e) => onChange({ ...value, overnight: e.target.checked })}
        />
        <span>
          Ends the next day (overnight duty)
          <span className="block text-ink-muted">Times are America/Toronto wall times.</span>
        </span>
      </label>
      {reference.available ? (
        <Select
          label="Work location"
          value={value.location}
          onChange={(e) => onChange({ ...value, location: e.target.value })}
          error={errors.workLocationId}
          options={[
            {
              value: '',
              label:
                locationChoice === 'keep'
                  ? 'Keep the current location'
                  : "The assignment's location",
            },
            { value: 'none', label: 'No location' },
            ...(reference.data?.workLocations ?? []).map((l) => ({ value: l.id, label: l.name })),
          ]}
        />
      ) : null}
      <Field
        label="Label (optional)"
        value={value.label}
        maxLength={100}
        onChange={(e) => onChange({ ...value, label: e.target.value })}
        error={errors.label}
      />
    </>
  );
}

function locationBody(location: string): { workLocationId?: string | null } {
  if (location === '') return {};
  return { workLocationId: location === 'none' ? null : location };
}

/** The server's duty-time messages in plain words (the server text is the fallback). */
const PREVIEW_PROBLEM: Record<string, string> = {
  'the end must be after the start':
    'On this date the end is not after the start (for example, because of a daylight-saving change).',
  'a duty lasts at most 24 hours (S4)': 'A duty can last at most 24 hours.',
  'an end at or before the start needs endDayOffset 1 (overnight)':
    'The end is before the start: tick “Ends the next day” for an overnight duty.',
  'invalid date or time': 'The date or time is not valid.',
};

export function problemText(problem: string): string {
  return PREVIEW_PROBLEM[problem] ?? `Cannot be scheduled: ${problem}`;
}

/** The server's preview (no recurrence is computed in the browser; P36 G1). */
export function PreviewTable({ preview }: { preview: TemplateCreatedResponse['preview'] }) {
  const problems = preview.filter((p) => p.problem !== null).length;
  const dst = preview.filter((p) => p.dstFlags.length > 0).length;
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink">
        <span className="font-semibold">{preview.length}</span> date
        {preview.length === 1 ? '' : 's'} in the next 8 weeks.
        {dst > 0 ? ` ${dst} affected by daylight-saving time.` : ''}
        {problems > 0 ? ` ${problems} cannot be scheduled as entered.` : ''}
      </p>
      {preview.length === 0 ? (
        <Alert tone="warning">The rule produces no dates in the next 8 weeks.</Alert>
      ) : (
        <div
          className="max-h-80 overflow-auto rounded-control border border-line"
          tabIndex={0}
          role="region"
          aria-label="Generated dates (scrolls)"
        >
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Dates the template will generate</caption>
            <thead className="sticky top-0 bg-surface-muted text-xs text-ink-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Date
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Time (Toronto)
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Notes
                </th>
              </tr>
            </thead>
            <tbody>
              {preview.map((p) => (
                <tr key={p.localDate} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">{formatLongDate(p.localDate)}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-ink">
                    {p.startAt && p.endAt
                      ? `${formatTime(p.startAt)} – ${formatTime(p.endAt)}`
                      : '—'}
                  </td>
                  <td className="px-3 py-2 text-ink-muted">
                    {p.problem ? (
                      <StatusBadge tone="danger" wrap>
                        {problemText(p.problem)}
                      </StatusBadge>
                    ) : null}
                    {p.dstFlags.map((f) => (
                      <span key={f} className="block">
                        {DST_FLAG_LABEL[f] ?? f}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const EMPTY_RULE: RuleFields = {
  weekdays: [],
  intervalWeeks: 1,
  anchorDate: '',
  startDate: '',
  endDate: '',
  localStartTime: '09:00',
  localEndTime: '12:00',
  overnight: false,
  location: '',
  label: '',
};

/**
 * Create a template (P36 G1): step 1 saves a DRAFT (no duties exist yet) and shows the
 * server's 8-week preview; step 2 activates it (which generates draft duties), keeps it as a
 * draft, or cancels it.
 */
export function CreateTemplateDialog({
  defaultProgramId,
  defaultStartDate,
  onClose,
  onDone,
}: {
  defaultProgramId: string | null;
  defaultStartDate: string;
  onClose: () => void;
  onDone: (template: ScheduleTemplate, message: string) => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const { programs } = useProgramOptions();
  const [programId, setProgramId] = useState(defaultProgramId ?? '');
  const [assignmentId, setAssignmentId] = useState('');
  const [rule, setRule] = useState<RuleFields>({ ...EMPTY_RULE, startDate: defaultStartDate });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<TemplateCreatedResponse | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const current = useApiQuery(
    programId
      ? `/assignments${queryString({ programId, phase: 'current', pageSize: 100, sort: 'person' })}`
      : null,
    assignmentListResponseSchema,
  );
  const upcoming = useApiQuery(
    programId
      ? `/assignments${queryString({ programId, phase: 'upcoming', pageSize: 100, sort: 'person' })}`
      : null,
    assignmentListResponseSchema,
  );
  const assignments = [...(current.data?.items ?? []), ...(upcoming.data?.items ?? [])];
  const apiErrors = fieldErrorsOf(action.error, TEMPLATE_FIELDS);

  const save = () => {
    const next = validateRule(rule);
    if (!programId) next.programId = 'Choose a program.';
    if (!assignmentId) next.assignmentId = 'Choose whose schedule this is.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const body = {
      assignmentId,
      weekdays: rule.weekdays,
      intervalWeeks: rule.intervalWeeks,
      ...(rule.intervalWeeks > 1 && rule.anchorDate ? { anchorDate: rule.anchorDate } : {}),
      startDate: rule.startDate,
      ...(rule.endDate ? { endDate: rule.endDate } : {}),
      localStartTime: rule.localStartTime,
      localEndTime: rule.localEndTime,
      endDayOffset: rule.overnight ? 1 : 0,
      ...locationBody(rule.location),
      ...(rule.label.trim() ? { label: rule.label.trim() } : {}),
    };
    void action.run(async () => {
      const res = await apiRequest('/schedules/templates', {
        method: 'POST',
        body,
        csrfToken,
        schema: templateCreatedResponseSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      setCreated(res.data);
    });
  };

  const activate = (template: ScheduleTemplate) =>
    void action.run(async () => {
      const res = await apiRequest(`/schedules/templates/${template.id}/activate`, {
        method: 'POST',
        body: { version: template.version },
        csrfToken,
        schema: materializeResponseSchema,
      });
      onDone(res.data.template, materializedMessage(res.data));
    });

  const cancelDraft = (template: ScheduleTemplate) => {
    if (cancelReason.trim() === '') {
      setErrors({ cancelReason: 'Give a reason.' });
      return;
    }
    void action.run(async () => {
      const res = await apiRequest(`/schedules/templates/${template.id}/cancel`, {
        method: 'POST',
        body: { version: template.version, reason: cancelReason.trim() },
        csrfToken,
        schema: templateChangeResponseSchema,
      });
      onDone(res.data.template, 'The draft template was cancelled. No duties were created.');
    });
  };

  if (created) {
    const t = created.template;
    return (
      <Dialog
        open
        size="lg"
        onClose={() => {
          if (!action.busy)
            onDone(t, 'Template saved as a draft. It creates no duties until activated.');
        }}
        title="Check the dates, then activate"
        description="The template is saved as a draft. No duties exist yet."
        footer={
          cancelling ? (
            <>
              <Button
                variant="secondary"
                onClick={() => setCancelling(false)}
                disabled={action.busy}
              >
                Back
              </Button>
              <Button variant="danger" loading={action.busy} onClick={() => cancelDraft(t)}>
                Cancel draft template
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="secondary"
                onClick={() => setCancelling(true)}
                disabled={action.busy}
              >
                Cancel draft
              </Button>
              <Button
                variant="secondary"
                disabled={action.busy}
                onClick={() =>
                  onDone(t, 'Template saved as a draft. It creates no duties until activated.')
                }
              >
                Keep as draft
              </Button>
              <Button loading={action.busy} onClick={() => activate(t)}>
                Activate template
              </Button>
            </>
          )
        }
      >
        {action.error ? <ScheduleError error={action.error} /> : null}
        <Alert tone="info">
          Activating creates draft duties from the first date (or today) for up to 26 weeks. They
          stay drafts until published in the Publication Centre.
        </Alert>
        <PreviewTable preview={created.preview} />
        {cancelling ? (
          <TextArea
            label="Why cancel this draft?"
            required
            value={cancelReason}
            maxLength={500}
            onChange={(e) => setCancelReason(e.target.value)}
            error={errors.cancelReason}
          />
        ) : null}
      </Dialog>
    );
  }

  return (
    <FormDialog
      open
      size="lg"
      title="New recurring template"
      description="Saved as a draft first, so you can check the generated dates before anything is scheduled."
      submitLabel="Save draft and preview"
      busy={action.busy}
      error={null}
      onClose={onClose}
      onSubmit={save}
      notice={action.error ? <ScheduleError error={action.error} /> : null}
    >
      <Select
        label="Program"
        required
        value={programId}
        onChange={(e) => {
          setProgramId(e.target.value);
          setAssignmentId('');
        }}
        error={errors.programId}
        options={[
          { value: '', label: 'Choose a program' },
          ...programs.map((p) => ({ value: p.id, label: p.name })),
        ]}
      />
      <Select
        label="Person and position"
        required
        disabled={!programId || current.loading}
        value={assignmentId}
        onChange={(e) => setAssignmentId(e.target.value)}
        error={errors.assignmentId ?? apiErrors.assignmentId}
        options={[
          { value: '', label: programId ? 'Choose an assignment' : 'Choose a program first' },
          ...assignments.map((a) => ({
            value: a.id,
            label: `${a.person.displayName} — ${a.position.title}${a.phase === 'UPCOMING' ? ' (starts later)' : ''}`,
          })),
        ]}
      />
      <RuleInputs
        value={rule}
        onChange={setRule}
        errors={{ ...apiErrors, ...errors }}
        locationChoice="default"
      />
    </FormDialog>
  );
}

function materializedMessage(r: MaterializeResponse): string {
  const skipped = r.skipped
    .slice(0, 3)
    .map((x) => `${formatLongDate(x.localDate)} (${problemText(x.problem)})`)
    .join('; ');
  const more = r.skipped.length > 3 ? ` and ${r.skipped.length - 3} more` : '';
  return `${r.materialized} draft dut${r.materialized === 1 ? 'y' : 'ies'} created.${
    r.skipped.length > 0 ? ` Skipped: ${skipped}${more}.` : ''
  } Publish them in the Publication Centre.`;
}

export function changeMessage(r: TemplateChangeResponse): string {
  const parts = [
    r.created > 0 ? `${r.created} created` : null,
    r.changed > 0 ? `${r.changed} changed` : null,
    r.cancelled > 0 ? `${r.cancelled} cancelled` : null,
  ].filter(Boolean);
  const detail = parts.length > 0 ? `Draft duties: ${parts.join(', ')}.` : 'No duties changed.';
  const conflicts =
    r.conflicts.length > 0
      ? ` ${r.conflicts.length} individually changed dut${r.conflicts.length === 1 ? 'y was' : 'ies were'} left as they are.`
      : '';
  return `${detail}${conflicts}`;
}

/** Edit a DRAFT or ACTIVE template (version-aware; changes to duties are drafts). */
export function EditTemplateDialog({
  template,
  onClose,
  onDone,
  onReload,
}: {
  template: ScheduleTemplate;
  onClose: () => void;
  onDone: (result: TemplateChangeResponse) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [rule, setRule] = useState<RuleFields>({
    weekdays: [...template.weekdays],
    intervalWeeks: template.intervalWeeks,
    anchorDate: template.anchorDate,
    startDate: template.startDate,
    endDate: template.endDate ?? '',
    localStartTime: template.localStartTime,
    localEndTime: template.localEndTime,
    overnight: template.endDayOffset === 1,
    location: '',
    label: template.label ?? '',
  });
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const apiErrors = fieldErrorsOf(action.error, TEMPLATE_FIELDS);
  const submit = () => {
    const next = validateRule(rule);
    if (effectiveFrom && !isDate(effectiveFrom)) next.effectiveFrom = 'Enter a valid date.';
    if (reason.trim() === '') next.reason = 'Give a reason (it is recorded in the history).';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const label = rule.label.trim();
    const body = {
      version: template.version,
      weekdays: rule.weekdays,
      intervalWeeks: rule.intervalWeeks,
      ...(rule.anchorDate !== template.anchorDate && rule.anchorDate
        ? { anchorDate: rule.anchorDate }
        : {}),
      startDate: rule.startDate,
      endDate: rule.endDate ? rule.endDate : null,
      localStartTime: rule.localStartTime,
      localEndTime: rule.localEndTime,
      endDayOffset: rule.overnight ? 1 : 0,
      ...locationBody(rule.location),
      ...(label !== (template.label ?? '') ? { label: label === '' ? null : label } : {}),
      ...(template.status === 'ACTIVE' && effectiveFrom ? { effectiveFrom } : {}),
      reason: reason.trim(),
    };
    void action.run(async () => {
      const res = await apiRequest(`/schedules/templates/${template.id}`, {
        method: 'PATCH',
        body,
        csrfToken,
        schema: templateChangeResponseSchema,
      });
      onDone(res.data);
    });
  };
  return (
    <FormDialog
      open
      size="lg"
      title="Edit template"
      description={
        template.status === 'ACTIVE'
          ? 'Future duties that have not started are regenerated as draft changes. Individually changed duties are left alone and listed.'
          : 'This draft has no duties yet.'
      }
      submitLabel="Save changes"
      busy={action.busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
      notice={
        action.error ? (
          <ScheduleError
            error={action.error}
            onReload={() => {
              onReload();
              onClose();
            }}
          />
        ) : null
      }
    >
      <RuleInputs
        value={rule}
        onChange={setRule}
        errors={{ ...apiErrors, ...errors }}
        locationChoice="keep"
      />
      {template.status === 'ACTIVE' ? (
        <Field
          label="Apply from (optional)"
          hint="Duties from this date are regenerated. Defaults to today."
          type="date"
          value={effectiveFrom}
          onChange={(e) => setEffectiveFrom(e.target.value)}
          error={errors.effectiveFrom ?? apiErrors.effectiveFrom}
        />
      ) : null}
      <TextArea
        label="Reason for the change"
        required
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={errors.reason ?? apiErrors.reason}
      />
    </FormDialog>
  );
}

/** Activate, extend, end or cancel a template (one small form each). */
export function TemplateActionDialog({
  template,
  kind,
  onClose,
  onDone,
  onReload,
}: {
  template: ScheduleTemplate;
  kind: 'activate' | 'extend' | 'end' | 'cancel';
  onClose: () => void;
  onDone: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const apiErrors = fieldErrorsOf(action.error, TEMPLATE_FIELDS);
  const copy = {
    activate: {
      title: 'Activate template',
      description:
        'Creates draft duties from the first date (or today) for up to 26 weeks. Nothing is published.',
      submit: 'Activate',
    },
    extend: {
      title: 'Extend the schedule',
      description: `Creates further draft duties up to the date you choose. Currently created through ${
        template.materializedThrough ? formatLongDate(template.materializedThrough) : 'no date yet'
      }.`,
      submit: 'Extend',
    },
    end: {
      title: 'End template',
      description:
        'Its duties after the last date are cancelled as draft changes (published after the next publication).',
      submit: 'End template',
    },
    cancel: {
      title: 'Cancel template',
      description:
        'Only templates whose duties have never been published can be cancelled. Their draft duties are removed.',
      submit: 'Cancel template',
    },
  }[kind];
  const submit = () => {
    const next: Record<string, string> = {};
    if ((kind === 'extend' || kind === 'end') && !isDate(date)) next.date = 'Enter a date.';
    if ((kind === 'end' || kind === 'cancel') && reason.trim() === '')
      next.reason = 'Give a reason.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    void action.run(async () => {
      if (kind === 'activate' || kind === 'extend') {
        const res = await apiRequest(`/schedules/templates/${template.id}/${kind}`, {
          method: 'POST',
          body: kind === 'activate' ? { version: template.version } : { through: date },
          csrfToken,
          schema: materializeResponseSchema,
        });
        onDone(materializedMessage(res.data));
      } else {
        const res = await apiRequest(`/schedules/templates/${template.id}/${kind}`, {
          method: 'POST',
          body:
            kind === 'end'
              ? { version: template.version, endDate: date, reason: reason.trim() }
              : { version: template.version, reason: reason.trim() },
          csrfToken,
          schema: templateChangeResponseSchema,
        });
        onDone(
          kind === 'end'
            ? `Template ended. ${changeMessage(res.data)}`
            : `Template cancelled. ${changeMessage(res.data)}`,
        );
      }
    });
  };
  return (
    <FormDialog
      open
      title={copy.title}
      description={copy.description}
      submitLabel={copy.submit}
      cancelLabel={kind === 'cancel' || kind === 'end' ? 'Keep template' : 'Back'}
      tone={kind === 'cancel' || kind === 'end' ? 'danger' : 'primary'}
      busy={action.busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
      notice={
        action.error ? (
          <ScheduleError
            error={action.error}
            onReload={() => {
              onReload();
              onClose();
            }}
          />
        ) : null
      }
    >
      {kind === 'extend' || kind === 'end' ? (
        <Field
          label={kind === 'extend' ? 'Create duties through' : 'Last date'}
          hint={
            kind === 'extend'
              ? `Up to ${formatLongDate(addDays(todayInToronto(), SCHEDULE_HORIZON_DAYS))} (26 weeks from today).`
              : undefined
          }
          max={kind === 'extend' ? addDays(todayInToronto(), SCHEDULE_HORIZON_DAYS) : undefined}
          type="date"
          required
          value={date}
          onChange={(e) => setDate(e.target.value)}
          error={errors.date ?? apiErrors.through ?? apiErrors.endDate}
        />
      ) : null}
      {kind === 'end' || kind === 'cancel' ? (
        <TextArea
          label="Reason"
          required
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
          error={errors.reason ?? apiErrors.reason}
        />
      ) : null}
      {kind === 'activate' ? <p className="text-sm text-ink">Activate this template now?</p> : null}
    </FormDialog>
  );
}
