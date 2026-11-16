'use client';

import {
  type Assignment,
  type AssignmentCandidate,
  assignmentEndResponseSchema,
  assignmentSchema,
  ASSIGNMENT_KINDS,
  EMPLOYMENT_CATEGORIES,
  END_REASON_CATEGORIES,
  type Engagement,
  type EngagementCandidate,
  engagementEndResponseSchema,
  engagementSchema,
  ENGAGEMENT_KINDS,
  type EngagementKind,
  PAID_ENGAGEMENT_KINDS,
} from '@iok/contracts';
import { useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest, type DuplicateProblem } from '@/lib/api-client';
import { todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import {
  ASSIGNMENT_KIND,
  EMPLOYMENT_CATEGORY,
  END_REASON_CATEGORY,
  ENGAGEMENT_KIND,
} from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { fieldErrorsOf, formatPeriod, isCalendarDate } from '@/lib/workforce';
import {
  type ImpactTarget,
  ScheduleImpactPanel,
  useScheduleImpact,
} from '@/components/scheduling/schedule-impact';
import { optionsOf, useOrganizationReference } from './reference';
import { DateNote, FormDialog, PhaseBadge, useAction } from './ui';

const isPaid = (kind: string) => (PAID_ENGAGEMENT_KINDS as readonly string[]).includes(kind);

function dateErrors(start: string, end: string, startRequired = true): Record<string, string> {
  const found: Record<string, string> = {};
  if (startRequired && !isCalendarDate(start)) found.startDate = 'Enter a valid start date.';
  if (end && !isCalendarDate(end)) found.endDate = 'Enter a valid end date, or leave it empty.';
  if (!found.startDate && !found.endDate && end && start && end < start) {
    found.endDate = 'The end date must not be before the start date.';
  }
  return found;
}

/**
 * The confirmation step after `409 POSSIBLE_DUPLICATE`: the candidates the API returned (the
 * same Person's own records), why it matters, and a fresh justification. Overlap is never an
 * error in itself (P15); the justification is recorded and audited.
 */
function OverlapNotice({
  duplicate,
  label,
  justification,
  error,
  onJustification,
}: {
  duplicate: DuplicateProblem;
  label: string;
  justification: string;
  error: string | null;
  onJustification: (value: string) => void;
}) {
  const isEngagement = duplicate.subject === 'engagement';
  return (
    <Alert
      tone="warning"
      title={
        isEngagement
          ? 'This overlaps another engagement of the same kind'
          : 'This duplicates another assignment'
      }
    >
      <div className="space-y-3">
        <p>
          {isEngagement
            ? 'Overlapping engagements are allowed when both are genuine (for example two contracts during a handover). Confirm with a justification, or change the dates.'
            : 'The same position, program and kind already overlaps these dates in this engagement. Confirm with a justification if both are genuine, or change the details.'}
        </p>
        <ul className="space-y-1 text-sm" aria-label="Overlapping records">
          {duplicate.candidates.map((c) => {
            const candidate = c as EngagementCandidate | AssignmentCandidate;
            return (
              <li key={candidate.id} className="flex flex-wrap items-center gap-2">
                {'kind' in candidate ? (
                  <span className="font-medium">{ENGAGEMENT_KIND[candidate.kind]?.label}</span>
                ) : null}
                <span>{formatPeriod(candidate.startDate, candidate.endDate)}</span>
                <PhaseBadge phase={candidate.phase} />
              </li>
            );
          })}
        </ul>
        <TextArea
          label={`${label} (required)`}
          hint="Recorded with the change and in the audit log. A new justification is needed for each change."
          value={justification}
          maxLength={1000}
          error={error}
          onChange={(e) => onJustification(e.target.value)}
        />
      </div>
    </Alert>
  );
}

// ---------------------------------------------------------------------------
// Engagements
// ---------------------------------------------------------------------------

/** Add an engagement (`POST /people/:id/engagements`) or correct one (`PATCH`). */
export function EngagementDialog({
  personId,
  engagement,
  onClose,
  onSaved,
  onReload,
}: {
  personId: string;
  /** Present: a correction of this engagement. */
  engagement?: Engagement;
  onClose: () => void;
  onSaved: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const { busy, error, run, setError } = useAction();
  const editing = engagement !== undefined;
  const [kind, setKind] = useState<EngagementKind | ''>(engagement?.kind ?? '');
  const [category, setCategory] = useState<string>(engagement?.employmentCategory ?? '');
  const [startDate, setStartDate] = useState(engagement?.startDate ?? todayInToronto());
  const [endDate, setEndDate] = useState(engagement?.endDate ?? '');
  const [reason, setReason] = useState('');
  const [duplicate, setDuplicate] = useState<DuplicateProblem | null>(null);
  const [justification, setJustification] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  const touch = () => {
    setDuplicate(null);
    setJustification('');
  };

  function submit() {
    const found: Record<string, string> = dateErrors(startDate, endDate);
    if (!kind) found.kind = 'Choose the kind of engagement.';
    if (editing && !reason.trim()) found.reason = 'Enter a reason for the correction.';
    if (duplicate && !justification.trim()) found.justification = 'Enter a justification.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const withJustification = duplicate ? { concurrentJustification: justification.trim() } : {};
    void run(async () => {
      try {
        if (editing) {
          const body: Record<string, unknown> = {
            version: engagement.version,
            reason: reason.trim(),
          };
          if (startDate !== engagement.startDate) body.startDate = startDate;
          if ((endDate || null) !== engagement.endDate) body.endDate = endDate || null;
          if ((category || null) !== engagement.employmentCategory && isPaid(engagement.kind)) {
            body.employmentCategory = category || null;
          }
          if (Object.keys(body).length === 2) {
            setLocal({ startDate: 'Change at least one value.' });
            return;
          }
          await apiRequest(`/engagements/${engagement.id}`, {
            method: 'PATCH',
            csrfToken,
            schema: engagementSchema,
            body: { ...body, ...withJustification },
          });
          onSaved('Engagement corrected.');
        } else {
          // Paid kinds use the sole legal employer by default (A20); volunteers have none.
          const body = {
            kind,
            startDate,
            ...(endDate ? { endDate } : {}),
            ...(isPaid(kind) && category ? { employmentCategory: category } : {}),
            ...withJustification,
          };
          await apiRequest(`/people/${personId}/engagements`, {
            method: 'POST',
            csrfToken,
            schema: engagementSchema,
            body,
            idempotencyKey: operation.keyFor(body),
          });
          operation.reset();
          onSaved(`${ENGAGEMENT_KIND[kind]?.label ?? 'Engagement'} added.`);
        }
      } catch (err) {
        const dup = (err as { duplicate?: DuplicateProblem | null }).duplicate;
        if (dup) {
          setDuplicate(dup);
          setError(null);
          return;
        }
        throw err;
      }
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['kind', 'employmentCategory', 'startDate', 'endDate', 'reason']),
    ...local,
  };
  return (
    <FormDialog
      open
      title={editing ? 'Correct engagement' : 'Add engagement'}
      description={
        editing
          ? 'Fix dates or the category when they were recorded wrongly. To finish an engagement, end it instead.'
          : 'A person may hold several engagements at once, paid and volunteer alike.'
      }
      submitLabel={duplicate ? 'Confirm and save' : editing ? 'Save correction' : 'Add engagement'}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
      notice={
        duplicate ? (
          <OverlapNotice
            duplicate={duplicate}
            label="Concurrent engagement justification"
            justification={justification}
            error={errors.justification ?? null}
            onJustification={setJustification}
          />
        ) : null
      }
    >
      {editing ? (
        <p className="text-sm text-ink-muted">
          Kind:{' '}
          <span className="font-medium text-ink">{ENGAGEMENT_KIND[engagement.kind]?.label}</span>
          {engagement.legalEmployer ? ` · ${engagement.legalEmployer.legalName}` : ''}
        </p>
      ) : (
        <Select
          label="Kind (required)"
          value={kind}
          error={errors.kind ?? null}
          onChange={(e) => {
            setKind(e.target.value as EngagementKind | '');
            if (!isPaid(e.target.value)) setCategory('');
            touch();
          }}
          options={[
            { value: '', label: 'Choose a kind' },
            ...ENGAGEMENT_KINDS.map((k) => ({ value: k, label: ENGAGEMENT_KIND[k]?.label ?? k })),
          ]}
          hint={kind ? ENGAGEMENT_KIND[kind]?.description : undefined}
        />
      )}
      {(editing ? isPaid(engagement.kind) : isPaid(kind)) ? (
        <Select
          label="Employment category (optional)"
          hint="Descriptive only."
          value={category}
          error={errors.employmentCategory ?? null}
          onChange={(e) => setCategory(e.target.value)}
          options={[
            { value: '', label: 'Not recorded' },
            ...EMPLOYMENT_CATEGORIES.map((c) => ({ value: c, label: EMPLOYMENT_CATEGORY[c] ?? c })),
          ]}
        />
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Start date (required)"
          type="date"
          value={startDate}
          error={errors.startDate ?? null}
          onChange={(e) => {
            setStartDate(e.target.value);
            touch();
          }}
        />
        <Field
          label="End date (optional)"
          type="date"
          value={endDate}
          error={errors.endDate ?? null}
          onChange={(e) => {
            setEndDate(e.target.value);
            touch();
          }}
        />
      </div>
      <DateNote />
      {editing ? (
        <TextArea
          label="Reason for the correction (required)"
          value={reason}
          maxLength={1000}
          error={errors.reason ?? null}
          onChange={(e) => setReason(e.target.value)}
        />
      ) : null}
    </FormDialog>
  );
}

/** End an engagement or an assignment: last day (inclusive), category and reason. */
export function EndDialog({
  record,
  subject,
  onClose,
  onEnded,
  onReload,
}: {
  record: Engagement | Assignment;
  subject: 'engagement' | 'assignment';
  onClose: () => void;
  onEnded: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const operation = useIdempotentOperation();
  const [endDate, setEndDate] = useState(record.endDate ?? todayInToronto());
  const [category, setCategory] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  // Batch 3.7 (brief §7): the assignments this end shortens, for the impact preview.
  const targets = useMemo<ImpactTarget[]>(() => {
    const ending =
      subject === 'assignment'
        ? [record as Assignment]
        : (record as Engagement).assignments.filter(
            (a) => a.status !== 'CANCELLED' && (a.endDate === null || a.endDate > endDate),
          );
    return ending.map((a) => ({
      assignmentId: a.id,
      label: `${a.program.name} · ${a.position.title}`,
      change: 'END' as const,
      date: endDate,
    }));
  }, [record, subject, endDate]);
  const impact = useScheduleImpact(targets);

  function submit() {
    const found: Record<string, string> = {};
    if (!isCalendarDate(endDate)) found.endDate = 'Enter the last day.';
    else if (endDate < record.startDate)
      found.endDate = 'The last day must not be before the start.';
    if (!category) found.endReasonCategory = 'Choose why it ends.';
    if (!reason.trim()) found.reason = 'Enter a reason.';
    const built = impact.build();
    if (built && 'missing' in built) found.impact = built.missing;
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const body = {
      version: record.version,
      endDate,
      endReasonCategory: category,
      reason: reason.trim(),
      ...(built && 'resolution' in built ? { scheduleResolution: built.resolution } : {}),
    };
    const idempotencyKey = built ? operation.keyFor(body) : undefined;
    void run(async () => {
      try {
        await sendEnd();
      } catch (e) {
        if (impact.handle(e)) return;
        throw e;
      }
    });
    async function sendEnd() {
      if (subject === 'engagement') {
        const res = await apiRequest(`/engagements/${record.id}/end`, {
          method: 'POST',
          csrfToken,
          schema: engagementEndResponseSchema,
          body,
          idempotencyKey,
        });
        const n = res.data.endedAssignmentIds.length;
        onEnded(
          n > 0
            ? `Engagement ended. ${n} assignment${n === 1 ? '' : 's'} ended on the same day.`
            : 'Engagement ended.',
        );
      } else {
        await apiRequest(`/assignments/${record.id}/end`, {
          method: 'POST',
          csrfToken,
          schema: assignmentEndResponseSchema,
          body,
          idempotencyKey,
        });
        onEnded(
          built
            ? 'Assignment ended. Affected duties were resolved and published; see the Publication Centre history.'
            : 'Assignment ended.',
        );
      }
    }
  }

  const errors = { ...fieldErrorsOf(error, ['endDate', 'endReasonCategory', 'reason']), ...local };
  return (
    <FormDialog
      open
      title={subject === 'engagement' ? 'End engagement' : 'End assignment'}
      description={
        subject === 'engagement'
          ? 'Ending is for work that finished. Assignments still running on the last day end with it. An assignment that starts later must be corrected or cancelled first; nothing is cancelled automatically.'
          : 'Ending is for work that finished. The assignment stays in the history.'
      }
      submitLabel={impact.active ? 'End and resolve duties' : 'End'}
      tone="danger"
      busy={busy}
      error={error}
      size={impact.active || impact.blocked ? 'lg' : undefined}
      cancelLabel={impact.active ? 'Back' : 'Cancel'}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Field
        label="Last day (required)"
        type="date"
        value={endDate}
        error={errors.endDate ?? null}
        onChange={(e) => setEndDate(e.target.value)}
      />
      <DateNote />
      <Select
        label="Why it ends (required)"
        value={category}
        error={errors.endReasonCategory ?? null}
        onChange={(e) => setCategory(e.target.value)}
        options={[
          { value: '', label: 'Choose a reason' },
          ...END_REASON_CATEGORIES.map((c) => ({ value: c, label: END_REASON_CATEGORY[c] ?? c })),
        ]}
      />
      <TextArea
        label="Reason (required)"
        hint="Recorded in the history and the audit log."
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
      <ScheduleImpactPanel
        impact={impact}
        exclude={targets.map((t) => t.assignmentId)}
        error={errors.impact ?? null}
      />
    </FormDialog>
  );
}

/** Cancel (entered in error). Distinct from ending: the record never applied. */
export function CancelDialog({
  record,
  subject,
  onClose,
  onCancelled,
  onReload,
}: {
  record: Engagement | Assignment;
  subject: 'engagement' | 'assignment';
  onClose: () => void;
  onCancelled: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const operation = useIdempotentOperation();
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<string | null>(null);
  const [impactError, setImpactError] = useState<string | null>(null);
  const targets = useMemo<ImpactTarget[]>(
    () =>
      (subject === 'assignment'
        ? [record as Assignment]
        : (record as Engagement).assignments.filter((a) => a.status !== 'CANCELLED')
      ).map((a) => ({
        assignmentId: a.id,
        label: `${a.program.name} · ${a.position.title}`,
        change: 'CANCEL' as const,
      })),
    [record, subject],
  );
  const impact = useScheduleImpact(targets);

  function submit() {
    if (!reason.trim()) {
      setLocal('Enter a reason.');
      return;
    }
    setLocal(null);
    const built = impact.build();
    if (built && 'missing' in built) {
      setImpactError(built.missing);
      return;
    }
    setImpactError(null);
    const body = {
      version: record.version,
      reason: reason.trim(),
      ...(built && 'resolution' in built ? { scheduleResolution: built.resolution } : {}),
    };
    void run(async () => {
      try {
        await apiRequest(
          `/${subject === 'engagement' ? 'engagements' : 'assignments'}/${record.id}/cancel`,
          {
            method: 'POST',
            csrfToken,
            schema: subject === 'engagement' ? engagementSchema : assignmentSchema,
            body,
            idempotencyKey: built ? operation.keyFor(body) : undefined,
          },
        );
      } catch (e) {
        if (impact.handle(e)) return;
        throw e;
      }
      onCancelled(subject === 'engagement' ? 'Engagement cancelled.' : 'Assignment cancelled.');
    });
  }

  return (
    <FormDialog
      open
      title={subject === 'engagement' ? 'Cancel engagement' : 'Cancel assignment'}
      description={
        subject === 'engagement'
          ? 'Cancel only a record entered in error. It is kept, marked cancelled, and its upcoming assignments are cancelled too. An engagement with an assignment that has already started cannot be cancelled: end it instead.'
          : 'Cancel only a record entered in error. It is kept, marked cancelled. To record work that finished, end it instead.'
      }
      submitLabel={impact.active ? 'Cancel record and resolve duties' : 'Cancel record'}
      tone="danger"
      busy={busy}
      error={error}
      size={impact.active || impact.blocked ? 'lg' : undefined}
      cancelLabel={impact.active ? 'Back' : 'Cancel'}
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
      <ScheduleImpactPanel
        impact={impact}
        exclude={targets.map((t) => t.assignmentId)}
        error={impactError}
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Assignments
// ---------------------------------------------------------------------------

/**
 * Add an assignment to an engagement, or correct one (a program change is a transfer, which
 * the API allows only with authority over both programs). Programs, positions and locations
 * come from the active organization reference lists; nothing is hard-coded.
 */
export function AssignmentDialog({
  engagement,
  assignment,
  onClose,
  onSaved,
  onReload,
}: {
  engagement: Engagement;
  assignment?: Assignment;
  onClose: () => void;
  onSaved: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const reference = useOrganizationReference();
  const { busy, error, run, setError } = useAction();
  const editing = assignment !== undefined;
  const [kind, setKind] = useState<string>(assignment?.kind ?? 'REGULAR');
  const [programId, setProgramId] = useState(assignment?.program.id ?? '');
  const [positionId, setPositionId] = useState(assignment?.position.id ?? '');
  const [workLocationId, setWorkLocationId] = useState(assignment?.workLocation?.id ?? '');
  const [startDate, setStartDate] = useState(
    assignment?.startDate ??
      (engagement.startDate > todayInToronto() ? engagement.startDate : todayInToronto()),
  );
  const [endDate, setEndDate] = useState(assignment?.endDate ?? '');
  const [reason, setReason] = useState('');
  const [duplicate, setDuplicate] = useState<DuplicateProblem | null>(null);
  const [justification, setJustification] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const touch = () => {
    setDuplicate(null);
    setJustification('');
  };
  const transfer = editing && programId !== assignment.program.id;
  // Batch 3.7 (brief §7): the schedule changes a correction can cause (start later, end earlier,
  // a program transfer), previewed when the API reports `409 SCHEDULE_IMPACT`.
  const targets = useMemo<ImpactTarget[]>(() => {
    if (!editing) return [];
    const out: ImpactTarget[] = [];
    const label = `${assignment.program.name} · ${assignment.position.title}`;
    if (programId && programId !== assignment.program.id) {
      out.push({ assignmentId: assignment.id, label, change: 'TRANSFER', toProgramId: programId });
    }
    if (isCalendarDate(startDate) && startDate > assignment.startDate) {
      out.push({ assignmentId: assignment.id, label, change: 'START_LATER', date: startDate });
    }
    if (isCalendarDate(endDate) && (assignment.endDate === null || endDate < assignment.endDate)) {
      out.push({ assignmentId: assignment.id, label, change: 'END', date: endDate });
    }
    return out;
  }, [editing, assignment, programId, startDate, endDate]);
  const impact = useScheduleImpact(targets);

  // Keep a current (possibly now inactive) value selectable when correcting.
  const withCurrent = (
    items: readonly { id: string; name: string }[] | undefined,
    current: { id: string; name: string } | null | undefined,
  ) =>
    current && !(items ?? []).some((i) => i.id === current.id)
      ? [...(items ?? []), current]
      : items;

  function submit() {
    const found: Record<string, string> = dateErrors(startDate, endDate);
    if (!programId) found.programId = 'Choose a program.';
    if (!positionId) found.positionId = 'Choose a position.';
    if (editing && !reason.trim()) found.reason = 'Enter a reason.';
    if (duplicate && !justification.trim()) found.justification = 'Enter a justification.';
    const built = editing ? impact.build() : null;
    if (built && 'missing' in built) found.impact = built.missing;
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const withJustification = duplicate ? { duplicateJustification: justification.trim() } : {};
    const withResolution =
      built && 'resolution' in built ? { scheduleResolution: built.resolution } : {};
    void run(async () => {
      try {
        if (editing) {
          const body: Record<string, unknown> = {
            version: assignment.version,
            reason: reason.trim(),
          };
          if (kind !== assignment.kind) body.kind = kind;
          if (programId !== assignment.program.id) body.programId = programId;
          if (positionId !== assignment.position.id) body.positionId = positionId;
          if ((workLocationId || null) !== (assignment.workLocation?.id ?? null)) {
            body.workLocationId = workLocationId || null;
          }
          if (startDate !== assignment.startDate) body.startDate = startDate;
          if ((endDate || null) !== assignment.endDate) body.endDate = endDate || null;
          if (Object.keys(body).length === 2) {
            setLocal({ positionId: 'Change at least one value.' });
            return;
          }
          const patch = { ...body, ...withJustification, ...withResolution };
          await apiRequest(`/assignments/${assignment.id}`, {
            method: 'PATCH',
            csrfToken,
            schema: assignmentSchema,
            body: patch,
            idempotencyKey: built ? operation.keyFor(patch) : undefined,
          });
          onSaved(transfer ? 'Assignment transferred.' : 'Assignment corrected.');
        } else {
          const body = {
            kind,
            programId,
            positionId,
            ...(workLocationId ? { workLocationId } : {}),
            startDate,
            ...(endDate ? { endDate } : {}),
            ...withJustification,
          };
          await apiRequest(`/engagements/${engagement.id}/assignments`, {
            method: 'POST',
            csrfToken,
            schema: assignmentSchema,
            body,
            idempotencyKey: operation.keyFor(body),
          });
          operation.reset();
          onSaved('Assignment added.');
        }
      } catch (err) {
        if (editing && impact.handle(err)) return;
        const dup = (err as { duplicate?: DuplicateProblem | null }).duplicate;
        if (dup) {
          setDuplicate(dup);
          setError(null);
          return;
        }
        throw err;
      }
    });
  }

  const errors = {
    ...fieldErrorsOf(error, [
      'kind',
      'programId',
      'positionId',
      'workLocationId',
      'startDate',
      'endDate',
      'reason',
    ]),
    ...local,
  };
  return (
    <FormDialog
      open
      size="lg"
      title={editing ? 'Correct or transfer assignment' : 'Add assignment'}
      description={`Within the ${ENGAGEMENT_KIND[engagement.kind]?.label.toLowerCase() ?? ''} engagement (${formatPeriod(engagement.startDate, engagement.endDate)}). Dates must fall within it.`}
      submitLabel={duplicate ? 'Confirm and save' : editing ? 'Save' : 'Add assignment'}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
      notice={
        <>
          {!reference.available ? (
            <Alert tone="warning">
              Choosing a program, position or location needs access to the organization structure.
            </Alert>
          ) : null}
          {duplicate ? (
            <OverlapNotice
              duplicate={duplicate}
              label="Duplicate assignment justification"
              justification={justification}
              error={errors.justification ?? null}
              onJustification={setJustification}
            />
          ) : null}
          {transfer ? (
            <Alert tone="info">
              Changing the program transfers the assignment. It needs authority over both programs.
            </Alert>
          ) : null}
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          label="Program (required)"
          value={programId}
          error={errors.programId ?? null}
          onChange={(e) => {
            setProgramId(e.target.value);
            touch();
          }}
          options={optionsOf(
            withCurrent(reference.data?.programs, assignment?.program),
            'Choose a program',
          )}
        />
        <Select
          label="Position (required)"
          value={positionId}
          error={errors.positionId ?? null}
          onChange={(e) => {
            setPositionId(e.target.value);
            touch();
          }}
          options={optionsOf(
            withCurrent(
              reference.data?.positions,
              assignment ? { id: assignment.position.id, name: assignment.position.title } : null,
            ),
            'Choose a position',
          )}
        />
        <Select
          label="Work location (optional)"
          value={workLocationId}
          error={errors.workLocationId ?? null}
          onChange={(e) => setWorkLocationId(e.target.value)}
          options={optionsOf(
            withCurrent(reference.data?.workLocations, assignment?.workLocation),
            'No specific location',
          )}
        />
        <Select
          label="Assignment kind (required)"
          value={kind}
          error={errors.kind ?? null}
          hint={ASSIGNMENT_KIND[kind]?.description}
          onChange={(e) => {
            setKind(e.target.value);
            touch();
          }}
          options={ASSIGNMENT_KINDS.map((k) => ({
            value: k,
            label: ASSIGNMENT_KIND[k]?.label ?? k,
          }))}
        />
        <Field
          label="Start date (required)"
          type="date"
          value={startDate}
          error={errors.startDate ?? null}
          onChange={(e) => {
            setStartDate(e.target.value);
            touch();
          }}
        />
        <Field
          label="End date (optional)"
          type="date"
          value={endDate}
          error={errors.endDate ?? null}
          onChange={(e) => {
            setEndDate(e.target.value);
            touch();
          }}
        />
      </div>
      <DateNote />
      {editing ? (
        <TextArea
          label="Reason (required)"
          value={reason}
          maxLength={1000}
          error={errors.reason ?? null}
          onChange={(e) => setReason(e.target.value)}
        />
      ) : null}
      {editing ? (
        <ScheduleImpactPanel
          impact={impact}
          exclude={[assignment.id]}
          error={errors.impact ?? null}
        />
      ) : null}
    </FormDialog>
  );
}
