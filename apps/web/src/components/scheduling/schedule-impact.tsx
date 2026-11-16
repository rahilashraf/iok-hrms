'use client';

import {
  assignmentListResponseSchema,
  type ScheduleImpact,
  type ScheduleImpactPreview,
  scheduleImpactPreviewSchema,
  type ScheduleResolution,
} from '@iok/contracts';
import { useCallback, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { ApiError, apiRequest } from '@/lib/api-client';
import { formatLongDate } from '@/lib/scheduling';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';

/**
 * Batch 3.7 (brief §7, P37-5): resolving `409 SCHEDULE_IMPACT` from the Phase 2 assignment and
 * engagement dialogs. The API decides everything: which categories exist, which choices are
 * complete (`assertComplete`), who may resolve (the token is present only for them) and whether
 * the impact changed (`SCHEDULE_IMPACT_CHANGED`, with a fresh token). This only collects the
 * manager's choices and resends the original change with `scheduleResolution`.
 */

/** One change to preview (`GET /assignments/:id/schedule-impact`). */
export interface ImpactTarget {
  readonly assignmentId: string;
  readonly label: string;
  readonly change: 'END' | 'START_LATER' | 'CANCEL' | 'TRANSFER';
  readonly date?: string;
  readonly toProgramId?: string;
}

type DutyAction = 'CANCEL' | 'REASSIGN';

export interface ImpactChoices {
  uncovered: DutyAction | null;
  uncoveredTarget: string;
  partly: DutyAction | null;
  partlyTarget: string;
  fully: 'ATTRIBUTE_TO_SUBSTITUTE' | 'CANCEL' | null;
  provided: 'RELEASE' | 'REASSIGN_COVERAGE' | null;
  providedTarget: string;
  transfer: 'MOVE' | 'UNCOVERED' | null;
  slot: DutyAction | null;
  slotTarget: string;
  ackUndeliverable: boolean;
}

const EMPTY: ImpactChoices = {
  uncovered: null,
  uncoveredTarget: '',
  partly: null,
  partlyTarget: '',
  fully: null,
  provided: null,
  providedTarget: '',
  transfer: null,
  slot: null,
  slotTarget: '',
  ackUndeliverable: false,
};

/** Categories present (from the previews, or forced by the API's validation paths). */
export interface ImpactNeeds {
  uncovered: boolean;
  partly: boolean;
  fully: boolean;
  provided: boolean;
  transfer: boolean;
  slot: boolean;
  undeliverable: boolean;
}

export function needsOf(
  previews: readonly ScheduleImpactPreview[],
  summary: ScheduleImpact | null,
  forced: Partial<ImpactNeeds>,
): ImpactNeeds {
  const sum = (k: keyof ScheduleImpactPreview['counts']) =>
    previews.reduce((n, p) => n + p.counts[k], 0);
  const transfer = previews.some((p) => p.change === 'TRANSFER') || summary?.change === 'TRANSFER';
  return {
    uncovered:
      forced.uncovered ??
      (previews.length === 0 ? (summary?.occurrences ?? 0) > 0 : sum('uncovered') > 0),
    partly: forced.partly ?? sum('partlyCovered') > 0,
    fully: forced.fully ?? sum('fullyCovered') > 0,
    provided: forced.provided ?? sum('providedCoverage') > 0,
    transfer: forced.transfer ?? transfer,
    slot: forced.slot ?? (transfer && sum('slotDuties') > 0),
    undeliverable: forced.undeliverable ?? previews.some((p) => p.undeliverable.count > 0),
  };
}

/** The `scheduleResolution` for the choices, or the first missing choice (in plain words). */
export function buildResolution(
  token: string,
  needs: ImpactNeeds,
  c: ImpactChoices,
): { resolution: ScheduleResolution } | { missing: string } {
  type Act = NonNullable<ScheduleResolution['uncovered']>;
  const action = (
    a: DutyAction | null,
    target: string,
    what: string,
  ): { missing: string } | { value: Act } => {
    if (a === null) return { missing: `Choose what happens to ${what}.` };
    if (a === 'REASSIGN' && !target) return { missing: `Choose who takes over ${what}.` };
    return {
      value:
        a === 'REASSIGN' ? { action: 'REASSIGN', toAssignmentId: target } : { action: 'CANCEL' },
    };
  };
  const r: ScheduleResolution = { impactToken: token };
  const moving = needs.transfer && c.transfer === 'MOVE';
  if (needs.transfer && c.transfer === null)
    return { missing: 'Choose whether the duties move with the assignment.' };
  if (needs.uncovered && !moving) {
    const a = action(c.uncovered, c.uncoveredTarget, 'the affected duties');
    if ('missing' in a) return a;
    r.uncovered = a.value;
  }
  if (moving) {
    r.transfer = { action: 'MOVE_WITH_ASSIGNMENT' };
    if (needs.slot) {
      const a = action(c.slot, c.slotTarget, 'the timetable (slot) duties');
      if ('missing' in a) return a;
      r.slotDuties = a.value;
    }
  }
  if (needs.partly) {
    const a = action(c.partly, c.partlyTarget, 'the uncovered parts of partly covered duties');
    if ('missing' in a) return a;
    r.partlyCovered = { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: a.value };
  }
  if (needs.fully) {
    if (c.fully === null) return { missing: 'Choose what happens to fully covered duties.' };
    r.fullyCovered = { action: c.fully };
  }
  if (needs.provided) {
    if (c.provided === null)
      return { missing: 'Choose what happens to the cover this person provides.' };
    if (c.provided === 'REASSIGN_COVERAGE' && !c.providedTarget)
      return { missing: 'Choose who takes over the cover.' };
    r.providedCoverage =
      c.provided === 'RELEASE'
        ? { action: 'RELEASE' }
        : { action: 'REASSIGN_COVERAGE', toAssignmentId: c.providedTarget };
  }
  if (needs.undeliverable) {
    if (!c.ackUndeliverable)
      return { missing: 'Acknowledge that some people will not see the notice.' };
    r.acknowledgeWarnings = ['UNDELIVERABLE_RECIPIENTS'];
  }
  return { resolution: r };
}

const PATHS: Record<string, keyof ImpactNeeds> = {
  'scheduleResolution.uncovered': 'uncovered',
  'scheduleResolution.partlyCovered': 'partly',
  'scheduleResolution.fullyCovered': 'fully',
  'scheduleResolution.providedCoverage': 'provided',
  'scheduleResolution.transfer': 'transfer',
  'scheduleResolution.slotDuties': 'slot',
};

/**
 * The impact state of one dialog. `handle(error)` takes over the refusals it understands and
 * returns true; any other error stays with the dialog.
 */
export function useScheduleImpact(targets: readonly ImpactTarget[]) {
  const [token, setToken] = useState<string | null>(null);
  const [summary, setSummary] = useState<ScheduleImpact | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [previews, setPreviews] = useState<ScheduleImpactPreview[] | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [choices, setChoices] = useState<ImpactChoices>(EMPTY);
  const [forced, setForced] = useState<Partial<ImpactNeeds>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const loadPreviews = useCallback(async () => {
    setPreviews(null);
    setPreviewFailed(false);
    try {
      const out: ScheduleImpactPreview[] = [];
      for (const t of targets) {
        const res = await apiRequest(
          `/assignments/${t.assignmentId}/schedule-impact${queryString({
            change: t.change,
            ...(t.date ? { date: t.date } : {}),
            ...(t.toProgramId ? { toProgramId: t.toProgramId } : {}),
          })}`,
          { schema: scheduleImpactPreviewSchema },
        );
        out.push(res.data);
      }
      setPreviews(out);
    } catch {
      setPreviewFailed(true);
      setPreviews([]);
    }
  }, [targets]);

  const handle = useCallback(
    (error: unknown): boolean => {
      if (!(error instanceof ApiError)) return false;
      const impact = error.problem?.scheduleImpact ?? null;
      if (error.code === 'SCHEDULE_IMPACT' || error.code === 'SCHEDULE_IMPACT_CHANGED') {
        setSummary(impact);
        if (!impact?.impactToken) {
          setToken(null);
          setBlocked(error.detail);
          return true;
        }
        setToken(impact.impactToken);
        setBlocked(null);
        if (error.code === 'SCHEDULE_IMPACT_CHANGED') {
          setChoices(EMPTY);
          setForced({});
          setNotice(
            'The affected duties changed since the preview. Review the new impact and choose again.',
          );
        } else {
          setNotice(null);
        }
        void loadPreviews();
        return true;
      }
      if (token && error.code === 'VALIDATION_FAILED') {
        const paths = error.fieldErrors
          .map((e) => PATHS[e.path])
          .filter((k): k is keyof ImpactNeeds => !!k);
        if (paths.length > 0) {
          setForced((f) => ({ ...f, ...Object.fromEntries(paths.map((k) => [k, true])) }));
          setNotice('The schedule needs one more choice below.');
          return true;
        }
      }
      if (token && error.code === 'WARNINGS_UNACKNOWLEDGED' && error.problem?.undeliverable) {
        setForced((f) => ({ ...f, undeliverable: true }));
        setNotice('Some people will not see the notice. Acknowledge it to continue.');
        return true;
      }
      return false;
    },
    [loadPreviews, token],
  );

  const needs = needsOf(previews ?? [], summary, forced);
  return {
    active: token !== null,
    blocked,
    token,
    summary,
    previews,
    previewFailed,
    choices,
    setChoices,
    needs,
    notice,
    handle,
    build: () => (token ? buildResolution(token, needs, choices) : null),
  };
}

export type ScheduleImpactState = ReturnType<typeof useScheduleImpact>;

/** Active assignments in a program to hand duties to (scoped by the API). */
function TargetSelect({
  label,
  programId,
  exclude,
  value,
  onChange,
}: {
  label: string;
  programId: string | null;
  exclude: readonly string[];
  value: string;
  onChange: (v: string) => void;
}) {
  const list = useApiQuery(
    programId ? `/assignments${queryString({ programId, phase: 'current', pageSize: 100 })}` : null,
    assignmentListResponseSchema,
  );
  if (!programId) {
    return (
      <p className="text-sm text-ink-muted">
        These duties are in more than one program. Choose cancel, or resolve them program by
        program.
      </p>
    );
  }
  const options = (list.data?.items ?? []).filter((a) => !exclude.includes(a.id));
  return (
    <Select
      label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      options={[
        { value: '', label: list.data ? 'Choose an assignment' : 'Loading…' },
        ...options.map((a) => ({
          value: a.id,
          label: `${a.person.displayName} · ${a.position.title}`,
        })),
      ]}
    />
  );
}

function ActionChoice({
  name,
  legend,
  value,
  onChange,
  target,
  onTarget,
  programId,
  exclude,
  options,
}: {
  name: string;
  legend: string;
  value: string | null;
  onChange: (v: string) => void;
  target?: string;
  onTarget?: (v: string) => void;
  programId?: string | null;
  exclude: readonly string[];
  options: { value: string; label: string; help: string }[];
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-ink">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name={name}
            className="mt-1"
            checked={value === o.value}
            onChange={() => onChange(o.value)}
          />
          <span>
            <span className="font-medium">{o.label}</span>
            <span className="block text-ink-muted">{o.help}</span>
          </span>
        </label>
      ))}
      {(value === 'REASSIGN' || value === 'REASSIGN_COVERAGE') && onTarget ? (
        <TargetSelect
          label="Who takes over"
          programId={programId ?? null}
          exclude={exclude}
          value={target ?? ''}
          onChange={onTarget}
        />
      ) : null}
    </fieldset>
  );
}

