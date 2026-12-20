'use client';

import {
  ATTENDANCE_BINDING_LEVELS,
  ATTENDANCE_ROUTES,
  type AttendanceBindingLevel,
  type AttendancePolicy,
  type AttendancePolicyBinding,
  assignmentListResponseSchema,
  attendancePolicyBindingSchema,
  attendancePolicyListResponseSchema,
} from '@iok/contracts';
import { useState } from 'react';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { useOrganizationReference } from '@/components/workforce/reference';
import { DateNote, FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  earliestProspective,
  LEVEL_LABEL,
  outcomeUnknown,
  prospectiveProblem,
} from '@/lib/attendance-policies';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PolicyError, PolicyReason, policyReasonProblem } from './policy-ui';

/**
 * Assignments of one program the caller may see (`GET /assignments`, filtered by the API for scope
 * and age protection). Current and upcoming only: a binding is prospective.
 */
function useProgramAssignments(programId: string) {
  const current = useApiQuery(
    programId
      ? `/assignments${queryString({ programId, phase: 'current', sort: 'person', pageSize: 100 })}`
      : null,
    assignmentListResponseSchema,
  );
  const upcoming = useApiQuery(
    programId
      ? `/assignments${queryString({ programId, phase: 'upcoming', sort: 'person', pageSize: 100 })}`
      : null,
    assignmentListResponseSchema,
  );
  const items = [...(current.data?.items ?? []), ...(upcoming.data?.items ?? [])];
  return {
    items,
    loading: current.loading || upcoming.loading,
    error: current.error ?? upcoming.error,
    truncated:
      (current.data?.total ?? 0) > (current.data?.items.length ?? 0) ||
      (upcoming.data?.total ?? 0) > (upcoming.data?.items.length ?? 0),
  };
}

/**
 * Bind this policy to a target from a future date (P4-D34: bindings are prospective). One binding
 * per target: a target that already has one is refused by the API (replace it instead). DEPARTMENT
 * does not exist and is not offered. The API validates the target (an age-protected Person's
 * assignment is answered like a missing one without permission to see it).
 */
