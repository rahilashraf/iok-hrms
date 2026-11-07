'use client';

import {
  type PersonDetail,
  type PersonSupervisionResponse,
  personSupervisionResponseSchema,
  programOversightSchema,
  type SupervisionKind,
  type SupervisionRelationship,
  supervisionCreateResponseSchema,
  supervisionRelationshipSchema,
} from '@iok/contracts';
import { Info, UserPlus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { SUPERVISION_KIND, SUPERVISION_WARNING } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import {
  canSeeCancelled,
  groupByAssignment,
  relationshipActions,
  sortRelationships,
} from '@/lib/supervision';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, formatPeriod, isCalendarDate, queryString } from '@/lib/workforce';
import { type PickedPerson, PersonPicker } from './person-picker';
import { DateNote, FormDialog, PhaseBadge, useAction } from './ui';

/**
 * Supervisors on a Person's profile (Phase 2, Batch 2.9; Batch 2.7 model, Batch 2.8
 * visibility). Lists exactly what `GET /people/:id/supervision` returns: the API has already
 * left out relationships the caller may not see (age protection, transfer history R1/L2) and
 * never names a supervisor the caller's `workforce.read` does not cover (R7). Supervision is a
 * working relationship and grants no access by itself.
 */
export function SupervisionSection({
  person,
  onChanged,
}: {
  person: PersonDetail;
  onChanged: (message: string, tone?: 'success' | 'warning') => void;
}) {
  const { perms } = useSession();
  const [showCancelled, setShowCancelled] = useState(false);
  const [dialog, setDialog] = useState<
    | { kind: 'create'; mode: 'person' | 'assignment' }
    | { kind: 'end' | 'cancel'; relationship: SupervisionRelationship }
    | null
  >(null);
  const allowCancelled = canSeeCancelled(perms);
  const data = useApiQuery(
    `/people/${person.id}/supervision${queryString({
      includeCancelled: allowCancelled && showCancelled ? 'true' : undefined,
    })}`,
    personSupervisionResponseSchema,
  );
  const assignable = person.engagements
    .flatMap((e) => e.assignments)
    .filter((a) => a.status === 'ACTIVE' && a.phase !== 'ENDED');
  const canAddGeneral = perms.hasOrg('assignments.manage') && person.status === 'ACTIVE';
  const canAddAssignment =
    perms.hasUnit('assignments.manage') && person.status === 'ACTIVE' && assignable.length > 0;

  const done = (message: string, tone: 'success' | 'warning' = 'success') => {
    setDialog(null);
    data.reload();
    onChanged(message, tone);
  };

  return (
    <Card>
      <CardHeader
        title="Supervisors"
        description="Who supervises this person, generally or for one assignment, and whom they supervise."
      />
      <CardBody className="space-y-5">
        {canAddGeneral || canAddAssignment ? (
          <div className="flex flex-wrap gap-2">
            {canAddAssignment ? (
              <Button
                variant="secondary"
                icon={<UserPlus aria-hidden className="size-4" />}
                onClick={() => setDialog({ kind: 'create', mode: 'assignment' })}
              >
                Add assignment supervisor
              </Button>
            ) : null}
            {canAddGeneral ? (
              <Button
                variant="secondary"
                icon={<UserPlus aria-hidden className="size-4" />}
                onClick={() => setDialog({ kind: 'create', mode: 'person' })}
              >
                Add general supervisor
              </Button>
            ) : null}
          </div>
        ) : null}
        <p className="flex items-start gap-2 text-sm text-ink-muted">
          <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
          Supervision records a working relationship. It gives no access to HRMS: access comes only
          from role grants.
        </p>
        {allowCancelled ? (
          <label className="flex min-h-11 items-center gap-3 text-sm text-ink">
            <input
              type="checkbox"
              className="size-5 accent-brand-600"
              checked={showCancelled}
              onChange={(e) => setShowCancelled(e.target.checked)}
            />
            Show cancelled relationships
          </label>
        ) : null}
        {data.error ? (
          <div className="space-y-3">
            <ApiErrorAlert error={data.error} title="Supervisors could not be loaded" />
            <Button variant="secondary" onClick={data.reload}>
              Try again
            </Button>
          </div>
        ) : !data.data ? (
          <Spinner label="Loading supervisors" />
        ) : (
          <SupervisionLists
            data={data.data}
            onEnd={(r) => setDialog({ kind: 'end', relationship: r })}
            onCancel={(r) => setDialog({ kind: 'cancel', relationship: r })}
          />
        )}
      </CardBody>
      {dialog?.kind === 'create' ? (
        <CreateSupervisionDialog
          mode={dialog.mode}
          person={person}
          assignments={assignable}
          onClose={() => setDialog(null)}
          onCreated={done}
        />
      ) : null}
      {dialog?.kind === 'end' ? (
        <EndRelationshipDialog
          what="supervision"
          id={dialog.relationship.id}
          version={dialog.relationship.version}
          startDate={dialog.relationship.startDate}
          endDate={dialog.relationship.endDate}
          subject={`${dialog.relationship.supervisor.displayName} supervising ${dialog.relationship.supervisee.displayName}`}
          onClose={() => setDialog(null)}
          onDone={() => done('Supervision ended.')}
          onReload={() => {
            setDialog(null);
            data.reload();
          }}
        />
      ) : null}
      {dialog?.kind === 'cancel' ? (
        <CancelRelationshipDialog
          what="supervision"
          id={dialog.relationship.id}
          version={dialog.relationship.version}
          subject={`${dialog.relationship.supervisor.displayName} supervising ${dialog.relationship.supervisee.displayName}`}
          onClose={() => setDialog(null)}
          onDone={() => done('Supervision cancelled.')}
          onReload={() => {
            setDialog(null);
            data.reload();
          }}
        />
      ) : null}
    </Card>
  );
}

