import type { ScheduleImpact, ScheduleImpactPreview, ScheduleResolution } from '@iok/contracts';

/**
 * Batch 3.7 (brief §7, P37-5): the pure part of the workforce-impact resolver. Which choices are
 * needed comes from the API's preview categories (or the API's own validation paths); the
 * resolution is only assembled here, never decided.
 */
export type DutyAction = 'CANCEL' | 'REASSIGN';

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

export const EMPTY_CHOICES: ImpactChoices = {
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

/**
 * Batch 3.8D, P38C-T2 = Option B (Owner approval of 2026-11-17): the affected duties grouped the
 * way the API resolves them. A duty listed in an END, START_LATER or CANCEL preview lies outside
 * the new dates; a duty listed only in the TRANSFER preview is affected only by the transfer.
 * Duties appear in several previews, so they are counted once by id. When a preview gives counts
 * only, the counts are used as they are.
 */
export interface ImpactGroups {
  /** Duties affected only by the transfer (not outside the new dates). */
  transferOnly: number;
  /** Of those, responsibility-slot duties (they need `slotDuties` when moved). */
  transferOnlySlot: number;
  /** Duties outside the new dates, by category (H1 uncovered, H2 partly, H3 fully covered). */
  dated: { H1: number; H2: number; H3: number };
  /** Every affected duty, by category. */
  all: { H1: number; H2: number; H3: number };
}

export function impactGroups(previews: readonly ScheduleImpactPreview[]): ImpactGroups {
  const KEYS = ['H1', 'H2', 'H3'] as const;
  const dates = previews.filter((p) => p.change !== 'TRANSFER');
  const transfers = previews.filter((p) => p.change === 'TRANSFER');
  const listed = previews.every(
    (p) =>
      p.categories.H1.length === p.counts.uncovered &&
      p.categories.H2.length === p.counts.partlyCovered &&
      p.categories.H3.length === p.counts.fullyCovered,
  );
  if (!listed) {
    const sum = (ps: readonly ScheduleImpactPreview[], k: keyof ScheduleImpactPreview['counts']) =>
      ps.reduce((n, p) => n + p.counts[k], 0);
    const count = (ps: readonly ScheduleImpactPreview[]) => ({
      H1: sum(ps, 'uncovered'),
      H2: sum(ps, 'partlyCovered'),
      H3: sum(ps, 'fullyCovered'),
    });
    // UX review #3: the TRANSFER preview also counts the duties outside the new dates, so they
    // are subtracted; how many slot duties fall inside the dates is unknown, so the slot choice
    // is asked only when the API requires it (a forced need).
    const t = count(transfers);
    const dated = count(dates);
    const total = (x: { H1: number; H2: number; H3: number }) => x.H1 + x.H2 + x.H3;
    return {
      transferOnly: Math.max(0, total(t) - total(dated)),
      transferOnlySlot: dates.length > 0 ? 0 : sum(transfers, 'slotDuties'),
      dated,
      all: transfers.length > 0 && dates.length > 0 ? t : count(previews),
    };
  }
  // Security re-review N1: a duty whose cancellation is already pending is rewritten by the
  // resolution, never resolved by a choice (the API excludes it), so it is not counted.
  const live = (d: { status: string }) => d.status !== 'CANCELLED';
  const ids = (ps: readonly ScheduleImpactPreview[], k: (typeof KEYS)[number]) =>
    new Set(ps.flatMap((p) => p.categories[k].filter(live).map((d) => d.occurrenceId)));
  const dated = Object.fromEntries(KEYS.map((k) => [k, ids(dates, k)])) as Record<
    (typeof KEYS)[number],
    Set<string>
  >;
  const outside = new Set(KEYS.flatMap((k) => [...dated[k]]));
  const only = new Map(
    transfers
      .flatMap((p) => KEYS.flatMap((k) => p.categories[k]))
      .filter((d) => live(d) && !outside.has(d.occurrenceId))
      .map((d) => [d.occurrenceId, d] as const),
  );
  return {
    transferOnly: only.size,
    transferOnlySlot: [...only.values()].filter((d) => d.slotId !== null).length,
    dated: { H1: dated.H1.size, H2: dated.H2.size, H3: dated.H3.size },
    all: {
      H1: ids(previews, 'H1').size,
      H2: ids(previews, 'H2').size,
      H3: ids(previews, 'H3').size,
    },
  };
}

/**
 * The choices to offer. With a transfer, the API resolves duties affected only by the transfer
 * with `transfer` (MOVE) when it is chosen, and every other duty with its coverage field
 * (P38C-T2 = Option B), so the categories depend on the transfer choice.
 */
export function needsOf(
  previews: readonly ScheduleImpactPreview[],
  summary: ScheduleImpact | null,
  forced: Partial<ImpactNeeds>,
  transferChoice: ImpactChoices['transfer'] = null,
  /** The change also moves the dates (END, START_LATER): duties outside them may exist. */
  datedChange = false,
  /** The change includes a program transfer (from the dialog's own targets). */
  transferChange = false,
): ImpactNeeds {
  const transfer =
    transferChange ||
    previews.some((p) => p.change === 'TRANSFER') ||
    summary?.change === 'TRANSFER';
  const g = impactGroups(previews);
  const moving = transfer && transferChoice === 'MOVE';
  const by = moving ? g.dated : g.all;
  return {
    // UX review #1: without previews (failed), Move needs `uncovered` only for a dated change.
    uncovered:
      forced.uncovered ??
      (previews.length === 0
        ? (summary?.occurrences ?? 0) > 0 && (!moving || datedChange)
        : by.H1 > 0),
    partly: forced.partly ?? by.H2 > 0,
    fully: forced.fully ?? by.H3 > 0,
    provided: forced.provided ?? previews.reduce((n, p) => n + p.counts.providedCoverage, 0) > 0,
    transfer: forced.transfer ?? (transfer && (previews.length === 0 || g.transferOnly > 0)),
    slot: forced.slot ?? (moving && g.transferOnlySlot > 0),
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
  // P38C-T2 = Option B: with Move, `uncovered` resolves only the duties outside the new dates.
  if (needs.uncovered) {
    const a = action(
      c.uncovered,
      c.uncoveredTarget,
      moving ? 'the duties outside the new dates' : 'the affected duties',
    );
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
