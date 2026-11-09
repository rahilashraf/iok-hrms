import { addDays, daysBetween, isoWeekday } from './wall-time.js';

/**
 * Structured weekly recurrence (Phase 3, Batch 3.1A; ARCHITECTURE §2.1, decision S2).
 *
 * A rule selects local dates: ISO weekdays (1 = Monday … 7 = Sunday), every `intervalWeeks`
 * (1–4) weeks counted from the week containing `anchorDate` (weeks start on Monday), between
 * `startDate` and `endDate` (inclusive; open-ended when null). It is pure: no time zone and no
 * database are involved, because dates here are calendar dates.
 */
export interface WeeklyRule {
  readonly weekdays: readonly number[];
  readonly intervalWeeks: number;
  readonly anchorDate: string;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** The Monday of the ISO week containing `date`. */
export function weekStart(date: string): string {
  return addDays(date, 1 - isoWeekday(date));
}

/** Whether `date` is selected by `rule` (ignoring the start and end dates). */
export function matchesPattern(rule: WeeklyRule, date: string): boolean {
  if (!rule.weekdays.includes(isoWeekday(date))) return false;
  const weeks = daysBetween(weekStart(rule.anchorDate), weekStart(date)) / 7;
  return ((weeks % rule.intervalWeeks) + rule.intervalWeeks) % rule.intervalWeeks === 0;
}

/**
 * The rule's dates within `[from, to]` (both inclusive), clipped to the rule's own start and end,
 * in ascending order. `to < from` (or a range outside the rule) yields nothing.
 */
export function expandRule(rule: WeeklyRule, from: string, to: string): string[] {
  const first = from > rule.startDate ? from : rule.startDate;
  const last = rule.endDate !== null && rule.endDate < to ? rule.endDate : to;
  const out: string[] = [];
  if (last < first) return out;
  for (let d = first; d <= last; d = addDays(d, 1)) {
    if (matchesPattern(rule, d)) out.push(d);
  }
  return out;
}

/** Whether a rule is well formed (the API validates the same, this guards the pure layer). */
export function ruleProblems(rule: WeeklyRule): string[] {
  const problems: string[] = [];
  if (rule.weekdays.length === 0) problems.push('weekdays must not be empty');
  if (new Set(rule.weekdays).size !== rule.weekdays.length) problems.push('weekdays repeat');
  if (rule.weekdays.some((w) => !Number.isInteger(w) || w < 1 || w > 7)) {
    problems.push('weekdays must be 1–7');
  }
  if (!Number.isInteger(rule.intervalWeeks) || rule.intervalWeeks < 1 || rule.intervalWeeks > 4) {
    problems.push('intervalWeeks must be 1–4');
  }
  if (rule.endDate !== null && rule.endDate < rule.startDate) {
    problems.push('endDate must not be before startDate');
  }
  return problems;
}