function SupervisionLists({
  data,
  onEnd,
  onCancel,
}: {
  data: PersonSupervisionResponse;
  onEnd: (r: SupervisionRelationship) => void;
  onCancel: (r: SupervisionRelationship) => void;
}) {
  const general = sortRelationships(data.asSupervisee.general);
  const groups = groupByAssignment(data.asSupervisee.assignments);
  const supervises = sortRelationships(data.asSupervisor);
  const nothing = general.length === 0 && groups.length === 0 && supervises.length === 0;
  if (nothing) {
    return (
      <EmptyState title="No supervision you can see">
        No supervision relationship involving this person is visible with your access.
      </EmptyState>
    );
  }
  return (
    <div className="space-y-5">
      <section aria-labelledby="sup-general" className="space-y-2">
        <h3 id="sup-general" className="text-sm font-semibold text-ink">
          General supervisors
        </h3>
        {general.length === 0 ? (
          <p className="text-sm text-ink-muted">None.</p>
        ) : (
          <RelationshipList items={general} show="supervisor" onEnd={onEnd} onCancel={onCancel} />
        )}
      </section>
      <section aria-labelledby="sup-assignment" className="space-y-2">
        <h3 id="sup-assignment" className="text-sm font-semibold text-ink">
          Assignment supervisors
        </h3>
        {groups.length === 0 ? (
          <p className="text-sm text-ink-muted">None.</p>
        ) : (
          groups.map((g) => (
            <div key={g.assignmentId} className="space-y-1.5">
              <p className="text-xs font-medium tracking-wide text-ink-subtle uppercase">
                {g.label}
              </p>
              <RelationshipList
                items={g.relationships}
                show="supervisor"
                onEnd={onEnd}
                onCancel={onCancel}
              />
            </div>
          ))
        )}
      </section>
      {supervises.length > 0 ? (
        <section aria-labelledby="sup-supervises" className="space-y-2">
          <h3 id="sup-supervises" className="text-sm font-semibold text-ink">
            Supervises
          </h3>
          <RelationshipList
            items={supervises}
            show="supervisee"
            onEnd={onEnd}
            onCancel={onCancel}
          />
        </section>
      ) : null}
    </div>
  );
}

