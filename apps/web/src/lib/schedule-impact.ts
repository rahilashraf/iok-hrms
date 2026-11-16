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
