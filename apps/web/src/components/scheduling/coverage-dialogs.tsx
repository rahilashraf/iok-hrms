'use client';

import {
  COVERAGE_PAY_ARRANGEMENTS,
  COVERAGE_REASON_CATEGORIES,
  COVERAGE_ROUTES,
  type CoverageAssignment,
  coverageAssignmentSchema,
  type CoverageCandidate,
  coverageCandidatesResponseSchema,
  type CoverageRequirement,
  coverageRequirementSchema,
  type CoverageWarningCode,
} from '@iok/contracts';
import { useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { type ApiError, apiRequest } from '@/lib/api-client';
import {
  CANDIDATE_CLASS,
  candidateClass,
  COVERAGE_WARNING_LABEL,
  intervalText,
  PAY_ARRANGEMENT_LABEL,
  REASON_CATEGORY_LABEL,
  REFUSAL_LABEL,
  selectable,
} from '@/lib/coverage';
import { useIdempotentOperation } from '@/lib/idempotency';
import { formatLongDate, isWallTime } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, queryString } from '@/lib/workforce';
import { ScheduleError } from './schedule-ui';
import { useAssignmentNames } from './use-assignment-names';

const NOTE_HINT = 'Optional, short. Never medical details. The note is not shown to others.';

const reasonOptions = [
  { value: '', label: 'Choose a reason' },
  ...COVERAGE_REASON_CATEGORIES.map((c) => ({ value: c, label: REASON_CATEGORY_LABEL[c] })),
];

