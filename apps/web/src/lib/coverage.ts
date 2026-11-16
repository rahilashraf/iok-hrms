import type {
  CoverageAssignment,
  CoverageCandidate,
  CoveragePayArrangement,
  CoverageReasonCategory,
  CoverageRefusalCode,
  CoverageRequirement,
  CoverageWarningCode,
} from '@iok/contracts';

/**
 * Batch 3.7 coverage display rules (P37-2): every state keeps its own wording, and nothing is
 * ever called "confirmed" before the API says it is published CONFIRMED. These functions only
 * describe what the API returned; they decide nothing.
 */

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export const REASON_CATEGORY_LABEL: Record<CoverageReasonCategory, string> = {
  UNAVAILABLE: 'Unavailable',
  ILLNESS: 'Illness',
  LEAVE: 'Leave',
  TRAINING: 'Training',
  OTHER: 'Other',
};

export const PAY_ARRANGEMENT_LABEL: Record<CoveragePayArrangement, string> = {
  INCLUDED_IN_SALARY: 'Included in salary',
  SEPARATELY_PAID: 'Paid separately',
  UNPAID_VOLUNTEER: 'Unpaid (volunteer)',
  TO_BE_DETERMINED: 'To be determined',
};

export const REFUSAL_LABEL: Record<CoverageRefusalCode, string> = {
  ASSIGNMENT_NOT_ACTIVE: 'The assignment is not active',
  ASSIGNMENT_NOT_CURRENT: 'The assignment does not cover this date',
  WRONG_PROGRAM: 'The assignment is in another program',
  SELF_COVERAGE: 'The holder cannot cover their own duty',
  VOLUNTEER_FOR_PAID: 'A volunteer cannot cover paid work',
  PROTECTED_PERSON_SLOT: 'Not allowed for this responsibility',
  SAFEGUARDING_REQUIREMENT_UNMET: 'A required qualification is not met',
  REQUIREMENT_UNCLASSIFIED: 'A requirement still needs classification',
};

export const COVERAGE_WARNING_LABEL: Record<CoverageWarningCode, { title: string; help: string }> =
  {
    ELIGIBILITY_ADVISORY_UNMET: {
      title: 'Advisory requirement not met',
      help: 'Allowed with an acknowledgement and a reason.',
    },
    QUALIFICATION_EXPIRING: {
      title: 'Qualification expiring soon',
      help: 'It expires within 30 days. Allowed with an acknowledgement and a reason.',
    },
    POSITION_DIFFERENT: {
      title: 'Different position',
      help: 'The substitute normally works in another position. Allowed with an acknowledgement and a reason.',
    },
  };

export interface StateMeta {
  readonly label: string;
  readonly tone: Tone;
  readonly help: string;
}

/** The request's state as a manager should read it (P37-2). */
export function requirementState(q: CoverageRequirement): StateMeta {
  switch (q.releaseState) {
    case 'EXPLORING':
      return {
        label: 'Exploring cover',
        tone: 'info',
        help: 'The holder is still responsible. Candidates may be proposed; nobody is released.',
      };
    case 'RELEASED':
      return q.published?.releaseState === 'RELEASED'
        ? {
            label: 'Released',
            tone: 'warning',
            help: 'The holder is released from this time. Uncovered parts need a substitute.',
          }
        : {
            label: 'Release not yet published',
            tone: 'warning',
            help: 'The holder stays responsible until the release is published.',
          };
    case 'WITHDRAWN':
      return { label: 'Withdrawn', tone: 'neutral', help: 'No cover is needed any more.' };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'neutral', help: 'The duty was cancelled.' };
    case 'SUPERSEDED':
      return {
        label: 'Replaced',
        tone: 'neutral',
        help: 'A workforce change replaced this request.',
      };
  }
}

/** A coverage row's state. "Confirmed" only when published CONFIRMED and not being released. */
export function coverageState(c: CoverageAssignment): StateMeta {
  switch (c.status) {
    case 'PROPOSED':
      return {
        label: 'Proposed',
        tone: 'info',
        help: 'A possible substitute while exploring. Not assigned.',
      };
    case 'DRAFT':
      return {
        label: 'Draft — not confirmed',
        tone: 'info',
        help: 'Prepared. It is confirmed only when published.',
      };
    case 'CONFIRMED':
      return c.publishedStatus === 'CONFIRMED'
        ? { label: 'Confirmed', tone: 'success', help: 'Published and assigned to the substitute.' }
        : { label: 'Awaiting publication', tone: 'info', help: 'Confirmed once published.' };
    case 'RELEASED':
      return c.publishedStatus === 'CONFIRMED'
        ? {
            label: 'Release pending',
            tone: 'warning',
            help: 'Still confirmed for the substitute until the release is published.',
          }
        : {
            label: 'Substitute released',
            tone: 'neutral',
            help: 'This cover ended; the time is open again.',
          };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'neutral', help: 'Not used.' };
    case 'SUPERSEDED':
      return { label: 'Replaced', tone: 'neutral', help: 'A workforce change replaced it.' };
  }
}

