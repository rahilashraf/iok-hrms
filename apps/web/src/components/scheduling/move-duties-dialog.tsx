'use client';

import { type Assignment, moveFutureDutiesResponseSchema, SCHEDULE_ROUTES } from '@iok/contracts';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { useIdempotentOperation } from '@/lib/idempotency';
import { todayInToronto } from '@/lib/format';
import { isDate } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { fieldErrorsOf } from '@/lib/workforce';

/**
 * Batch 3.7 (brief §7): `POST /schedules/assignments/:id/move-future-duties` (S16, e.g. after a
 * position change). The API checks the target, the dates, the people involved and publishes the
 * moved duties; notifying people without a usable account needs the acknowledgement (P35-11).
 */
export function MoveDutiesDialog({
  from,
  targets,
  onClose,
  onDone,
  onReload,
}: {
  from: Assignment;
  /** The Person's other active assignments (the API decides which are allowed). */
  targets: readonly Assignment[];
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and reload the person (UX review #2). */
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run, setError } = useAction();
  const operation = useIdempotentOperation();
  const [to, setTo] = useState(targets[0]?.id ?? '');
  const [fromDate, setFromDate] = useState(todayInToronto());
  const [reason, setReason] = useState('');
  const [needsAck, setNeedsAck] = useState(false);
  const [ack, setAck] = useState(false);
  const [people, setPeople] = useState<string[]>([]);
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (targets.length === 0) return;
    if (!to) found.toAssignmentId = 'Choose where the duties go.';
    if (!isDate(fromDate)) found.fromDate = 'Enter the first day to move.';
    if (!reason.trim()) found.reason = 'Give a reason.';
    if (needsAck && !ack) found.ack = 'Acknowledge that some people will not see the notice.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      try {
        // The API requires an Idempotency-Key (security review M1 of Batch 3.7).
        const body = {
          version: from.version,
          toAssignmentId: to,
          fromDate,
          reason: reason.trim(),
          ...(ack ? { acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'] } : {}),
        };
        const res = await apiRequest(SCHEDULE_ROUTES.moveFutureDuties(from.id), {
          method: 'POST',
          csrfToken,
          schema: moveFutureDutiesResponseSchema,
          body,
          idempotencyKey: operation.keyFor(body),
        });
        operation.reset();
        const n = res.data.moved.length;
        onDone(
          n === 0
            ? 'No future duties to move.'
            : `${n} dut${n === 1 ? 'y' : 'ies'} moved${res.data.publicationId ? ' and published' : ''}.`,
        );
      } catch (e) {
        const p = e as {
          code?: string;
          problem?: { undeliverable?: { people: { displayName: string }[] } } | null;
        };
        if (p.code === 'WARNINGS_UNACKNOWLEDGED' && p.problem?.undeliverable) {
          setNeedsAck(true);
          setPeople(p.problem.undeliverable.people.map((x) => x.displayName));
          setError(null);
          return;
        }
        throw e;
      }
    });
  }

  const errors = { ...fieldErrorsOf(error, ['toAssignmentId', 'fromDate', 'reason']), ...local };
  return (
    <FormDialog
      open
      title="Move future duties"
      description={`From ${from.program.name} · ${from.position.title} to another of this person's assignments. Published duties are moved and published together.`}
      submitLabel="Move duties"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
      submitDisabled={targets.length === 0}
    >
      {targets.length === 0 ? (
        <Alert tone="info">This person has no other active assignment to move duties to.</Alert>
      ) : null}
      <Select
        label="Move to (required)"
        value={to}
        error={errors.toAssignmentId ?? null}
        onChange={(e) => setTo(e.target.value)}
        options={targets.map((a) => ({
          value: a.id,
          label: `${a.program.name} · ${a.position.title}`,
        }))}
      />
      <Field
        label="From this day (required)"
        type="date"
        value={fromDate}
        error={errors.fromDate ?? null}
        onChange={(e) => setFromDate(e.target.value)}
      />
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
      {needsAck ? (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
          <span>
            <span className="font-medium">Some people will not see the in-app notice</span>
            <span className="block text-ink-muted">
              {people.length > 0 ? `${people.join(', ')}. ` : ''}Tell them another way.
            </span>
            {errors.ack ? <span className="block text-danger-700">{errors.ack}</span> : null}
          </span>
        </label>
      ) : null}
    </FormDialog>
  );
}
