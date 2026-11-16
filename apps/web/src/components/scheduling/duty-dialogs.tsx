'use client';

import {
  assignmentListResponseSchema,
  SCHEDULE_CANCELLATION_CATEGORIES,
  type ShiftOccurrence,
  shiftOccurrenceSchema,
} from '@iok/contracts';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { useOrganizationReference } from '@/components/workforce/reference';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { useIdempotentOperation } from '@/lib/idempotency';
import { CANCELLATION_CATEGORY_LABEL, isDate, isWallTime } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, queryString } from '@/lib/workforce';
import { ScheduleError, useProgramOptions } from './schedule-ui';

const DUTY_FIELDS = [
  'assignmentId',
  'localDate',
  'localStartTime',
  'localEndTime',
  'endDayOffset',
  'workLocationId',
  'label',
  'reason',
] as const;

/** Fields shared by the create and edit forms. */
interface TimeFields {
  localStartTime: string;
  localEndTime: string;
  overnight: boolean;
  /** `''`: keep the assignment's default; `none`: no location; otherwise a location id. */
  location: string;
  label: string;
  reason: string;
}

function validateTimes(f: TimeFields): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isWallTime(f.localStartTime)) errors.localStartTime = 'Enter a start time (HH:MM).';
  if (!isWallTime(f.localEndTime)) errors.localEndTime = 'Enter an end time (HH:MM).';
  if (
    !errors.localStartTime &&
    !errors.localEndTime &&
    !f.overnight &&
    f.localEndTime <= f.localStartTime
  ) {
    errors.localEndTime =
      'The end must be after the start. For a duty past midnight, tick "Ends the next day".';
  }
  if (f.label.trim().length > 100) errors.label = 'Use at most 100 characters.';
  if (f.reason.trim() === '') errors.reason = 'Give a reason (it is recorded in the history).';
  return errors;
}

function locationValue(location: string): string | null | undefined {
  if (location === '') return undefined;
  if (location === 'none') return null;
  return location;
}

function TimeInputs({
  value,
  onChange,
  errors,
  includeDefaultLocation,
}: {
  value: TimeFields;
  onChange: (next: TimeFields) => void;
  errors: Record<string, string | undefined>;
  includeDefaultLocation: boolean;
}) {
  const reference = useOrganizationReference();
  const locations = reference.data?.workLocations ?? [];
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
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
          <span className="block text-ink-muted">
            The duty is attributed to the day it starts. Times are America/Toronto wall times.
          </span>
        </span>
      </label>
      {reference.available ? (
        <Select
          label="Work location"
          value={value.location}
          onChange={(e) => onChange({ ...value, location: e.target.value })}
          error={errors.workLocationId}
          options={[
            ...(includeDefaultLocation
              ? [{ value: '', label: 'Keep the current location' }]
              : [{ value: '', label: "The assignment's location" }]),
            { value: 'none', label: 'No location' },
            ...locations.map((l) => ({ value: l.id, label: l.name })),
          ]}
        />
      ) : null}
      <Field
        label="Label (optional)"
        hint="For example, “Grade 4 class” or “Dhuhr”."
        value={value.label}
        maxLength={100}
        onChange={(e) => onChange({ ...value, label: e.target.value })}
        error={errors.label}
      />
    </>
  );
}

const EMPTY_TIMES: TimeFields = {
  localStartTime: '09:00',
  localEndTime: '12:00',
  overnight: false,
  location: '',
  label: '',
  reason: '',
};

/** Eligibility warnings a one-off duty may acknowledge (createOccurrenceRequestSchema). */
const ONE_OFF_ACK = ['ELIGIBILITY_ADVISORY_UNMET', 'QUALIFICATION_EXPIRING'] as const;

/**
 * Create a one-off duty (draft until published). The API decides everything: scope, the
 * assignment's dates, overlaps (I1), daylight-saving rules and eligibility warnings.
 */