/** Live coverage worth listing (cancelled and superseded rows are history). */
export function liveCoverage(q: CoverageRequirement): CoverageAssignment[] {
  return q.coverage.filter((c) => c.status !== 'CANCELLED' && c.status !== 'SUPERSEDED');
}

/**
 * Whether a release is in force (published), whatever the working copy now says; otherwise the
 * holder is still responsible.
 */
export function releasePublished(q: CoverageRequirement): boolean {
  return q.published?.releaseState === 'RELEASED';
}

const FILL_TEXT = {
  OPEN: 'Uncovered',
  PARTIALLY_COVERED: 'Partly covered',
  COVERED: 'Covered',
} as const;

/**
 * The published fill (what is in force now). Only a published release can leave time uncovered,
 * so only this label uses the danger tone (re-review L3: the working fill never raises the alarm).
 */
export function fillLabel(q: CoverageRequirement): StateMeta | null {
  if (!releasePublished(q) || !q.published?.fill) return null;
  switch (q.published.fill) {
    case 'OPEN':
      return { label: FILL_TEXT.OPEN, tone: 'danger', help: 'Nobody covers this time.' };
    case 'PARTIALLY_COVERED':
      return {
        label: FILL_TEXT.PARTIALLY_COVERED,
        tone: 'warning',
        help: 'Some of the time is uncovered.',
      };
    case 'COVERED':
      return { label: FILL_TEXT.COVERED, tone: 'success', help: 'The whole time is covered.' };
  }
}

/**
 * The working fill, shown only when it differs from what is published (UX review #6): before
 * publication the holder or the current cover stays responsible, so it is never an alarm.
 */
export function pendingFillLabel(q: CoverageRequirement): StateMeta | null {
  if (q.releaseState !== 'RELEASED' || q.fill === null) return null;
  if (!workingDiffers(q)) return null;
  return {
    label: `${FILL_TEXT[q.fill]} once published`,
    tone: q.fill === 'COVERED' ? 'info' : 'warning',
    help: 'Takes effect when the changes are published.',
  };
}

/** Whether the working fill or gaps differ from the published ones. */
export function workingDiffers(q: CoverageRequirement): boolean {
  if (!releasePublished(q)) return q.releaseState === 'RELEASED';
  if (q.releaseState !== 'RELEASED') return true;
  const gaps = (l: readonly { startAt: string; endAt: string }[]) =>
    l.map((i) => `${i.startAt}/${i.endAt}`).join(',');
  return q.published?.fill !== q.fill || gaps(q.published?.uncovered ?? []) !== gaps(q.uncovered);
}

/** Requests whose published release leaves time uncovered (the board's alarm count). */
export function publishedGap(q: CoverageRequirement): boolean {
  return releasePublished(q) && (q.published?.fill ?? 'COVERED') !== 'COVERED';
}

export type CandidateClass = 'eligible' | 'warnings' | 'blocked' | 'unavailable' | 'overlap';

export const CANDIDATE_CLASS: Record<CandidateClass, StateMeta> = {
  eligible: { label: 'Eligible', tone: 'success', help: 'Can be assigned.' },
  warnings: {
    label: 'Eligible with warnings',
    tone: 'warning',
    help: 'Needs an acknowledgement and a reason.',
  },
  blocked: { label: 'Not eligible', tone: 'danger', help: 'Cannot be assigned.' },
  unavailable: {
    label: 'Unavailable',
    tone: 'neutral',
    help: 'Already has a duty on this assignment at that time.',
  },
  overlap: {
    label: 'Needs overlap approval',
    tone: 'warning',
    help: 'Busy elsewhere at that time. Publishing needs an approved overlap.',
  },
};

/**
 * The picker's classes (P37-4), from the API's fields only. Refusals win (nothing overrides a
 * safeguarding or structural refusal), then availability, then unapproved overlaps, then
 * warnings.
 */
export function candidateClass(c: CoverageCandidate): CandidateClass {
  if (c.eligibility.refusals.length > 0) return 'blocked';
  if (c.unavailable) return 'unavailable';
  if (c.conflicts.some((x) => !x.authorized)) return 'overlap';
  if (c.eligibility.warnings.length > 0) return 'warnings';
  return 'eligible';
}

/** Whether the picker allows choosing a candidate (the API re-checks everything). */
export function selectable(c: CoverageCandidate): boolean {
  const k = candidateClass(c);
  return k !== 'blocked' && k !== 'unavailable';
}

/** `HH:MM–HH:MM` for an interval; the end may be on the next day for overnight duties. */
export function intervalText(i: { localStartTime: string; localEndTime: string }): string {
  return `${i.localStartTime}–${i.localEndTime}${i.localEndTime <= i.localStartTime ? ' (next day)' : ''}`;
}
