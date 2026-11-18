'use client';

import {
  assignmentListResponseSchema,
  type ScheduleImpact,
  type ScheduleImpactPreview,
  scheduleImpactPreviewSchema,
} from '@iok/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { ApiError, apiRequest } from '@/lib/api-client';
import { formatLongDate } from '@/lib/scheduling';
import {
  buildResolution,
  impactGroups,
  type DutyAction,
  EMPTY_CHOICES,
  type ImpactChoices,
  type ImpactNeeds,
  needsOf,
} from '@/lib/schedule-impact';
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
  const [choices, setChoices] = useState<ImpactChoices>(EMPTY_CHOICES);
  const [forced, setForced] = useState<Partial<ImpactNeeds>>({});
  const [notice, setNotice] = useState<string | null>(null);
  // Review fix (security L2, UX): the token belongs to the change it was issued for. If the
  // dates or program are edited afterwards, the panel and token are set aside; the next submit
  // gets a fresh impact from the API.
  const targetsKey = JSON.stringify(targets);
  const [boundKey, setBoundKey] = useState<string | null>(null);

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
          setBoundKey(targetsKey);
          setBlocked(error.detail);
          return true;
        }
        setToken(impact.impactToken);
        setBoundKey(targetsKey);
        setBlocked(null);
        // UX review #2: a new impact starts without needs forced by an earlier refusal.
        setForced({});
        if (error.code === 'SCHEDULE_IMPACT_CHANGED') {
          setChoices(EMPTY_CHOICES);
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
        // UX review #2 (P38C-T2): "not used" and "only with transfer" mean the choice does not
        // apply and is removed; anything else means a choice is missing.
        const entries = error.fieldErrors
          .map((e) => [PATHS[e.path], !/^(not used|only with transfer)/.test(e.message)] as const)
          .filter((x): x is readonly [keyof ImpactNeeds, boolean] => !!x[0]);
        if (entries.length > 0) {
          setForced((f) => ({ ...f, ...Object.fromEntries(entries) }));
          setNotice(
            entries.some(([, needed]) => !needed)
              ? 'A choice does not apply to these duties and was removed. Check the choices below.'
              : 'The schedule needs one more choice below.',
          );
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
    [loadPreviews, token, targetsKey],
  );

  const current = boundKey === targetsKey;
  const live = current ? token : null;
  const datedChange = targets.some((t) => t.change !== 'TRANSFER');
  const transferChange = targets.some((t) => t.change === 'TRANSFER');
  const needs = needsOf(
    previews ?? [],
    summary,
    forced,
    choices.transfer,
    datedChange,
    transferChange,
  );
  const groups = impactGroups(previews ?? []);
  return {
    active: live !== null,
    blocked: current ? blocked : null,
    token: live,
    targets,
    summary,
    previews,
    previewFailed,
    choices,
    // UX review #2: changing the transfer choice changes which duties each choice covers, so
    // needs forced by an earlier refusal are set aside (the acknowledgement is kept).
    setChoices: (next: ImpactChoices) => {
      if (next.transfer !== choices.transfer) {
        setForced((f) => (f.undeliverable ? { undeliverable: true } : {}));
      }
      setChoices(next);
    },
    needs,
    groups,
    notice,
    handle,
    // UX review #1: no resolution is assembled while the affected duties are still loading.
    build: () =>
      live
        ? previews === null
          ? { missing: 'Wait until the affected duties have loaded.' }
          : buildResolution(live, needs, choices)
        : null,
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
  error = null,
}: {
  impact: ScheduleImpactState;
  /** Assignments that cannot take the duties (the ones being changed). */
  exclude: readonly string[];
  /** A missing choice (shown in the panel, which receives focus). */
  error?: string | null;
}) {
  const ref = useRef<HTMLElement>(null);
  const wasShown = useRef(false);
  const shown = impact.active || impact.blocked !== null;
  // UX review #3: when the panel appears (or a choice is missing), move focus to it and scroll it
  // into view; its heading and status line are read out.
  // Re-review L2: only when the panel appears or a new error arrives, not when an error clears.
  useEffect(() => {
    if (!shown) return;
    if (error === null || error === undefined) {
      if (!wasShown.current) {
        ref.current?.focus();
        ref.current?.scrollIntoView({ block: 'nearest' });
      }
    } else {
      ref.current?.focus();
      ref.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [shown, error]);
  useEffect(() => {
    wasShown.current = shown;
  }, [shown]);
  if (impact.blocked) {
    return (
      <section
        ref={ref}
        tabIndex={-1}
        aria-label="Scheduled duties are affected"
        className="focus:outline-none"
      >
        <Alert tone="warning" title="Scheduled duties are affected">
          {impact.blocked} A schedule manager for every affected program must resolve it.
        </Alert>
      </section>
    );
  }
  if (!impact.active) return null;
  const { needs, groups, choices: c, setChoices } = impact;
  // P38C-T2 = Option B: with Move, the other choices apply only to duties outside the new dates.
  const moving = needs.transfer && c.transfer === 'MOVE';
  const previews = impact.previews ?? [];
  const combined = needs.transfer && previews.some((p) => p.change !== 'TRANSFER');
  const n = (x: number) => (previews.length > 0 && x > 0 ? ` (${x})` : '');
  // UX review #7: slot duties are handed over within their own program.
  const slotProgram = onlyProgram(
    previews.flatMap((p) =>
      [...p.categories.H1, ...p.categories.H2, ...p.categories.H3]
        .filter((d) => d.slotId !== null)
        .map((d) => d.programId),
    ),
  );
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
      ref={ref}
      tabIndex={-1}
      aria-labelledby="impact-title"
      className="space-y-4 rounded-control border border-warning-700/30 bg-warning-50/40 p-3 focus:outline-none"
    >
      <h3 id="impact-title" className="text-sm font-semibold text-ink">
        This change affects scheduled duties
      </h3>
      {impact.notice ? null : (
        <p id="impact-status" role="status" className="sr-only">
          {`${summary?.occurrences ?? 'Some'} scheduled duties are affected. Choose what happens to them below.`}
        </p>
      )}
      {impact.notice ? <Alert tone="info">{impact.notice}</Alert> : null}
      {error ? (
        <Alert
          tone="danger"
          title={
            error.startsWith('Wait until')
              ? 'The affected duties are still loading'
              : 'One more choice is needed'
          }
        >
          {error}
        </Alert>
      ) : null}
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
              {previews.map((p, i) => {
                // UX review #7: which assignment each line is about.
                const parts = [
                  p.counts.uncovered > 0 ? `${p.counts.uncovered} without cover` : null,
                  p.counts.partlyCovered > 0 ? `${p.counts.partlyCovered} partly covered` : null,
                  p.counts.fullyCovered > 0 ? `${p.counts.fullyCovered} fully covered` : null,
                  p.counts.providedCoverage > 0
                    ? `${p.counts.providedCoverage} cover this person gives`
                    : null,
                  p.counts.templates > 0
                    ? `${p.counts.templates} template(s) ended automatically`
                    : null,
                ].filter((x): x is string => x !== null);
                return (
                  <li key={i}>
                    <span className="font-medium">
                      {impact.targets[i]?.label ?? 'Assignment'}
                      {/* UX review #4: which change each line is about. */}
                      {p.change === 'TRANSFER'
                        ? ' (program transfer)'
                        : p.change === 'END' && p.date
                          ? ` (after the new end, ${formatLongDate(p.date)})`
                          : p.change === 'START_LATER' && p.date
                            ? ` (before the new start, ${formatLongDate(p.date)})`
                            : ''}
                      :
                    </span>{' '}
                    {parts.length > 0 ? parts.join(', ') : 'nothing affected'}
                  </li>
                );
              })}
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
          legend={`${
            combined
              ? 'Duties within the new dates, affected only by the transfer'
              : 'Duties of the transferred assignment'
          }${n(groups.transferOnly)}`}
          value={c.transfer}
          onChange={(v) => set({ transfer: v as 'MOVE' | 'UNCOVERED' })}
          exclude={exclude}
          options={[
            {
              value: 'MOVE',
              label: 'Move them with the assignment',
              help: 'The same duties, in the new program. Cover arranged for them ends; request it again in the new program.',
            },
            {
              value: 'UNCOVERED',
              label: 'Cancel or reassign them',
              help: combined
                ? 'They stay in the old program; the choices below decide what happens to them, as for the duties outside the new dates.'
                : 'They stay in the old program; the choices below decide what happens to them.',
            },
          ]}
        />
      ) : null}
      {needs.transfer && c.transfer === 'MOVE' && needs.slot ? (
        <ActionChoice
          name="impact-slot"
          legend={`Timetable (slot) duties within the new dates stay in their program${n(
            groups.transferOnlySlot,
          )}`}
          value={c.slot}
          onChange={(v) => set({ slot: v as DutyAction })}
          target={c.slotTarget}
          onTarget={(v) => set({ slotTarget: v })}
          programId={slotProgram ?? h1}
          exclude={exclude}
          options={DUTY_OPTIONS}
        />
      ) : null}
      {/* UX review #5 (re-review): the live region stays mounted, so its text is announced. */}
      <p role="status" className="text-sm text-ink-muted">
        {moving && combined
          ? 'The duties within the new dates move with the assignment. The choices below apply only to the duties outside the new dates.'
          : ''}
      </p>
      {needs.uncovered ? (
        <ActionChoice
          name="impact-uncovered"
          legend={
            moving
              ? `Duties outside the new dates${n(groups.dated.H1)}`
              : `Duties nobody covers${n(groups.all.H1)}`
          }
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
          legend={`Partly covered duties${
            moving ? ' outside the new dates' : ''
          }${n(moving ? groups.dated.H2 : groups.all.H2)}: the covered parts go to their substitutes. The rest:`}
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
          legend={`Fully covered duties${moving ? ' outside the new dates' : ''}${n(
            moving ? groups.dated.H3 : groups.all.H3,
          )}`}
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