export function CreateDutyDialog({
  defaultDate,
  defaultProgramId,
  onClose,
  onCreated,
}: {
  defaultDate: string;
  defaultProgramId: string | null;
  onClose: () => void;
  onCreated: (duty: ShiftOccurrence) => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const { programs } = useProgramOptions();
  const [programId, setProgramId] = useState(defaultProgramId ?? '');
  const [assignmentId, setAssignmentId] = useState('');
  const [localDate, setLocalDate] = useState(defaultDate);
  const [times, setTimes] = useState<TimeFields>(EMPTY_TIMES);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [acknowledge, setAcknowledge] = useState<string[]>([]);
  const [ackReason, setAckReason] = useState('');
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
  // Security review L1: an acknowledgement belongs to the exact submission that raised the
  // warning. Changing anything (person, date, times, location, label) hides the warnings and
  // drops the acknowledgement, so it can never carry over to a duty whose warning was not seen.
  const signature = JSON.stringify([
    assignmentId,
    localDate,
    times.localStartTime,
    times.localEndTime,
    times.overnight,
    times.location,
    times.label.trim(),
  ]);
  const [warnedFor, setWarnedFor] = useState<string | null>(null);
  const sameAsWarned = warnedFor === signature;
  const warned = (sameAsWarned ? (action.error?.problem?.publicationWarnings ?? []) : [])
    .map((w) => w.code)
    .filter((c): c is (typeof ONE_OFF_ACK)[number] =>
      (ONE_OFF_ACK as readonly string[]).includes(c),
    );

  const submit = () => {
    const next = validateTimes(times);
    if (!programId) next.programId = 'Choose a program.';
    if (!assignmentId) next.assignmentId = 'Choose whose duty this is.';
    if (!isDate(localDate)) next.localDate = 'Enter a date.';
    const ack = sameAsWarned ? acknowledge : [];
    if (ack.length > 0 && ackReason.trim() === '') {
      next.ackReason = 'Give a reason for acknowledging the eligibility warning.';
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setWarnedFor(signature);
    if (!sameAsWarned && acknowledge.length > 0) {
      setAcknowledge([]);
      setAckReason('');
    }
    const body = {
      assignmentId,
      localDate,
      localStartTime: times.localStartTime,
      localEndTime: times.localEndTime,
      endDayOffset: times.overnight ? 1 : 0,
      ...(times.label.trim() ? { label: times.label.trim() } : {}),
      ...(locationValue(times.location) !== undefined
        ? { workLocationId: locationValue(times.location) }
        : {}),
      ...(ack.length > 0
        ? { acknowledgeWarnings: ack, eligibilityAcknowledgementReason: ackReason.trim() }
        : {}),
      reason: times.reason.trim(),
    };
    void action.run(async () => {
      const res = await apiRequest('/schedules/occurrences', {
        method: 'POST',
        body,
        csrfToken,
        schema: shiftOccurrenceSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      onCreated(res.data);
    });
  };

  const apiErrors = fieldErrorsOf(action.error, DUTY_FIELDS);
  return (
    <FormDialog
      open
      title="New one-off duty"
      description="The duty is saved as a draft. Employees see it only after it is published."
      submitLabel="Save draft duty"
      busy={action.busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
      size="lg"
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
        hint={
          programId && !current.loading && assignments.length === 0
            ? 'No current or upcoming assignments you can schedule in this program.'
            : undefined
        }
        options={[
          { value: '', label: programId ? 'Choose an assignment' : 'Choose a program first' },
          ...assignments.map((a) => ({
            value: a.id,
            label: `${a.person.displayName} — ${a.position.title}${a.phase === 'UPCOMING' ? ' (starts later)' : ''}`,
          })),
        ]}
      />
      <Field
        label="Date"
        type="date"
        required
        value={localDate}
        onChange={(e) => setLocalDate(e.target.value)}
        error={errors.localDate ?? apiErrors.localDate}
      />
      <TimeInputs
        value={times}
        onChange={setTimes}
        errors={{ ...apiErrors, ...errors }}
        includeDefaultLocation={false}
      />
      {warned.length > 0 ? (
        <fieldset className="space-y-2 rounded-control border border-warning-700/30 bg-warning-50 p-3">
          <legend className="px-1 text-sm font-medium text-warning-700">
            Eligibility warnings to acknowledge
          </legend>
          {warned.map((code) => (
            <label key={code} className="flex items-start gap-2 text-sm text-ink">
              <input
                type="checkbox"
                className="mt-1 size-4"
                checked={acknowledge.includes(code)}
                onChange={(e) =>
                  setAcknowledge((a) =>
                    e.target.checked ? [...a, code] : a.filter((x) => x !== code),
                  )
                }
              />
              {code === 'QUALIFICATION_EXPIRING'
                ? 'A qualification expires within 30 days of the duty'
                : 'An advisory requirement is not met'}
            </label>
          ))}
          <TextArea
            label="Reason for acknowledging"
            value={ackReason}
            onChange={(e) => setAckReason(e.target.value)}
            error={errors.ackReason}
            maxLength={500}
          />
        </fieldset>
      ) : null}
      <TextArea
        label="Reason"
        hint="Recorded in the duty's history."
        required
        value={times.reason}
        maxLength={500}
        onChange={(e) => setTimes({ ...times, reason: e.target.value })}
        error={errors.reason ?? apiErrors.reason}
      />
    </FormDialog>
  );
}

/** Edit a duty's working copy (version-aware; never retried with a newer version). */
export function EditDutyDialog({
  duty,
  onClose,
  onSaved,
  onReload,
}: {
  duty: ShiftOccurrence;
  onClose: () => void;
  onSaved: (duty: ShiftOccurrence) => void;
  onReload: () => void;
}) {
  const { csrfToken, perms } = useSession();
  const action = useAction();
  const [times, setTimes] = useState<TimeFields>({
    localStartTime: duty.localStartTime,
    localEndTime: duty.localEndTime,
    overnight: duty.endDayOffset === 1,
    location: '',
    label: duty.label ?? '',
    reason: '',
  });
  const [exception, setException] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mayException = duty.started && perms.hasOrg('schedules.manage');

  const submit = () => {
    const next = validateTimes(times);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const label = times.label.trim();
    const body = {
      version: duty.version,
      localStartTime: times.localStartTime,
      localEndTime: times.localEndTime,
      endDayOffset: times.overnight ? 1 : 0,
      ...(label !== (duty.label ?? '') ? { label: label === '' ? null : label } : {}),
      ...(locationValue(times.location) !== undefined
        ? { workLocationId: locationValue(times.location) }
        : {}),
      ...(exception ? { exception: true } : {}),
      reason: times.reason.trim(),
    };
    void action.run(async () => {
      const res = await apiRequest(`/schedules/occurrences/${duty.id}`, {
        method: 'PATCH',
        body,
        csrfToken,
        schema: shiftOccurrenceSchema,
      });
      onSaved(res.data);
    });
  };
  const apiErrors = fieldErrorsOf(action.error, DUTY_FIELDS);
  return (
    <FormDialog
      open
      title="Edit duty"
      description="Your change is saved as a pending change. Employees keep seeing the published version until it is published."
      submitLabel="Save pending change"
      busy={action.busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
      size="lg"
      notice={
        <>
          {duty.started ? (
            <Alert tone="warning" title="This duty has already started">
              {mayException
                ? 'A change to a started duty is an exception. Tick the box below and give a reason.'
                : 'Only an organization-wide schedule manager can change a duty that has started.'}
            </Alert>
          ) : null}
          {action.error ? (
            <ScheduleError
              error={action.error}
              onReload={() => {
                onReload();
                onClose();
              }}
            />
          ) : null}
        </>
      }
    >
      <TimeInputs
        value={times}
        onChange={setTimes}
        errors={{ ...apiErrors, ...errors }}
        includeDefaultLocation
      />
      {mayException ? (
        <label className="flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="mt-1 size-4"
            checked={exception}
            onChange={(e) => setException(e.target.checked)}
          />
          This is an exception to a duty that has started
        </label>
      ) : null}
      <TextArea
        label="Reason for the change"
        required
        value={times.reason}
        maxLength={500}
        onChange={(e) => setTimes({ ...times, reason: e.target.value })}
        error={errors.reason ?? apiErrors.reason}
      />
    </FormDialog>
  );
}

/** Cancel a duty (a pending cancellation until published, for published duties). */
export function CancelDutyDialog({
  duty,
  onClose,
  onSaved,
  onReload,
}: {
  duty: ShiftOccurrence;
  onClose: () => void;
  onSaved: (duty: ShiftOccurrence) => void;
  onReload: () => void;
}) {
  const { csrfToken, perms } = useSession();
  const action = useAction();
  const [category, setCategory] = useState('');
  const [reason, setReason] = useState('');
  const [exception, setException] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mayException = duty.started && perms.hasOrg('schedules.manage');
  const submit = () => {
    const next: Record<string, string> = {};
    if (!category) next.category = 'Choose why the duty is cancelled.';
    if (reason.trim() === '') next.reason = 'Give a reason (it is recorded in the history).';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    void action.run(async () => {
      const res = await apiRequest(`/schedules/occurrences/${duty.id}/cancel`, {
        method: 'POST',
        body: {
          version: duty.version,
          reasonCategory: category,
          reason: reason.trim(),
          ...(exception ? { exception: true } : {}),
        },
        csrfToken,
        schema: shiftOccurrenceSchema,
      });
      onSaved(res.data);
    });
  };
  return (
    <FormDialog
      open
      title="Cancel duty"
      description={
        duty.publishedRevision === null
          ? 'This draft has never been published, so nobody has seen it.'
          : 'The cancellation is a pending change. Employees keep seeing the duty until it is published.'
      }
      submitLabel="Cancel duty"
      cancelLabel="Keep duty"
      tone="danger"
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
      <Select
        label="Why is it cancelled?"
        required
        value={category}
        onChange={(e) => setCategory(e.target.value)}
        error={errors.category}
        options={[
          { value: '', label: 'Choose a reason' },
          ...SCHEDULE_CANCELLATION_CATEGORIES.map((c) => ({
            value: c,
            label: CANCELLATION_CATEGORY_LABEL[c] ?? c,
          })),
        ]}
      />
      {mayException ? (
        <label className="flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="mt-1 size-4"
            checked={exception}
            onChange={(e) => setException(e.target.checked)}
          />
          This is an exception to a duty that has started
        </label>
      ) : null}
      <TextArea
        label="Explanation"
        required
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={errors.reason}
      />
    </FormDialog>
  );
}

/** Discard a pending change: restore the published version (no publication needed). */
export function DiscardChangeDialog({
  duty,
  onClose,
  onSaved,
  onReload,
}: {
  duty: ShiftOccurrence;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken, perms } = useSession();
  const action = useAction();
  const [reason, setReason] = useState('');
  const mayException = duty.started && perms.hasOrg('schedules.manage');
  const submit = () =>
    void action.run(async () => {
      await apiRequest(`/schedules/occurrences/${duty.id}/discard-change`, {
        method: 'POST',
        body: {
          version: duty.version,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
          ...(mayException ? { exception: true } : {}),
        },
        csrfToken,
      });
      onSaved();
    });
  return (
    <FormDialog
      open
      title="Discard the pending change"
      description="The duty goes back to its published version. Nothing changes for employees."
      submitLabel="Discard change"
      cancelLabel="Keep change"
      tone="danger"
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
      <TextArea
        label={mayException ? 'Reason (required for a started duty)' : 'Reason (optional)'}
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}
