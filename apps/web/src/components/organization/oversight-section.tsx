'use client';

import {
  type OversightRole,
  type ProgramOversight,
  programOversightListResponseSchema,
  programOversightSchema,
} from '@iok/contracts';
import { ShieldAlert, UserPlus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { type PickedPerson, PersonPicker } from '@/components/workforce/person-picker';
import {
  CancelRelationshipDialog,
  EndRelationshipDialog,
} from '@/components/workforce/supervision-section';
import { DateNote, FormDialog, PhaseBadge, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { OVERSIGHT_ROLE } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { oversightActions, sortRelationships } from '@/lib/supervision';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, formatPeriod, isCalendarDate, queryString } from '@/lib/workforce';

/**
 * Program oversight on a program page (Phase 2, Batch 2.9; P45). Coordinators and program
 * supervisors are informational designations: they never give access to HRMS. Where the API
 * adds `hasProgramGrant` (organisation-wide `grants.read` holders), the page shows whether the
 * designated person's account independently holds a PROGRAM grant for this program; it is a
 * reconciliation hint, not access. The list is exactly what the API returns for the caller.
 */
export function OversightSection({
  programId,
  programName,
  programActive,
}: {
  programId: string;
  programName: string;
  programActive: boolean;
}) {
  const { perms } = useSession();
  const [showHistory, setShowHistory] = useState(false);
  const [dialog, setDialog] = useState<
    { kind: 'create' } | { kind: 'end' | 'cancel'; designation: ProgramOversight } | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const allowCancelled = perms.hasOrg('organization.read') || perms.hasOrg('workforce.read');
  const list = useApiQuery(
    `/organization/programs/${programId}/oversight${queryString({
      includeCancelled: allowCancelled && showHistory ? 'true' : undefined,
    })}`,
    programOversightListResponseSchema,
  );
  const canCreate = perms.hasOrg('assignments.manage') && programActive;
  const items = list.data ? sortRelationships(list.data.items) : [];
  const visible = showHistory
    ? items
    : items.filter((o) => o.status === 'ACTIVE' && o.phase !== 'ENDED');
  const coordinators = visible.filter((o) => o.role === 'COORDINATOR');
  const supervisors = visible.filter((o) => o.role === 'SUPERVISOR');

  const done = (message: string) => {
    setDialog(null);
    setNotice(message);
    list.reload();
  };

  return (
    <Card>
      <CardHeader
        title="Program oversight"
        description={`Coordinators and program supervisors designated for ${programName}.`}
      />
      <CardBody className="space-y-4">
        <div className="flex items-start gap-2 rounded-control border border-info-700/20 bg-info-50 px-3 py-2.5 text-sm text-info-700">
          <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p>
            Designations are informational only. They never give access to HRMS: what a person can
            see or change comes only from their role grants.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex min-h-11 items-center gap-3 text-sm text-ink">
            <input
              type="checkbox"
              className="size-5 accent-brand-600"
              checked={showHistory}
              onChange={(e) => setShowHistory(e.target.checked)}
            />
            {allowCancelled ? 'Show ended and cancelled designations' : 'Show ended designations'}
          </label>
          {canCreate ? (
            <Button
              variant="secondary"
              icon={<UserPlus aria-hidden className="size-4" />}
              onClick={() => {
                setNotice(null);
                setDialog({ kind: 'create' });
              }}
            >
              Designate a person
            </Button>
          ) : null}
        </div>
        {notice ? (
          <p role="status" className="text-sm text-success-700">
            {notice}
          </p>
        ) : null}
        {list.error ? (
          <div className="space-y-3">
            <ApiErrorAlert error={list.error} title="Oversight could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : !list.data ? (
          <Spinner label="Loading oversight" />
        ) : visible.length === 0 ? (
          <EmptyState title="No designations">
            {showHistory
              ? 'No one has been designated for this program.'
              : 'No current or upcoming designation you can see.'}
          </EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <OversightGroup
              title="Coordinators"
              items={coordinators}
              onEnd={(o) => setDialog({ kind: 'end', designation: o })}
              onCancel={(o) => setDialog({ kind: 'cancel', designation: o })}
            />
            <OversightGroup
              title="Program supervisors"
              items={supervisors}
              onEnd={(o) => setDialog({ kind: 'end', designation: o })}
              onCancel={(o) => setDialog({ kind: 'cancel', designation: o })}
            />
          </div>
        )}
      </CardBody>
      {dialog?.kind === 'create' ? (
        <DesignateDialog
          programId={programId}
          programName={programName}
          onClose={() => setDialog(null)}
          onCreated={done}
        />
      ) : null}
      {dialog?.kind === 'end' ? (
        <EndRelationshipDialog
          what="oversight"
          id={dialog.designation.id}
          version={dialog.designation.version}
          startDate={dialog.designation.startDate}
          endDate={dialog.designation.endDate}
          subject={`${dialog.designation.person.displayName}, ${OVERSIGHT_ROLE[dialog.designation.role] ?? dialog.designation.role}`}
          onClose={() => setDialog(null)}
          onDone={() => done('Designation ended.')}
          onReload={() => {
            setDialog(null);
            list.reload();
          }}
        />
      ) : null}
      {dialog?.kind === 'cancel' ? (
        <CancelRelationshipDialog
          what="oversight"
          id={dialog.designation.id}
          version={dialog.designation.version}
          subject={`${dialog.designation.person.displayName}, ${OVERSIGHT_ROLE[dialog.designation.role] ?? dialog.designation.role}`}
          onClose={() => setDialog(null)}
          onDone={() => done('Designation cancelled.')}
          onReload={() => {
            setDialog(null);
            list.reload();
          }}
        />
      ) : null}
    </Card>
  );
}

function OversightGroup({
  title,
  items,
  onEnd,
  onCancel,
}: {
  title: string;
  items: readonly ProgramOversight[];
  onEnd: (o: ProgramOversight) => void;
  onCancel: (o: ProgramOversight) => void;
}) {
  const { perms } = useSession();
  return (
    <section aria-label={title} className="min-w-0 space-y-2">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {items.length === 0 ? (
        <p className="text-sm text-ink-muted">None.</p>
      ) : (
        <ul className="divide-y divide-line rounded-control border border-line">
          {items.map((o) => {
            const actions = oversightActions(o, perms);
            return (
              <li key={o.id} className="flex flex-col gap-2 px-3 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {perms.hasUnit('workforce.read') ? (
                    <Link
                      href={`/workforce/people/${o.person.id}`}
                      className="font-medium break-words text-brand-700 hover:underline"
                    >
                      {o.person.displayName}
                    </Link>
                  ) : (
                    <span className="font-medium break-words text-ink">{o.person.displayName}</span>
                  )}
                  <PhaseBadge phase={o.phase} status={o.status} />
                  {o.hasProgramGrant === undefined ? null : o.hasProgramGrant ? (
                    <StatusBadge tone="success">Holds a program grant</StatusBadge>
                  ) : (
                    <StatusBadge>No program grant</StatusBadge>
                  )}
                </div>
                <p className="text-sm text-ink-muted">{formatPeriod(o.startDate, o.endDate)}</p>
                {actions.end || actions.cancel ? (
                  <div className="flex gap-2">
                    {actions.end ? (
                      <Button
                        variant="secondary"
                        onClick={() => onEnd(o)}
                        aria-label={`End designation of ${o.person.displayName}`}
                      >
                        End
                      </Button>
                    ) : null}
                    {actions.cancel ? (
                      <Button
                        variant="ghost"
                        onClick={() => onCancel(o)}
                        aria-label={`Cancel designation of ${o.person.displayName}`}
                      >
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Designate a coordinator or program supervisor (organisation-wide `assignments.manage`). */
function DesignateDialog({
  programId,
  programName,
  onClose,
  onCreated,
}: {
  programId: string;
  programName: string;
  onClose: () => void;
  onCreated: (message: string) => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const { busy, error, run } = useAction();
  const [person, setPerson] = useState<PickedPerson | null>(null);
  const [role, setRole] = useState<OversightRole>('COORDINATOR');
  const [startDate, setStartDate] = useState(todayInToronto());
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!person) found.personId = 'Choose the person.';
    if (!isCalendarDate(startDate)) found.startDate = 'Enter the first day.';
    if (endDate && (!isCalendarDate(endDate) || endDate < startDate))
      found.endDate = 'The last day must not be before the start.';
    if (!reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0 || !person) return;
    const body = {
      personId: person.id,
      role,
      startDate,
      ...(endDate ? { endDate } : {}),
      reason: reason.trim(),
    };
    void run(async () => {
      await apiRequest(`/organization/programs/${programId}/oversight`, {
        method: 'POST',
        csrfToken,
        schema: programOversightSchema,
        body,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      onCreated(
        `${person.displayName} designated as ${OVERSIGHT_ROLE[role]?.toLowerCase() ?? role}.`,
      );
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['personId', 'startDate', 'endDate', 'reason']),
    ...local,
  };
  return (
    <FormDialog
      open
      size="lg"
      title="Designate a person"
      description={`Record a coordinator or program supervisor for ${programName}. This gives the person no access to HRMS.`}
      submitLabel="Designate"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <PersonPicker
        label="Person (required)"
        value={person}
        onChange={setPerson}
        error={errors.personId ?? null}
        hint="The person must be active with current work."
      />
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">Designation</legend>
        <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
          {(['COORDINATOR', 'SUPERVISOR'] as const).map((r) => (
            <label key={r} className="flex min-h-11 items-center gap-3 text-sm text-ink">
              <input
                type="radio"
                name="oversight-role"
                className="size-5 accent-brand-600"
                checked={role === r}
                onChange={() => setRole(r)}
              />
              {OVERSIGHT_ROLE[r]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="First day (required)"
          type="date"
          value={startDate}
          error={errors.startDate ?? null}
          onChange={(e) => setStartDate(e.target.value)}
        />
        <Field
          label="Last day (optional)"
          type="date"
          value={endDate}
          error={errors.endDate ?? null}
          onChange={(e) => setEndDate(e.target.value)}
        />
      </div>
      <DateNote />
      <TextArea
        label="Reason (required)"
        hint="Recorded in the history and the audit log."
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}