export function AddBindingDialog({
  policy,
  open,
  onClose,
  onSaved,
}: {
  policy: AttendancePolicy;
  open: boolean;
  onClose: () => void;
  onSaved: (binding: AttendancePolicyBinding, replayed: boolean) => void;
}) {
  const { csrfToken, perms } = useSession();
  const today = todayInToronto();
  const firstFrom = policy.revisions[0]?.effectiveFrom;
  const earliest =
    firstFrom && firstFrom > earliestProspective(today) ? firstFrom : earliestProspective(today);
  const reference = useOrganizationReference(open);
  const action = useAction();
  const operation = useIdempotentOperation();
  const [level, setLevel] = useState<AttendanceBindingLevel | ''>('');
  const [program, setProgram] = useState('');
  const [target, setTarget] = useState('');
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  const assignments = useProgramAssignments(open && level === 'ASSIGNMENT' ? program : '');
  const locked = action.busy || outcomeUnknown(action.error);

  const close = () => {
    // After an unknown outcome the key and the values are kept, so reopening the dialog and sending
    // it again unchanged replays the change the API may already have made.
    if (outcomeUnknown(action.error)) {
      onClose();
      return;
    }
    operation.reset();
    action.reset();
    setLevel('');
    setProgram('');
    setTarget('');
    setDate('');
    setReason('');
    setProblems({});
    onClose();
  };

  const submit = async () => {
    const p = {
      level: level ? null : 'Choose a level.',
      target: level === '' || level === 'ORGANIZATION' || target ? null : 'Choose a target.',
      date:
        prospectiveProblem(date, today) ??
        (date < earliest ? `The policy takes effect on ${earliest}; choose that or later.` : null),
      reason: policyReasonProblem(reason),
    };
    setProblems(p);
    if (Object.values(p).some(Boolean) || !level) return;
    const body = {
      policyId: policy.id,
      level,
      ...(level === 'ORGANIZATION' ? {} : { targetId: target }),
      effectiveFrom: date,
      reason: reason.trim(),
    };
    const res = await action.run(() =>
      apiRequest(ATTENDANCE_ROUTES.policyBindings, {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: attendancePolicyBindingSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    onSaved(res.data, res.replayed);
    close();
  };

  const programs = reference.data?.programs ?? [];
  const positions = reference.data?.positions ?? [];
  return (
    <FormDialog
      open={open}
      title="Bind this policy"
      description="The policy applies to the target from the date you choose. The most specific binding in force on a date wins: assignment, then position, then program, then the organization default."
      submitLabel={outcomeUnknown(action.error) ? 'Send the same binding again' : 'Bind'}
      busy={action.busy}
      error={null}
      notice={action.error ? <PolicyError error={action.error} /> : null}
      onClose={close}
      onSubmit={() => void submit()}
      size="lg"
    >
      <Select
        label="Level"
        value={level}
        disabled={locked}
        error={problems.level}
        onChange={(e) => {
          setLevel(e.target.value as AttendanceBindingLevel | '');
          setTarget('');
        }}
        options={[
          { value: '', label: 'Choose…' },
          ...ATTENDANCE_BINDING_LEVELS.map((l) => ({ value: l, label: LEVEL_LABEL[l] })),
        ]}
      />
      {level === 'PROGRAM' || level === 'POSITION' ? (
        reference.available ? (
          <Select
            label={level === 'PROGRAM' ? 'Program' : 'Position'}
            value={target}
            disabled={locked || reference.loading}
            error={problems.target}
            onChange={(e) => setTarget(e.target.value)}
            options={[
              { value: '', label: 'Choose…' },
              ...(level === 'PROGRAM' ? programs : positions).map((x) => ({
                value: x.id,
                label: x.name,
              })),
            ]}
          />
        ) : (
          <p className="text-sm text-ink-muted">
            Choosing a {level === 'PROGRAM' ? 'program' : 'position'} needs permission to read the
            organization.
          </p>
        )
      ) : null}
      {level === 'ASSIGNMENT' ? (
        reference.available && perms.has('workforce.read') ? (
          <>
            <Select
              label="Program of the assignment"
              value={program}
              disabled={locked || reference.loading}
              onChange={(e) => {
                setProgram(e.target.value);
                setTarget('');
              }}
              options={[
                { value: '', label: 'Choose…' },
                ...programs.map((x) => ({ value: x.id, label: x.name })),
              ]}
            />
            {program ? (
              <Select
                label="Assignment"
                value={target}
                disabled={locked || assignments.loading}
                error={problems.target}
                hint={
                  assignments.truncated
                    ? 'Showing the first 100 current and 100 upcoming assignments.'
                    : 'Current and upcoming assignments you can see.'
                }
                onChange={(e) => setTarget(e.target.value)}
                options={[
                  {
                    value: '',
                    label: assignments.loading
                      ? 'Loading…'
                      : assignments.items.length === 0
                        ? 'No assignments available'
                        : 'Choose…',
                  },
                  ...assignments.items.map((a) => ({
                    value: a.id,
                    label: `${a.person.displayName} · ${a.position.title}`,
                  })),
                ]}
              />
            ) : null}
          </>
        ) : (
          <p className="text-sm text-ink-muted">
            Choosing an assignment needs permission to read the organization and the workforce.
          </p>
        )
      ) : null}
      {level === 'ORGANIZATION' ? (
        <p className="text-sm text-ink-muted">
          The organization default applies where no more specific binding is in force. Session rules
          for every timed session come from it.
        </p>
      ) : null}
      <div>
        <Field
          label="Takes effect on"
          type="date"
          min={earliest}
          value={date}
          disabled={locked}
          hint={`${formatCalendarDate(earliest)} or later.`}
          error={problems.date}
          onChange={(e) => setDate(e.target.value)}
        />
        <DateNote />
      </div>
      <PolicyReason value={reason} onChange={setReason} error={problems.reason} disabled={locked} />
    </FormDialog>
  );
}

/**
 * Replace a target's current binding from a future date (append-only: the current binding ends the
 * day before, and a new one starts). Uses the binding's `version`: a binding replaced or changed
 * meanwhile is refused (`409 POLICY_BINDING_CONFLICT`) and must be reloaded.
 */
export function ReplaceBindingDialog({
  binding,
  targetName,
  onClose,
  onSaved,
  onReload,
}: {
  binding: AttendancePolicyBinding | null;
  targetName: string;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const today = todayInToronto();
  const action = useAction();
  const policies = useApiQuery(
    binding ? `${ATTENDANCE_ROUTES.policies}?status=ACTIVE&limit=200` : null,
    attendancePolicyListResponseSchema,
  );
  const [policyId, setPolicyId] = useState('');
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  if (!binding) return null;
  const replaceLocked = action.busy || outcomeUnknown(action.error);
  const earliest = earliestProspective(today, binding.effectiveFrom);
  const close = () => {
    action.reset();
    setPolicyId('');
    setDate('');
    setReason('');
    setProblems({});
    onClose();
  };
  const submit = async () => {
    // Without an idempotency key a resend after an unknown outcome is not replayed: reload instead.
    if (outcomeUnknown(action.error)) return;
    const p = {
      policy: policyId ? null : 'Choose the policy that applies from this date.',
      date: prospectiveProblem(date, today, binding.effectiveFrom),
      reason: policyReasonProblem(reason),
    };
    setProblems(p);
    if (Object.values(p).some(Boolean)) return;
    const res = await action.run(() =>
      apiRequest(ATTENDANCE_ROUTES.policyBinding(binding.id), {
        method: 'PATCH',
        csrfToken,
        body: { version: binding.version, policyId, effectiveFrom: date, reason: reason.trim() },
        schema: attendancePolicyBindingSchema,
      }),
    );
    if (!res) return;
    onSaved();
    close();
  };
  return (
    <FormDialog
      open
      title={`Replace the ${LEVEL_LABEL[binding.level].toLowerCase()} binding`}
      description={`${targetName}. The current binding ends the day before the new one starts; its history is kept.`}
      submitLabel="Replace"
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <PolicyError
            error={action.error}
            refreshLabel="Reload the policy"
            resendable={false}
            onRefresh={() => {
              close();
              onReload();
            }}
          />
        ) : null
      }
      onClose={close}
      onSubmit={() => void submit()}
    >
      <Select
        label="Policy from that date"
        value={policyId}
        disabled={replaceLocked || policies.loading}
        error={problems.policy}
        onChange={(e) => setPolicyId(e.target.value)}
        options={[
          { value: '', label: policies.loading ? 'Loading…' : 'Choose…' },
          ...(policies.data?.items ?? []).map((p) => ({ value: p.id, label: p.name })),
        ]}
      />
      <div>
        <Field
          label="Takes effect on"
          type="date"
          min={earliest}
          value={date}
          disabled={replaceLocked}
          hint={`${formatCalendarDate(earliest)} or later.`}
          error={problems.date}
          onChange={(e) => setDate(e.target.value)}
        />
        <DateNote />
      </div>
      <PolicyReason
        value={reason}
        onChange={setReason}
        error={problems.reason}
        disabled={replaceLocked}
      />
    </FormDialog>
  );
}
