'use client';

import {
  ATTENDANCE_CORRECTION_ROUTES,
  attendanceCorrectionRequestSchema,
  type AttendanceCorrectionRequest,
} from '@iok/contracts';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  buildCorrectionRequest,
  type CorrectionInput,
  PUNCH_TYPE_LABELS,
  type PunchType,
  REASON_MAX,
  type SelfCorrectionKind,
} from '@/lib/attendance';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { formatLongDate } from '@/lib/scheduling';
import { fieldErrorsOf } from '@/lib/workforce';

const EMPTY: CorrectionInput = { kind: 'MISSING_PUNCH', punchType: '', time: '', reason: '' };

/**
 * "Something's wrong" (FRONTEND-AND-UX §3; P4-D19): the employee's correction request for one
 * day. A request never changes attendance by itself; a reviewer decides it. Sent once per
 * operation with an `Idempotency-Key` (a retry of the same payload replays, never duplicates);
 * nothing is reported as sent before the API's 201.
 */
export function CorrectionRequestDialog({
  open,
  date,
  onClose,
  onSubmitted,
}: {
  open: boolean;
  date: string;
  onClose: () => void;
  onSubmitted: (request: AttendanceCorrectionRequest) => void;
}) {
  const [input, setInput] = useState<CorrectionInput>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const apiErrors = fieldErrorsOf(action.error, [
    'reason',
    'localDate',
    'proposed.occurredAt',
    'proposed.type',
  ]);
  const set = (patch: Partial<CorrectionInput>) => setInput((v) => ({ ...v, ...patch }));
  const close = () => {
    setInput(EMPTY);
    setErrors({});
    action.reset();
    operation.reset();
    onClose();
  };

  const submit = async () => {
    const built = buildCorrectionRequest(date, input);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    const key = operation.keyFor(built.body);
    const result = await action.run(() =>
      apiRequest(ATTENDANCE_CORRECTION_ROUTES.create, {
        method: 'POST',
        body: built.body,
        idempotencyKey: key,
        csrfToken,
        schema: attendanceCorrectionRequestSchema,
      }),
    );
    if (result) {
      operation.reset();
      setInput(EMPTY);
      onSubmitted(result.data);
    }
  };

  return (
    <FormDialog
      open={open}
      title="Report a problem with this day"
      description={`${formatLongDate(date)}. A reviewer decides your request; it does not change your attendance by itself.`}
      submitLabel="Send request"
      busy={action.busy}
      error={action.error}
      onClose={close}
      onSubmit={() => void submit()}
    >
      <Select
        label="What is wrong?"
        value={input.kind}
        onChange={(e) => set({ kind: e.target.value as SelfCorrectionKind })}
        options={[
          { value: 'MISSING_PUNCH', label: 'A punch is missing' },
          { value: 'OTHER', label: 'Something else' },
        ]}
      />
      {input.kind === 'MISSING_PUNCH' ? (
        <>
          <Select
            label="Missing punch"
            value={input.punchType}
            onChange={(e) => set({ punchType: e.target.value as PunchType | '' })}
            error={errors.punchType ?? apiErrors['proposed.type']}
            options={[
              { value: '', label: 'Choose…' },
              ...(Object.keys(PUNCH_TYPE_LABELS) as PunchType[]).map((value) => ({
                value,
                label: PUNCH_TYPE_LABELS[value],
              })),
            ]}
          />
          <Field
            label="Time"
            type="time"
            hint="Toronto time, on this date. It must be in the past."
            value={input.time}
            onChange={(e) => set({ time: e.target.value })}
            error={errors.time ?? apiErrors['proposed.occurredAt']}
          />
        </>
      ) : (
        <Alert tone="info">
          Describe the problem, for example a wrong time or a duty the time belongs to. A reviewer
          will look at your records.
        </Alert>
      )}
      <TextArea
        label="Details"
        hint={`At least 5 characters, at most ${REASON_MAX}. Do not include other people's personal information.`}
        rows={4}
        maxLength={REASON_MAX}
        value={input.reason}
        onChange={(e) => set({ reason: e.target.value })}
        error={errors.reason ?? apiErrors.reason ?? apiErrors.localDate}
      />
    </FormDialog>
  );
}