function RelationshipList({
  items,
  show,
  onEnd,
  onCancel,
}: {
  items: readonly SupervisionRelationship[];
  show: 'supervisor' | 'supervisee';
  onEnd: (r: SupervisionRelationship) => void;
  onCancel: (r: SupervisionRelationship) => void;
}) {
  const { perms } = useSession();
  return (
    <ul className="divide-y divide-line rounded-control border border-line">
      {items.map((r) => {
        const other = show === 'supervisor' ? r.supervisor : r.supervisee;
        const actions = relationshipActions(r, perms);
        const kind = SUPERVISION_KIND[r.kind];
        return (
          <li
            key={r.id}
            className="flex flex-col gap-2 px-3 py-3 transition-colors sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0 space-y-1">
              <p className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/workforce/people/${other.personId}`}
                  className="font-medium break-words text-brand-700 hover:underline"
                >
                  {other.displayName}
                </Link>
                <StatusBadge tone={kind?.tone}>{kind?.label ?? r.kind}</StatusBadge>
                <PhaseBadge phase={r.phase} status={r.status} />
              </p>
              <p className="text-sm text-ink-muted">
                {formatPeriod(r.startDate, r.endDate)}
                {show === 'supervisee' && r.assignment
                  ? ` · ${r.assignment.program.name} · ${r.assignment.position.title}`
                  : show === 'supervisee'
                    ? ' · General'
                    : ''}
              </p>
            </div>
            {actions.end || actions.cancel ? (
              <div className="flex shrink-0 gap-2">
                {actions.end ? (
                  <Button
                    variant="secondary"
                    onClick={() => onEnd(r)}
                    aria-label={`End supervision ${actionTarget(r, show)}`}
                  >
                    End
                  </Button>
                ) : null}
                {actions.cancel ? (
                  <Button
                    variant="ghost"
                    onClick={() => onCancel(r)}
                    aria-label={`Cancel supervision ${actionTarget(r, show)}`}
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
  );
}

/** Distinct accessible names for row actions (review L1). */
function actionTarget(r: SupervisionRelationship, show: 'supervisor' | 'supervisee'): string {
  if (show === 'supervisor') return `by ${r.supervisor.displayName}`;
  return `of ${r.supervisee.displayName}${
    r.assignment ? ` (${r.assignment.program.name} · ${r.assignment.position.title})` : ''
  }`;
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

type AssignmentChoice = PersonDetail['engagements'][number]['assignments'][number];

/**
 * Add a general supervisor (organisation-wide `assignments.manage`, reason required) or an
 * assignment supervisor (program-scoped authority suffices, reason optional). The API checks
 * eligibility (P33), self-supervision, cycles and overlapping PRIMARY relationships (P41) and
 * explains any refusal; a cross-program mutual supervision is allowed with a warning.
 */
function CreateSupervisionDialog({
  mode,
  person,
  assignments,
  onClose,
  onCreated,
}: {
  mode: 'person' | 'assignment';
  person: PersonDetail;
  assignments: readonly AssignmentChoice[];
  onClose: () => void;
  onCreated: (message: string, tone?: 'success' | 'warning') => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const { busy, error, run } = useAction();
  const today = todayInToronto();
  const [assignmentId, setAssignmentId] = useState(assignments[0]?.id ?? '');
  // Review H1: only assignment supervision is bounded by an assignment's dates.
  const assignment =
    mode === 'assignment' ? assignments.find((a) => a.id === assignmentId) : undefined;
  const [supervisor, setSupervisor] = useState<PickedPerson | null>(null);
  const [kind, setKind] = useState<SupervisionKind>('PRIMARY');
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (mode === 'assignment' && !assignment) found.assignment = 'Choose an assignment.';
    if (!supervisor) found.supervisorPersonId = 'Choose the supervisor.';
    if (!isCalendarDate(startDate)) found.startDate = 'Enter the first day.';
    else if (assignment && startDate < assignment.startDate)
      found.startDate = 'The supervision cannot start before the assignment.';
    if (endDate && !isCalendarDate(endDate)) found.endDate = 'Enter a valid last day.';
    else if (endDate && endDate < startDate)
      found.endDate = 'The last day must not be before the start.';
    else if (assignment?.endDate && (!endDate || endDate > assignment.endDate))
      found.endDate = `The assignment ends on ${assignment.endDate}: end the supervision on or before that day.`;
    if (mode === 'person' && !reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0 || !supervisor) return;
    const body = {
      supervisorPersonId: supervisor.id,
      kind,
      startDate,
      ...(endDate ? { endDate } : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    };
    const path =
      mode === 'person'
        ? `/people/${person.id}/supervision`
        : `/assignments/${assignment?.id ?? ''}/supervision`;
    void run(async () => {
      const res = await apiRequest(path, {
        method: 'POST',
        csrfToken,
        schema: supervisionCreateResponseSchema,
        body,
        idempotencyKey: operation.keyFor({ path, body }),
      });
      operation.reset();
      const warnings = res.data.warnings.map((w) => SUPERVISION_WARNING[w] ?? w);
      onCreated(
        warnings.length > 0
          ? `Supervisor added. ${warnings.join(' ')}`
          : `${res.data.supervision.supervisor.displayName} added as ${
              SUPERVISION_KIND[kind]?.label.toLowerCase() ?? kind
            } supervisor.`,
        warnings.length > 0 ? 'warning' : 'success',
      );
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['supervisorPersonId', 'startDate', 'endDate', 'reason', 'kind']),
    ...local,
  };
  return (
    <FormDialog
      open
      size="lg"
      title={mode === 'person' ? 'Add a general supervisor' : 'Add an assignment supervisor'}
      description={
        mode === 'person'
          ? `A general supervisor oversees all of ${person.displayName}’s work. Supervision gives no access to HRMS.`
          : `The supervisor oversees one of ${person.displayName}’s assignments. Supervision gives no access to HRMS.`
      }
      submitLabel="Add supervisor"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      {mode === 'assignment' ? (
        <Select
          label="Assignment (required)"
          value={assignmentId}
          error={errors.assignment ?? null}
          onChange={(e) => setAssignmentId(e.target.value)}
          options={assignments.map((a) => ({
            value: a.id,
            label: `${a.program.name} · ${a.position.title} (${formatPeriod(a.startDate, a.endDate)})`,
          }))}
        />
      ) : null}
      <PersonPicker
        label="Supervisor (required)"
        value={supervisor}
        onChange={setSupervisor}
        exclude={[person.id]}
        error={errors.supervisorPersonId ?? null}
        hint="The supervisor must be active with current work. Only people you can see are listed."
      />
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">Kind</legend>
        <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
          {(['PRIMARY', 'SECONDARY'] as const).map((k) => (
            <label key={k} className="flex min-h-11 items-center gap-3 text-sm text-ink">
              <input
                type="radio"
                name="supervision-kind"
                className="size-5 accent-brand-600"
                checked={kind === k}
                onChange={() => setKind(k)}
              />
              {SUPERVISION_KIND[k]?.label}
            </label>
          ))}
        </div>
        <p className="text-xs text-ink-subtle">
          At most one primary supervisor at a time; secondary supervisors are unlimited.
        </p>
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
        label={mode === 'person' ? 'Reason (required)' : 'Reason (optional)'}
        hint="Recorded in the history and the audit log."
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

/**
 * End a supervision relationship or an oversight designation: the inclusive last day can only
 * bring the end forward. On a stale version the dialog offers to load the latest record.
 */
export function EndRelationshipDialog({
  what,
  id,
  version,
  startDate,
  endDate,
  subject,
  onClose,
  onDone,
  onReload,
}: {
  what: 'supervision' | 'oversight';
  id: string;
  version: number;
  startDate: string;
  endDate: string | null;
  subject: string;
  onClose: () => void;
  onDone: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const today = todayInToronto();
  const [last, setLast] = useState(
    endDate && endDate < today ? endDate : today < startDate ? startDate : today,
  );
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!isCalendarDate(last)) found.endDate = 'Enter the last day.';
    else if (last < startDate)
      found.endDate =
        'The last day must not be before the start. To remove a record entered in error, cancel it instead.';
    else if (endDate && last > endDate)
      found.endDate = 'Ending can only bring the last day forward.';
    if (!reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      await apiRequest(what === 'supervision' ? `/supervision/${id}/end` : `/oversight/${id}/end`, {
        method: 'POST',
        csrfToken,
        schema: what === 'supervision' ? supervisionRelationshipSchema : programOversightSchema,
        body: { version, endDate: last, reason: reason.trim() },
      });
      onDone();
    });
  }

  const errors = { ...fieldErrorsOf(error, ['endDate', 'reason']), ...local };
  return (
    <FormDialog
      open
      title={what === 'supervision' ? 'End supervision' : 'End designation'}
      description={`${subject}. Ending keeps the record in the history.`}
      submitLabel="End"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Field
        label="Last day (required)"
        type="date"
        value={last}
        error={errors.endDate ?? null}
        onChange={(e) => setLast(e.target.value)}
      />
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

/** Cancel a relationship or designation entered in error (kept, marked cancelled). */
export function CancelRelationshipDialog({
  what,
  id,
  version,
  subject,
  onClose,
  onDone,
  onReload,
}: {
  what: 'supervision' | 'oversight';
  id: string;
  version: number;
  subject: string;
  onClose: () => void;
  onDone: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<string | null>(null);

  function submit() {
    if (!reason.trim()) {
      setLocal('Enter a reason.');
      return;
    }
    setLocal(null);
    void run(async () => {
      await apiRequest(
        what === 'supervision' ? `/supervision/${id}/cancel` : `/oversight/${id}/cancel`,
        {
          method: 'POST',
          csrfToken,
          schema: what === 'supervision' ? supervisionRelationshipSchema : programOversightSchema,
          body: { version, reason: reason.trim() },
        },
      );
      onDone();
    });
  }

  return (
    <FormDialog
      open
      title={what === 'supervision' ? 'Cancel supervision' : 'Cancel designation'}
      description={`${subject}. Cancel only a record entered in error; it is kept and marked cancelled. To record a relationship that finished, end it instead.`}
      submitLabel="Cancel record"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={1000}
        error={local ?? fieldErrorsOf(error, ['reason']).reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}