/** Coverage refusals and warnings in API problems (Batch 3.4B extensions), in plain words. */
export function CoverageError({ error, onReload }: { error: ApiError; onReload?: () => void }) {
  const refusals = error.problem?.coverageRefusals ?? [];
  const warnings = error.problem?.coverageWarnings ?? [];
  if (refusals.length === 0 && warnings.length === 0) {
    return <ScheduleError error={error} onReload={onReload} />;
  }
  return (
    <Alert
      tone={refusals.length > 0 ? 'danger' : 'warning'}
      title={
        refusals.length > 0 ? 'This substitute cannot be assigned' : 'Please review these warnings'
      }
      footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
    >
      <p>{error.detail}</p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {refusals.map((r) => (
          <li key={r}>{REFUSAL_LABEL[r]}</li>
        ))}
        {warnings.map((w) => (
          <li key={w}>
            <span className="font-medium">{COVERAGE_WARNING_LABEL[w].title}</span>:{' '}
            {COVERAGE_WARNING_LABEL[w].help}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * `POST /schedules/occurrences/:id/coverage-requirements`. Exploring is the default: it changes
 * nothing for anyone. Releasing the holder takes effect only when published (R12).
 */
export function RequestCoverageDialog({
  occurrenceId,
  dutyStart,
  dutyEnd,
  localDate,
  onClose,
  onDone,
}: {
  occurrenceId: string;
  dutyStart: string;
  dutyEnd: string;
  localDate: string;
  onClose: () => void;
  onDone: (requirement: CoverageRequirement, message: string) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const operation = useIdempotentOperation();
  const [part, setPart] = useState(false);
  const [start, setStart] = useState(dutyStart);
  const [end, setEnd] = useState(dutyEnd);
  const [category, setCategory] = useState('');
  const [note, setNote] = useState('');
  const [release, setRelease] = useState<'EXPLORING' | 'RELEASED'>('EXPLORING');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!category) found.reasonCategory = 'Choose a reason.';
    if (part) {
      if (!isWallTime(start)) found.localStartTime = 'Enter a start time (HH:MM).';
      if (!isWallTime(end)) found.localEndTime = 'Enter an end time (HH:MM).';
    }
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const body = {
      reasonCategory: category,
      releaseState: release,
      ...(part ? { localStartTime: start, localEndTime: end } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    void run(async () => {
      const res = await apiRequest(COVERAGE_ROUTES.requirements(occurrenceId), {
        method: 'POST',
        body,
        csrfToken,
        schema: coverageRequirementSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      onDone(
        res.data,
        release === 'EXPLORING'
          ? 'Cover request created. The holder is still responsible while you explore.'
          : 'Release created. It takes effect when published.',
      );
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['reasonCategory', 'localStartTime', 'localEndTime', 'note']),
    ...local,
  };
  return (
    <FormDialog
      open
      title="Request cover"
      description={`Duty on ${formatLongDate(localDate)}, ${intervalText({ localStartTime: dutyStart, localEndTime: dutyEnd })}.`}
      submitLabel={release === 'EXPLORING' ? 'Start exploring' : 'Create release'}
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
    >
      {error ? <CoverageError error={error} /> : null}
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">What happens to the holder</legend>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name="release"
            className="mt-1"
            checked={release === 'EXPLORING'}
            onChange={() => setRelease('EXPLORING')}
          />
          <span>
            <span className="font-medium">Explore cover first</span>
            <span className="block text-ink-muted">
              The holder stays responsible. You can look for candidates without changing anything.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name="release"
            className="mt-1"
            checked={release === 'RELEASED'}
            onChange={() => setRelease('RELEASED')}
          />
          <span>
            <span className="font-medium">Release the holder</span>
            <span className="block text-ink-muted">
              The holder will not work this time once the release is published. The time stays
              uncovered until a substitute is confirmed.
            </span>
          </span>
        </label>
      </fieldset>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={part} onChange={(e) => setPart(e.target.checked)} />
        Only part of the duty
      </label>
      {part ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="From"
            type="time"
            value={start}
            error={errors.localStartTime ?? null}
            onChange={(e) => setStart(e.target.value)}
          />
          <Field
            label="To"
            type="time"
            value={end}
            error={errors.localEndTime ?? null}
            onChange={(e) => setEnd(e.target.value)}
          />
        </div>
      ) : null}
      <Select
        label="Reason (required)"
        hint="Only the category is shown to schedule managers."
        value={category}
        error={errors.reasonCategory ?? null}
        onChange={(e) => setCategory(e.target.value)}
        options={reasonOptions}
      />
      <TextArea
        label="Note"
        hint={NOTE_HINT}
        value={note}
        maxLength={300}
        error={errors.note ?? null}
        onChange={(e) => setNote(e.target.value)}
      />
    </FormDialog>
  );
}

/** EXPLORING → RELEASED (pending until published). */
export function ReleaseRequirementDialog({
  requirement,
  onClose,
  onDone,
  onReload,
}: {
  requirement: CoverageRequirement;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [category, setCategory] = useState(requirement.reasonCategory ?? '');
  const [note, setNote] = useState('');
  const [local, setLocal] = useState<string | null>(null);

  function submit() {
    if (!category) {
      setLocal('Choose a reason.');
      return;
    }
    setLocal(null);
    void run(async () => {
      await apiRequest(COVERAGE_ROUTES.releaseRequirement(requirement.id), {
        method: 'POST',
        body: {
          version: requirement.version,
          reasonCategory: category,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        csrfToken,
        schema: coverageRequirementSchema,
      });
      onDone('Release prepared. The holder stays responsible until it is published.');
    });
  }

  return (
    <FormDialog
      open
      title="Release the holder"
      description={`${requirement.holder.displayName}, ${formatLongDate(requirement.localDate)}, ${intervalText(requirement.interval)}. Takes effect when published.`}
      submitLabel="Prepare release"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload ?? onClose}
    >
      <Select
        label="Reason (required)"
        value={category}
        error={local ?? fieldErrorsOf(error, ['reasonCategory']).reasonCategory ?? null}
        onChange={(e) => setCategory(e.target.value)}
        options={reasonOptions}
      />
      <TextArea
        label="Note"
        hint={NOTE_HINT}
        value={note}
        maxLength={300}
        onChange={(e) => setNote(e.target.value)}
      />
    </FormDialog>
  );
}

/** Withdraw a request (P34B-2). Refused while confirmed coverage remains. */
export function WithdrawRequirementDialog({
  requirement,
  onClose,
  onDone,
  onReload,
}: {
  requirement: CoverageRequirement;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<string | null>(null);

  function submit() {
    if (!reason.trim()) {
      setLocal('Give a reason.');
      return;
    }
    setLocal(null);
    void run(async () => {
      await apiRequest(COVERAGE_ROUTES.withdrawRequirement(requirement.id), {
        method: 'POST',
        body: { version: requirement.version, reason: reason.trim() },
        csrfToken,
        schema: coverageRequirementSchema,
      });
      onDone(
        requirement.releaseState === 'EXPLORING'
          ? 'Cover request withdrawn.'
          : 'Withdrawal prepared. The holder is responsible again once it is published.',
      );
    });
  }

  return (
    <FormDialog
      open
      title="Withdraw the request"
      description="The holder keeps (or takes back) the duty. Proposals and drafts are cancelled. Confirmed cover must be released first."
      submitLabel="Withdraw request"
      cancelLabel="Keep request"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload ?? onClose}
    >
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        error={local ?? fieldErrorsOf(error, ['reason']).reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Candidates and coverage
// ---------------------------------------------------------------------------

function WarningAcknowledgement({
  warnings,
  acknowledged,
  setAcknowledged,
  reason,
  setReason,
  reasonError,
  ackError = null,
}: {
  warnings: readonly CoverageWarningCode[];
  acknowledged: ReadonlySet<CoverageWarningCode>;
  setAcknowledged: (next: Set<CoverageWarningCode>) => void;
  reason: string;
  setReason: (value: string) => void;
  reasonError: string | null;
  /** UX review #4: the acknowledgement error belongs to the checkboxes, not the reason. */
  ackError?: string | null;
}) {
  if (warnings.length === 0) return null;
  return (
    <fieldset
      className="space-y-2 rounded-control border border-warning-700/30 bg-warning-50 p-3"
      aria-invalid={ackError ? true : undefined}
      aria-describedby={ackError ? 'ack-error' : undefined}
    >
      <legend className="px-1 text-sm font-medium text-warning-700">Warnings to acknowledge</legend>
      {ackError ? (
        <p id="ack-error" role="alert" className="text-sm text-danger-700">
          {ackError}
        </p>
      ) : null}
      {warnings.map((w) => (
        <label key={w} className="flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="mt-1"
            checked={acknowledged.has(w)}
            onChange={(e) => {
              const next = new Set(acknowledged);
              if (e.target.checked) next.add(w);
              else next.delete(w);
              setAcknowledged(next);
            }}
          />
          <span>
            <span className="font-medium">{COVERAGE_WARNING_LABEL[w].title}</span>:{' '}
            {COVERAGE_WARNING_LABEL[w].help}
          </span>
        </label>
      ))}
      <TextArea
        label="Reason for acknowledging (required)"
        value={reason}
        maxLength={500}
        error={reasonError}
        onChange={(e) => setReason(e.target.value)}
      />
    </fieldset>
  );
}

function CandidateRow({
  candidate,
  name,
  selected,
  onSelect,
}: {
  candidate: CoverageCandidate;
  name: { programName: string; positionTitle: string } | null | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  const klass = candidateClass(candidate);
  const meta = CANDIDATE_CLASS[klass];
  const canPick = selectable(candidate);
  return (
    <li className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-start">
      <label className={`flex min-w-0 flex-1 items-start gap-3 ${canPick ? '' : 'opacity-80'}`}>
        <input
          type="radio"
          name="candidate"
          className="mt-1"
          disabled={!canPick}
          checked={selected}
          onChange={onSelect}
          aria-describedby={`cand-${candidate.assignmentId}`}
        />
        <span className="min-w-0">
          <span className="block font-medium text-ink [overflow-wrap:anywhere]">
            {candidate.person.displayName}
          </span>
          <span className="block text-sm text-ink-muted">
            {name ? `${name.positionTitle} · ${name.programName}` : 'Assignment details not shown'}
            {' · '}
            {candidate.kind === 'SUPPLY_POOL' ? 'Supply pool' : 'Regular assignment'}
          </span>
        </span>
      </label>
      <div id={`cand-${candidate.assignmentId}`} className="flex flex-wrap gap-1 sm:justify-end">
        <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
        {candidate.eligibility.refusals.map((r) => (
          <StatusBadge key={r} tone="danger" wrap>
            {REFUSAL_LABEL[r]}
          </StatusBadge>
        ))}
        {candidate.eligibility.warnings.map((w) => (
          <StatusBadge key={w} tone="warning" wrap>
            {COVERAGE_WARNING_LABEL[w].title}
          </StatusBadge>
        ))}
        {candidate.conflicts.map((c, i) => (
          <StatusBadge key={i} tone={c.authorized ? 'neutral' : 'warning'} wrap>
            {c.authorized ? 'Approved overlap' : 'Busy elsewhere'}{' '}
            {new Date(c.startAt).toLocaleTimeString('en-CA', {
              timeZone: 'America/Toronto',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            })}
            –
            {new Date(c.endAt).toLocaleTimeString('en-CA', {
              timeZone: 'America/Toronto',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            })}
          </StatusBadge>
        ))}
      </div>
    </li>
  );
}

/**
 * The substitute picker (brief §5). Only candidates the API returns for this request, with its
 * own eligibility and availability; nothing is overridden here and the API checks again. The pay
 * arrangement is a scheduling category, never a rate or an amount.
 */
export function CandidatePickerDialog({
  requirement,
  onClose,
  onDone,
  onReload,
}: {
  requirement: CoverageRequirement;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const operation = useIdempotentOperation();
  const [start, setStart] = useState(
    requirement.uncovered[0]?.localStartTime ?? requirement.interval.localStartTime,
  );
  const [end, setEnd] = useState(
    requirement.uncovered[0]?.localEndTime ?? requirement.interval.localEndTime,
  );
  const [interval, setChecked] = useState({ start, end });
  const [selected, setSelected] = useState<string | null>(null);
  const [pay, setPay] = useState('');
  const [acknowledged, setAcknowledged] = useState<Set<CoverageWarningCode>>(new Set());
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const candidates = useApiQuery(
    `${COVERAGE_ROUTES.candidates(requirement.id)}${queryString({
      localStartTime: interval.start,
      localEndTime: interval.end,
      limit: 100,
    })}`,
    coverageCandidatesResponseSchema,
  );
  const items = useMemo(() => candidates.data?.items ?? [], [candidates.data]);
  const names = useAssignmentNames(
    useMemo(() => items.map((c) => c.assignmentId), [items]),
    requirement.programId,
  );
  const chosen = items.find((c) => c.assignmentId === selected) ?? null;
  const warnings = chosen?.eligibility.warnings ?? [];
  const status = requirement.releaseState === 'EXPLORING' ? 'PROPOSED' : 'DRAFT';

  function submit() {
    const found: Record<string, string> = {};
    if (!isWallTime(start) || !isWallTime(end)) found.time = 'Enter both times (HH:MM).';
    if (start !== interval.start || end !== interval.end)
      found.time = 'Check the candidates for the new times first.';
    if (!chosen) found.candidate = 'Choose a substitute.';
    if (!pay) found.payArrangement = 'Choose how this cover is paid.';
    if (warnings.some((w) => !acknowledged.has(w)))
      found.ack = 'Acknowledge each warning to continue.';
    if (warnings.length > 0 && !reason.trim()) found.reason = 'Give a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0 || !chosen) return;
    const body = {
      substituteAssignmentId: chosen.assignmentId,
      localStartTime: interval.start,
      localEndTime: interval.end,
      payArrangement: pay,
      status,
      ...(warnings.length > 0
        ? { acknowledgeWarnings: [...warnings], eligibilityAcknowledgementReason: reason.trim() }
        : {}),
    };
    void run(async () => {
      await apiRequest(COVERAGE_ROUTES.assignments(requirement.id), {
        method: 'POST',
        body,
        csrfToken,
        schema: coverageAssignmentSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      onDone(
        status === 'PROPOSED'
          ? `${chosen.person.displayName} proposed. Nothing changes until the holder is released and the cover is confirmed.`
          : `${chosen.person.displayName} added as draft cover. It is confirmed only when published.`,
      );
    });
  }

  return (
    <FormDialog
      open
      size="lg"
      title={status === 'PROPOSED' ? 'Propose a substitute' : 'Choose a substitute'}
      description={`${requirement.holder.displayName}'s duty, ${formatLongDate(requirement.localDate)}. ${
        status === 'PROPOSED'
          ? 'While exploring, a choice is only a proposal.'
          : 'The cover is a draft until it is published.'
      }`}
      submitLabel={status === 'PROPOSED' ? 'Propose' : 'Add draft cover'}
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
    >
      {error ? <CoverageError error={error} onReload={onReload ?? onClose} /> : null}
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <Field
          label="From"
          type="time"
          value={start}
          error={local.time ?? null}
          onChange={(e) => setStart(e.target.value)}
        />
        <Field label="To" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
        <Button
          variant="secondary"
          onClick={() => {
            if (isWallTime(start) && isWallTime(end)) {
              setChecked({ start, end });
              setSelected(null);
            }
          }}
        >
          Check candidates
        </Button>
      </div>
      <fieldset
        aria-invalid={local.candidate ? true : undefined}
        aria-describedby={local.candidate ? 'candidate-error' : undefined}
      >
        <legend className="mb-2 text-sm font-medium text-ink">
          Candidates for{' '}
          {intervalText({ localStartTime: interval.start, localEndTime: interval.end })}
        </legend>
        {candidates.error ? (
          <ScheduleError error={candidates.error} onReload={candidates.reload} />
        ) : !candidates.data ? (
          <Spinner label="Finding candidates" />
        ) : items.length === 0 ? (
          <EmptyState title="No candidates">
            Nobody in this program can cover this time. Check the program&apos;s assignments.
          </EmptyState>
        ) : (
          <div
            className="max-h-96 overflow-y-auto rounded-control border border-line"
            tabIndex={0}
            role="region"
            aria-label="Candidates"
          >
            <ul className="divide-y divide-line">
              {items.map((c) => (
                <CandidateRow
                  key={c.assignmentId}
                  candidate={c}
                  name={names(c.assignmentId)}
                  selected={selected === c.assignmentId}
                  onSelect={() => {
                    setSelected(c.assignmentId);
                    setAcknowledged(new Set());
                  }}
                />
              ))}
            </ul>
          </div>
        )}
        {local.candidate ? (
          <p id="candidate-error" className="mt-1 text-sm text-danger-700" role="alert">
            {local.candidate}
          </p>
        ) : null}
        {candidates.data?.nextCursor ? (
          <p className="mt-1 text-sm text-ink-muted">
            Showing the first 100 candidates. Narrow the time to see others.
          </p>
        ) : null}
      </fieldset>
      <Select
        label="Pay arrangement (required)"
        hint="A scheduling category only. It sets no rate or amount and is not a payroll approval."
        value={pay}
        error={
          local.payArrangement ?? fieldErrorsOf(error, ['payArrangement']).payArrangement ?? null
        }
        onChange={(e) => setPay(e.target.value)}
        options={[
          { value: '', label: 'Choose a category' },
          ...COVERAGE_PAY_ARRANGEMENTS.map((p) => ({ value: p, label: PAY_ARRANGEMENT_LABEL[p] })),
        ]}
      />
      <WarningAcknowledgement
        warnings={warnings}
        acknowledged={acknowledged}
        setAcknowledged={setAcknowledged}
        reason={reason}
        setReason={setReason}
        reasonError={local.reason ?? null}
        ackError={local.ack ?? null}
      />
    </FormDialog>
  );
}

/** Q2: PROPOSED → DRAFT, once the request is released. */
export function StageCoverageDialog({
  coverage,
  onClose,
  onDone,
  onReload,
}: {
  coverage: CoverageAssignment;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const warnings = coverage.eligibility?.warnings ?? [];
  const [acknowledged, setAcknowledged] = useState<Set<CoverageWarningCode>>(new Set());
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<{ ack?: string; reason?: string }>({});

  function submit() {
    const found: { ack?: string; reason?: string } = {};
    if (warnings.some((w) => !acknowledged.has(w)))
      found.ack = 'Acknowledge each warning to continue.';
    if (warnings.length > 0 && !reason.trim()) found.reason = 'Give a reason.';
    setLocal(found);
    if (found.ack || found.reason) return;
    void run(async () => {
      await apiRequest(COVERAGE_ROUTES.stage(coverage.id), {
        method: 'POST',
        body: {
          version: coverage.version,
          ...(warnings.length > 0
            ? {
                acknowledgeWarnings: [...warnings],
                eligibilityAcknowledgementReason: reason.trim(),
              }
            : {}),
        },
        csrfToken,
        schema: coverageAssignmentSchema,
      });
      onDone('Draft cover prepared. It is confirmed only when published.');
    });
  }

  return (
    <FormDialog
      open
      title="Make it draft cover"
      description={`${coverage.substitute?.displayName ?? 'The substitute'}, ${intervalText(coverage.interval)}. The request must be released; the cover is confirmed when published.`}
      submitLabel="Make draft"
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={submit}
    >
      {error ? <CoverageError error={error} onReload={onReload ?? onClose} /> : null}
      <WarningAcknowledgement
        warnings={warnings}
        acknowledged={acknowledged}
        setAcknowledged={setAcknowledged}
        reason={reason}
        setReason={setReason}
        reasonError={local.reason ?? null}
        ackError={local.ack ?? null}
      />
    </FormDialog>
  );
}

/** Q4: CONFIRMED → RELEASED (staged until published). */
export function ReleaseCoverageDialog({
  coverage,
  onClose,
  onDone,
  onReload,
}: {
  coverage: CoverageAssignment;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [category, setCategory] = useState('');
  const [note, setNote] = useState('');
  const [local, setLocal] = useState<string | null>(null);

  function submit() {
    if (!category) {
      setLocal('Choose a reason.');
      return;
    }
    setLocal(null);
    void run(async () => {
      await apiRequest(COVERAGE_ROUTES.releaseCoverage(coverage.id), {
        method: 'POST',
        body: {
          version: coverage.version,
          reasonCategory: category,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        csrfToken,
        schema: coverageAssignmentSchema,
      });
      onDone(
        'Release of the cover prepared. The substitute stays assigned until it is published; then the time is open again.',
      );
    });
  }

  return (
    <FormDialog
      open
      title="Release the substitute"
      description="The holder is not reinstated automatically: the time becomes uncovered once published."
      submitLabel="Prepare release"
      cancelLabel="Keep cover"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload ?? onClose}
    >
      <Select
        label="Reason (required)"
        value={category}
        error={local ?? null}
        onChange={(e) => setCategory(e.target.value)}
        options={reasonOptions}
      />
      <TextArea
        label="Note"
        hint={NOTE_HINT}
        value={note}
        maxLength={300}
        onChange={(e) => setNote(e.target.value)}
      />
    </FormDialog>
  );
}

/** Cancel a PROPOSED or DRAFT row (never published). */
export function CancelCoverageDialog({
  coverage,
  onClose,
  onDone,
  onReload,
}: {
  coverage: CoverageAssignment;
  onClose: () => void;
  onDone: (message: string) => void;
  /** After a 409: close and load the latest data (UX review #2). */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [reason, setReason] = useState('');
  return (
    <FormDialog
      open
      title={coverage.status === 'PROPOSED' ? 'Remove the proposal' : 'Remove the draft cover'}
      description="It was never published, so nobody was told about it."
      submitLabel="Remove"
      cancelLabel="Keep it"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onReload={onReload ?? onClose}
      onSubmit={() =>
        void run(async () => {
          await apiRequest(COVERAGE_ROUTES.cancelCoverage(coverage.id), {
            method: 'POST',
            body: {
              version: coverage.version,
              ...(reason.trim() ? { reason: reason.trim() } : {}),
            },
            csrfToken,
            schema: coverageAssignmentSchema,
          });
          onDone('Removed.');
        })
      }
    >
      <TextArea
        label="Reason"
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}
