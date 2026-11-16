'use client';

import type { ApiError } from '@/lib/api-client';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/feedback';
import { ErrorWithReload } from '@/components/workforce/ui';
import { useOrganizationReference } from '@/components/workforce/reference';
import { cx } from '@/lib/cx';
import { DUTY_STATE, type DutyState, PROBLEM_LABEL, WARNING_LABEL } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';

export function DutyStateBadge({ state }: { state: DutyState }) {
  const s = DUTY_STATE[state];
  return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
}

/** The left edge colour of a duty card per state (always paired with a text label). */
export const STATE_EDGE: Record<DutyState, string> = {
  published: 'border-l-success-700',
  draft: 'border-l-line-strong',
  pending: 'border-l-warning-700',
  cancelled: 'border-l-info-700',
};

/** The calendar legend: every visual marker has a text equivalent. */
export function CalendarLegend({ className }: { className?: string }) {
  const states: DutyState[] = ['published', 'draft', 'pending', 'cancelled'];
  return (
    <div
      className={cx(
        'flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-muted',
        className,
      )}
    >
      <span className="font-medium text-ink">Legend:</span>
      {states.map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5">
          <span aria-hidden className={cx('h-3 w-1 rounded-sm border-l-4', STATE_EDGE[s])} />
          {DUTY_STATE[s].label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <StatusBadge tone="danger">Overlap</StatusBadge> needs an approved overlap
      </span>
      <span className="inline-flex items-center gap-1.5">
        <StatusBadge tone="info">Coverage</StatusBadge> published cover arrangement
      </span>
    </div>
  );
}

/**
 * Explains a scheduling refusal from the problem's `code` and extensions (P36-6): the API's
 * own message, plus listed blocking problems and warnings in plain language. Conflicts offer
 * "Load the latest" (never an automatic retry with a newer version).
 */
export function ScheduleError({ error, onReload }: { error: ApiError; onReload?: () => void }) {
  const p = error.problem;
  const problems = p?.publicationProblems ?? [];
  const warnings = p?.publicationWarnings ?? [];
  const overlaps = p?.scheduleOverlaps ?? [];
  const findings = p?.eligibilityFindings ?? [];
  if (error.code === 'OCCURRENCE_STARTED') {
    return (
      <Alert tone="warning" title="This duty has already started">
        {error.detail} Changes to a started duty are exceptions that only an organization-wide
        schedule manager can make.
      </Alert>
    );
  }
  if (
    problems.length === 0 &&
    warnings.length === 0 &&
    overlaps.length === 0 &&
    findings.length === 0
  ) {
    return <ErrorWithReload error={error} onReload={onReload} />;
  }
  return (
    <Alert
      tone={error.code === 'WARNINGS_UNACKNOWLEDGED' ? 'warning' : 'danger'}
      title={
        error.code === 'WARNINGS_UNACKNOWLEDGED' ? 'Please review these warnings' : 'Not saved'
      }
      footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
    >
      <p>{error.detail}</p>
      {problems.length > 0 ? (
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {[...new Set(problems.map((x) => x.code))].map((code) => (
            <li key={code}>
              <span className="font-medium">{PROBLEM_LABEL[code].title}</span>:{' '}
              {PROBLEM_LABEL[code].help}
            </li>
          ))}
        </ul>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {warnings.map((w) => (
            <li key={w.code}>
              <span className="font-medium">{WARNING_LABEL[w.code].title}</span>:{' '}
              {WARNING_LABEL[w.code].help}
            </li>
          ))}
        </ul>
      ) : null}
      {overlaps.length > 0 ? (
        <p className="mt-2">
          It would overlap {overlaps.length} other duty{overlaps.length === 1 ? '' : 'ies'} of the
          same assignment ({[...new Set(overlaps.map((o) => o.localDate))].join(', ')}).
        </p>
      ) : null}
      {findings.length > 0 ? (
        <p className="mt-2">
          {findings.length} eligibility requirement{findings.length === 1 ? ' is' : 's are'} not met
          for this person.
        </p>
      ) : null}
      {error.code === 'CONFLICT' && onReload ? (
        <Button variant="secondary" className="mt-2" onClick={onReload}>
          Load the latest
        </Button>
      ) : null}
    </Alert>
  );
}

export interface ProgramOption {
  readonly id: string;
  readonly name: string;
}

/**
 * Programs for filters (P36 §2): the organization reference list with `organization.read`;
 * otherwise only the programs of the caller's own program-scoped grants (their names come with
 * the grants). Never derived from workforce or schedule data.
 */
export function useProgramOptions(): { programs: ProgramOption[]; loading: boolean } {
  const { roles } = useSession();
  const reference = useOrganizationReference();
  if (reference.available) {
    return {
      programs: (reference.data?.programs ?? []).map((p) => ({ id: p.id, name: p.name })),
      loading: reference.loading,
    };
  }
  const seen = new Map<string, string>();
  for (const r of roles) {
    if (r.scopeType === 'PROGRAM' && r.scopeId) seen.set(r.scopeId, r.scopeLabel ?? 'Program');
  }
  return {
    programs: [...seen]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    loading: false,
  };
}