const DUTY_OPTIONS = [
  {
    value: 'CANCEL',
    label: 'Cancel them',
    help: 'Published duties are cancelled and the people told.',
  },
  {
    value: 'REASSIGN',
    label: 'Give them to someone else',
    help: 'New duties for another assignment in the same program.',
  },
];

function onlyProgram(ids: readonly string[]): string | null {
  const set = new Set(ids);
  return set.size === 1 ? ([...set][0] ?? null) : null;
}

/**
 * The impact panel inside a Phase 2 dialog: what is affected and the choices the categories
 * allow. Shown only after `409 SCHEDULE_IMPACT`.
 */
export function ScheduleImpactPanel({
  impact,
  exclude,
}: {
  impact: ScheduleImpactState;
  /** Assignments that cannot take the duties (the ones being changed). */
  exclude: readonly string[];
}) {
  if (impact.blocked) {
    return (
      <Alert tone="warning" title="Scheduled duties are affected">
        {impact.blocked} A schedule manager for every affected program must resolve it.
      </Alert>
    );
  }
  if (!impact.active) return null;
  const { needs, choices: c, setChoices } = impact;
  const previews = impact.previews ?? [];
  const set = (patch: Partial<ImpactChoices>) => setChoices({ ...c, ...patch });
  const all = previews.flatMap((p) => [...p.categories.H1, ...p.categories.H2, ...p.categories.H3]);
  const h1 = onlyProgram(previews.flatMap((p) => p.categories.H1.map((d) => d.programId)));
  const h2 = onlyProgram(previews.flatMap((p) => p.categories.H2.map((d) => d.programId)));
  const s1 = onlyProgram(previews.flatMap((p) => p.categories.S1.map((d) => d.programId)));
  const published = all.filter((d) => d.published).length;
  const undeliverable = previews.reduce((n, p) => n + p.undeliverable.count, 0);
  const people = previews.flatMap((p) => p.undeliverable.people);
  const summary = impact.summary;

  return (
    <section
      aria-labelledby="impact-title"
      className="space-y-4 rounded-control border border-warning-700/30 bg-warning-50/40 p-3"
    >
      <h3 id="impact-title" className="text-sm font-semibold text-ink">
        This change affects scheduled duties
      </h3>
      {impact.notice ? <Alert tone="info">{impact.notice}</Alert> : null}
      {impact.previews === null ? (
        <Spinner label="Loading the affected duties" />
      ) : (
        <div className="space-y-1 text-sm text-ink">
          {summary ? (
            <p>
              {summary.occurrences} dut{summary.occurrences === 1 ? 'y' : 'ies'}
              {summary.templates > 0
                ? ` and ${summary.templates} template${summary.templates === 1 ? '' : 's'}`
                : ''}
              {summary.earliestDate ? ` from ${formatLongDate(summary.earliestDate)}` : ''}.
            </p>
          ) : null}
          {previews.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-5">
              {previews.map((p, i) => (
                <li key={i}>
                  {p.counts.uncovered > 0 ? `${p.counts.uncovered} without cover; ` : ''}
                  {p.counts.partlyCovered > 0 ? `${p.counts.partlyCovered} partly covered; ` : ''}
                  {p.counts.fullyCovered > 0 ? `${p.counts.fullyCovered} fully covered; ` : ''}
                  {p.counts.providedCoverage > 0
                    ? `${p.counts.providedCoverage} cover this person gives; `
                    : ''}
                  {p.counts.templates > 0
                    ? `${p.counts.templates} template(s) ended automatically`
                    : ''}
                </li>
              ))}
            </ul>
          ) : null}
          {published > 0 ? (
            <p className="text-ink-muted">
              {published} of them {published === 1 ? 'is' : 'are'} published: employees see{' '}
              {published === 1 ? 'it' : 'them'} now, and the change is published with this action.
            </p>
          ) : null}
          {impact.previewFailed ? (
            <p className="text-ink-muted">
              The detailed list could not be loaded; the counts above are complete.
            </p>
          ) : null}
        </div>
      )}

      {needs.transfer ? (
        <ActionChoice
          name="impact-transfer"
          legend="Duties of the transferred assignment"
          value={c.transfer}
          onChange={(v) => set({ transfer: v as 'MOVE' | 'UNCOVERED' })}
          exclude={exclude}
          options={[
            {
              value: 'MOVE',
              label: 'Move them with the assignment',
              help: 'The same duties, in the new program.',
            },
            {
              value: 'UNCOVERED',
              label: 'Cancel or reassign them',
              help: 'They stay in the old program.',
            },
          ]}
        />
      ) : null}
      {needs.transfer && c.transfer === 'MOVE' && needs.slot ? (
        <ActionChoice
          name="impact-slot"
          legend="Timetable (slot) duties stay in their program"
          value={c.slot}
          onChange={(v) => set({ slot: v as DutyAction })}
          target={c.slotTarget}
          onTarget={(v) => set({ slotTarget: v })}
          programId={h1}
          exclude={exclude}
          options={DUTY_OPTIONS}
        />
      ) : null}
      {needs.uncovered && !(needs.transfer && c.transfer === 'MOVE') ? (
        <ActionChoice
          name="impact-uncovered"
          legend="Duties nobody covers"
          value={c.uncovered}
          onChange={(v) => set({ uncovered: v as DutyAction })}
          target={c.uncoveredTarget}
          onTarget={(v) => set({ uncoveredTarget: v })}
          programId={h1}
          exclude={exclude}
          options={DUTY_OPTIONS}
        />
      ) : null}
      {needs.partly ? (
        <ActionChoice
          name="impact-partly"
          legend="Partly covered duties: the covered parts go to their substitutes. The rest:"
          value={c.partly}
          onChange={(v) => set({ partly: v as DutyAction })}
          target={c.partlyTarget}
          onTarget={(v) => set({ partlyTarget: v })}
          programId={h2}
          exclude={exclude}
          options={DUTY_OPTIONS}
        />
      ) : null}
      {needs.fully ? (
        <ActionChoice
          name="impact-fully"
          legend="Fully covered duties"
          value={c.fully}
          onChange={(v) => set({ fully: v as 'ATTRIBUTE_TO_SUBSTITUTE' | 'CANCEL' })}
          exclude={exclude}
          options={[
            {
              value: 'ATTRIBUTE_TO_SUBSTITUTE',
              label: 'Give them to the substitutes',
              help: 'Each substitute keeps the time they cover.',
            },
            { value: 'CANCEL', label: 'Cancel them', help: 'The duties and their cover end.' },
          ]}
        />
      ) : null}
      {needs.provided ? (
        <ActionChoice
          name="impact-provided"
          legend="Cover this person gives for others"
          value={c.provided}
          onChange={(v) => set({ provided: v as 'RELEASE' | 'REASSIGN_COVERAGE' })}
          target={c.providedTarget}
          onTarget={(v) => set({ providedTarget: v })}
          programId={s1}
          exclude={exclude}
          options={[
            {
              value: 'RELEASE',
              label: 'Release it',
              help: 'The time is open again; the original holder stays released.',
            },
            {
              value: 'REASSIGN_COVERAGE',
              label: 'Give it to someone else',
              help: 'Another eligible assignment takes the cover.',
            },
          ]}
        />
      ) : null}
      {needs.undeliverable ? (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={c.ackUndeliverable}
            onChange={(e) => set({ ackUndeliverable: e.target.checked })}
          />
          <span>
            <span className="font-medium">
              {undeliverable > 0
                ? `${undeliverable} person${undeliverable === 1 ? '' : 's'} will not see the in-app notice`
                : 'Some people will not see the in-app notice'}
            </span>
            {people.length > 0 ? (
              <span className="block text-ink-muted">
                {people.map((p) => p.displayName).join(', ')}. Tell them another way.
              </span>
            ) : (
              <span className="block text-ink-muted">Tell them another way.</span>
            )}
          </span>
        </label>
      ) : null}
    </section>
  );
}
