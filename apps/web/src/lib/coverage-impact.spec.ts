import type {
  CoverageAssignment,
  CoverageCandidate,
  CoverageRequirement,
  Notification,
  ScheduleImpactPreview,
} from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  candidateClass,
  coverageState,
  fillLabel,
  pendingFillLabel,
  publishedGap,
  workingDiffers,
  intervalText,
  liveCoverage,
  requirementState,
  selectable,
} from './coverage';
import { notificationHref, notificationText } from './notifications';
import { buildResolution, EMPTY_CHOICES, impactGroups, needsOf } from './schedule-impact';

const iv = {
  startAt: '2026-12-01T14:00:00.000Z',
  endAt: '2026-12-01T17:00:00.000Z',
  localStartTime: '09:00',
  localEndTime: '12:00',
};
const eligibility = {
  enforcement: 'NOT_ACTIVE' as const,
  refusals: [],
  warnings: [],
  findings: [],
  positionDifferent: false,
};

function cover(over: Partial<CoverageAssignment>): CoverageAssignment {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    requirementId: '00000000-0000-4000-8000-000000000002',
    occurrenceId: '00000000-0000-4000-8000-000000000003',
    programId: '00000000-0000-4000-8000-000000000004',
    substituteAssignmentId: null,
    substitute: null,
    substituteWithheld: false,
    interval: iv,
    status: 'DRAFT',
    publishedStatus: null,
    pending: true,
    revision: 1,
    publishedRevision: null,
    payArrangement: null,
    termsWithheld: true,
    selfPrepared: false,
    eligibility: null,
    conflicts: null,
    undeliverable: null,
    version: 1,
    ...over,
  };
}

function request(over: Partial<CoverageRequirement>): CoverageRequirement {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    occurrenceId: '00000000-0000-4000-8000-000000000003',
    programId: '00000000-0000-4000-8000-000000000004',
    holderAssignmentId: '00000000-0000-4000-8000-000000000011',
    holder: { personId: '00000000-0000-4000-8000-000000000012', displayName: 'Synthetic Holder' },
    localDate: '2026-12-01',
    interval: iv,
    releaseState: 'EXPLORING',
    fill: null,
    uncovered: [],
    published: null,
    pending: true,
    reasonCategory: null,
    selfPrepared: false,
    revision: 1,
    publishedRevision: null,
    coverage: [],
    undeliverable: null,
    version: 1,
    ...over,
  };
}

function candidate(over: Partial<CoverageCandidate>): CoverageCandidate {
  return {
    assignmentId: '00000000-0000-4000-8000-000000000020',
    person: { personId: '00000000-0000-4000-8000-000000000021', displayName: 'Synthetic Sub' },
    kind: 'SUPPLY_POOL',
    positionId: '00000000-0000-4000-8000-000000000022',
    eligibility,
    unavailable: false,
    conflicts: [],
    ...over,
  };
}

describe('coverage states (P37-2: never conflated)', () => {
  it('explores without releasing; a release is effective only once published', () => {
    expect(requirementState(request({ releaseState: 'EXPLORING' })).label).toBe('Exploring cover');
    expect(requirementState(request({ releaseState: 'EXPLORING' })).help).toMatch(
      /still responsible/,
    );
    expect(requirementState(request({ releaseState: 'RELEASED' })).label).toBe(
      'Release not yet published',
    );
    expect(
      requirementState(
        request({
          releaseState: 'RELEASED',
          published: { releaseState: 'RELEASED', fill: 'OPEN', uncovered: [] },
        }),
      ).label,
    ).toBe('Released');
  });

  it('calls coverage confirmed only when published CONFIRMED', () => {
    expect(coverageState(cover({ status: 'DRAFT' })).label).toBe('Draft — not confirmed');
    expect(coverageState(cover({ status: 'PROPOSED' })).label).toBe('Proposed');
    expect(coverageState(cover({ status: 'CONFIRMED', publishedStatus: null })).label).not.toMatch(
      /^Confirmed$/,
    );
    expect(coverageState(cover({ status: 'CONFIRMED', publishedStatus: 'CONFIRMED' })).label).toBe(
      'Confirmed',
    );
    expect(coverageState(cover({ status: 'RELEASED', publishedStatus: 'CONFIRMED' })).label).toBe(
      'Release pending',
    );
  });

  it('fill labels apply to released requests only; history rows are hidden', () => {
    expect(fillLabel(request({ releaseState: 'EXPLORING', fill: null }))).toBeNull();
    // Before the release is published the holder is still responsible: no alarm, a future gap.
    const unpublished = request({ releaseState: 'RELEASED', fill: 'PARTIALLY_COVERED' });
    expect(fillLabel(unpublished)).toBeNull();
    expect(pendingFillLabel(unpublished)).toMatchObject({
      label: 'Partly covered once published',
      tone: 'warning',
    });
    expect(publishedGap(unpublished)).toBe(false);
    // Published: the alarm follows the published fill, never the working one (re-review L3).
    const gap = {
      startAt: '2026-12-10T15:00:00Z',
      endAt: '2026-12-10T16:00:00Z',
      localStartTime: '10:00',
      localEndTime: '11:00',
    };
    const published = {
      releaseState: 'RELEASED' as const,
      fill: 'COVERED' as const,
      uncovered: [],
    };
    const staged = request({ releaseState: 'RELEASED', fill: 'OPEN', uncovered: [gap], published });
    expect(fillLabel(staged)).toMatchObject({ label: 'Covered', tone: 'success' });
    expect(pendingFillLabel(staged)?.label).toBe('Uncovered once published');
    expect(publishedGap(staged)).toBe(false);
    const open = { ...published, fill: 'OPEN' as const, uncovered: [gap] };
    const live = request({
      releaseState: 'RELEASED',
      fill: 'OPEN',
      uncovered: [gap],
      published: open,
    });
    expect(fillLabel(live)).toMatchObject({ label: 'Uncovered', tone: 'danger' });
    expect(pendingFillLabel(live)).toBeNull();
    expect(workingDiffers(live)).toBe(false);
    expect(publishedGap(live)).toBe(true);
    // A published release withdrawn in the working copy still shows the gap in force.
    const withdrawn = request({ releaseState: 'WITHDRAWN', fill: null, published: open });
    expect(fillLabel(withdrawn)?.label).toBe('Uncovered');
    expect(workingDiffers(withdrawn)).toBe(true);
    const q = request({
      coverage: [
        cover({ status: 'CANCELLED' }),
        cover({ id: '00000000-0000-4000-8000-0000000000aa' }),
      ],
    });
    expect(liveCoverage(q)).toHaveLength(1);
  });

  it('marks overnight intervals', () => {
    expect(intervalText({ localStartTime: '22:00', localEndTime: '02:00' })).toBe(
      '22:00–02:00 (next day)',
    );
    expect(intervalText({ localStartTime: '09:00', localEndTime: '12:00' })).toBe('09:00–12:00');
  });
});

describe('candidate classes (P37-4)', () => {
  it('refusals win; unavailable and refused cannot be chosen', () => {
    const refused = candidate({
      eligibility: {
        ...eligibility,
        refusals: ['SAFEGUARDING_REQUIREMENT_UNMET'],
        warnings: ['POSITION_DIFFERENT'],
      },
      unavailable: true,
    });
    expect(candidateClass(refused)).toBe('blocked');
    expect(selectable(refused)).toBe(false);
    expect(candidateClass(candidate({ unavailable: true }))).toBe('unavailable');
    expect(selectable(candidate({ unavailable: true }))).toBe(false);
  });

  it('an unapproved conflict needs overlap approval; warnings need acknowledgement', () => {
    const busy = candidate({
      conflicts: [{ startAt: iv.startAt, endAt: iv.endAt, authorized: false }],
    });
    expect(candidateClass(busy)).toBe('overlap');
    expect(selectable(busy)).toBe(true);
    expect(
      candidateClass(
        candidate({ conflicts: [{ startAt: iv.startAt, endAt: iv.endAt, authorized: true }] }),
      ),
    ).toBe('eligible');
    expect(
      candidateClass(
        candidate({ eligibility: { ...eligibility, warnings: ['QUALIFICATION_EXPIRING'] } }),
      ),
    ).toBe('warnings');
  });
});

describe('workforce-impact resolution (P37-5)', () => {
  const preview = (
    counts: Partial<ScheduleImpactPreview['counts']>,
    extra: Partial<ScheduleImpactPreview> = {},
  ): ScheduleImpactPreview => ({
    assignmentId: '00000000-0000-4000-8000-000000000030',
    change: 'END',
    date: '2026-12-01',
    toProgramId: null,
    impactToken: 't',
    detailed: true,
    counts: {
      uncovered: 0,
      started: 0,
      slotDuties: 0,
      templates: 0,
      partlyCovered: 0,
      fullyCovered: 0,
      providedCoverage: 0,
      attendanceDaysAffected: 0,
      ...counts,
    },
    categories: { H1: [], H2: [], H3: [], S1: [], T: [] },
    blockedByStartedDuties: false,
    undeliverable: { count: 0, people: [] },
    ...extra,
  });

  it('offers only the categories that are present', () => {
    const n = needsOf([preview({ uncovered: 2, fullyCovered: 1 })], null, {});
    expect(n).toMatchObject({
      uncovered: true,
      fully: true,
      partly: false,
      provided: false,
      transfer: false,
      undeliverable: false,
    });
    expect(
      needsOf([preview({}, { undeliverable: { count: 1, people: [] } })], null, {}).undeliverable,
    ).toBe(true);
    // The API's validation path forces a category the preview did not show.
    expect(needsOf([], null, { provided: true }).provided).toBe(true);
  });

  it('requires a choice per category and a target for REASSIGN', () => {
    const needs = needsOf([preview({ uncovered: 1, providedCoverage: 1 })], null, {});
    expect(buildResolution('tok', needs, EMPTY_CHOICES)).toEqual({
      missing: 'Choose what happens to the affected duties.',
    });
    expect(buildResolution('tok', needs, { ...EMPTY_CHOICES, uncovered: 'REASSIGN' })).toEqual({
      missing: 'Choose who takes over the affected duties.',
    });
    const ok = buildResolution('tok', needs, {
      ...EMPTY_CHOICES,
      uncovered: 'REASSIGN',
      uncoveredTarget: 'a1',
      provided: 'RELEASE',
    });
    expect(ok).toEqual({
      resolution: {
        impactToken: 'tok',
        uncovered: { action: 'REASSIGN', toAssignmentId: 'a1' },
        providedCoverage: { action: 'RELEASE' },
      },
    });
  });

  it('a transfer may move duties with the assignment (slot duties still need a choice)', () => {
    const needs = needsOf(
      [preview({ uncovered: 2, slotDuties: 1 }, { change: 'TRANSFER' })],
      null,
      {},
      // P38C-T2 = Option B: the slot choice belongs to Move, so it appears once Move is chosen.
      'MOVE',
    );
    expect(needs.transfer && needs.slot).toBe(true);
    expect(buildResolution('t', needs, { ...EMPTY_CHOICES, transfer: 'MOVE' })).toEqual({
      missing: 'Choose what happens to the timetable (slot) duties.',
    });
    expect(
      buildResolution('t', needs, { ...EMPTY_CHOICES, transfer: 'MOVE', slot: 'CANCEL' }),
    ).toEqual({
      resolution: {
        impactToken: 't',
        transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
        slotDuties: { action: 'CANCEL' },
      },
    });
  });

  it('the undeliverable acknowledgement is required when listed, and only then sent', () => {
    const needs = needsOf(
      [preview({ uncovered: 1 }, { undeliverable: { count: 1, people: [] } })],
      null,
      {},
    );
    expect(buildResolution('t', needs, { ...EMPTY_CHOICES, uncovered: 'CANCEL' })).toEqual({
      missing: 'Acknowledge that some people will not see the notice.',
    });
    expect(
      buildResolution('t', needs, {
        ...EMPTY_CHOICES,
        uncovered: 'CANCEL',
        ackUndeliverable: true,
      }),
    ).toEqual({
      resolution: {
        impactToken: 't',
        uncovered: { action: 'CANCEL' },
        acknowledgeWarnings: ['UNDELIVERABLE_RECIPIENTS'],
      },
    });
  });
});

describe('notification wording (P37-8)', () => {
  const base: Notification = {
    id: '00000000-0000-4000-8000-000000000040',
    kind: 'COVERAGE_ASSIGNED',
    createdAt: '2026-11-16T12:00:00.000Z',
    readAt: null,
    security: null,
    details: {
      localDate: '2026-12-01',
      localStartTime: '09:00',
      localEndTime: '12:00',
      programName: 'Synthetic School',
      label: null,
      people: ['Synthetic Holder', null],
    },
    detailsWithheld: false,
    link: { kind: 'MY_SCHEDULE', from: '2026-12-01', to: '2026-12-01' },
  };

  it('names only what the API gives and links to one’s own schedule', () => {
    expect(notificationText(base)).toMatch(/covering for Synthetic Holder$/);
    expect(notificationText(base)).not.toMatch(/null/);
    expect(notificationHref(base)).toBe('/my-schedule?from=2026-12-01&to=2026-12-01');
  });

  it('is neutral when details are withheld', () => {
    const withheld = { ...base, details: null, detailsWithheld: true };
    expect(notificationText(withheld)).toBe(
      'There is an update to your schedule. Open My Schedule to see it.',
    );
    expect(notificationText(withheld)).not.toMatch(/Synthetic/);
    expect(notificationHref({ ...base, link: null })).toBe('/my-schedule');
  });

  describe('P38C-T2 = Option B: a transfer combined with a date change', () => {
    const preview = (
      counts: Partial<ScheduleImpactPreview['counts']>,
      extra: Partial<ScheduleImpactPreview> = {},
    ): ScheduleImpactPreview => ({
      assignmentId: '00000000-0000-4000-8000-000000000030',
      change: 'END',
      date: '2026-12-01',
      toProgramId: null,
      impactToken: 't',
      detailed: true,
      counts: {
        uncovered: 0,
        started: 0,
        slotDuties: 0,
        templates: 0,
        partlyCovered: 0,
        fullyCovered: 0,
        providedCoverage: 0,
        attendanceDaysAffected: 0,
        ...counts,
      },
      categories: { H1: [], H2: [], H3: [], S1: [], T: [] },
      blockedByStartedDuties: false,
      undeliverable: { count: 0, people: [] },
      ...extra,
    });
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const item = (n: number, slot = false) => ({
      occurrenceId: id(n),
      assignmentId: id(30),
      programId: id(40),
      slotId: slot ? id(50) : null,
      localDate: '2026-12-01',
      localStartTime: '09:00',
      localEndTime: '10:00',
      status: 'DRAFT' as const,
      published: false,
      pendingChange: false,
      started: false,
    });
    const categories = (h1: number[], h2: number[] = [], slots: number[] = []) => ({
      H1: [...h1.map((n) => item(n)), ...slots.map((n) => item(n, true))],
      H2: h2.map((n) => item(n)),
      H3: [],
      S1: [],
      T: [],
    });
    // Duties 1–3 and slot duty 9 are within the new dates; 4–5 are after the new end (listed in
    // both previews); 6 is partly covered after the end.
    const transfer = preview(
      { uncovered: 6, partlyCovered: 1, slotDuties: 1 },
      { change: 'TRANSFER', categories: categories([1, 2, 3, 4, 5], [6], [9]) },
    );
    const end = preview(
      { uncovered: 2, partlyCovered: 1 },
      { change: 'END', categories: categories([4, 5], [6]) },
    );

    it('groups each duty once: transfer-only versus outside the new dates', () => {
      expect(impactGroups([transfer, end])).toEqual({
        transferOnly: 4,
        transferOnlySlot: 1,
        dated: { H1: 2, H2: 1, H3: 0 },
        all: { H1: 6, H2: 1, H3: 0 },
      });
    });

    it('with Move, uncovered and partlyCovered cover only the duties outside the new dates; slot duties need slotDuties', () => {
      const before = needsOf([transfer, end], null, {});
      expect(before).toMatchObject({ transfer: true, uncovered: true, partly: true, slot: false });
      expect(buildResolution('t', before, EMPTY_CHOICES)).toEqual({
        missing: 'Choose whether the duties move with the assignment.',
      });
      const choices = { ...EMPTY_CHOICES, transfer: 'MOVE' as const };
      const needs = needsOf([transfer, end], null, {}, 'MOVE');
      expect(needs).toMatchObject({ uncovered: true, partly: true, slot: true });
      expect(buildResolution('t', needs, choices)).toEqual({
        missing: 'Choose what happens to the duties outside the new dates.',
      });
      expect(
        buildResolution('t', needs, {
          ...choices,
          uncovered: 'REASSIGN',
          uncoveredTarget: 'a2',
          slot: 'CANCEL',
          partly: 'CANCEL',
        }),
      ).toEqual({
        resolution: {
          impactToken: 't',
          uncovered: { action: 'REASSIGN', toAssignmentId: 'a2' },
          transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
          slotDuties: { action: 'CANCEL' },
          partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: { action: 'CANCEL' } },
        },
      });
    });

    it('without Move, one choice covers every duty; slotDuties is never sent', () => {
      const needs = needsOf([transfer, end], null, {}, 'UNCOVERED');
      expect(needs).toMatchObject({ uncovered: true, partly: true, slot: false });
      expect(
        buildResolution('t', needs, {
          ...EMPTY_CHOICES,
          transfer: 'UNCOVERED',
          uncovered: 'CANCEL',
          partly: 'CANCEL',
          slot: 'CANCEL',
        }),
      ).toEqual({
        resolution: {
          impactToken: 't',
          uncovered: { action: 'CANCEL' },
          partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: { action: 'CANCEL' } },
        },
      });
    });

    it('a single transfer with Move sends no unused field (the API refuses them)', () => {
      const single = preview(
        { uncovered: 2, partlyCovered: 1 },
        { change: 'TRANSFER', categories: categories([1, 2], [6]) },
      );
      const needs = needsOf([single], null, {}, 'MOVE');
      expect(needs).toMatchObject({ uncovered: false, partly: false, slot: false });
      expect(buildResolution('t', needs, { ...EMPTY_CHOICES, transfer: 'MOVE' })).toEqual({
        resolution: { impactToken: 't', transfer: { action: 'MOVE_WITH_ASSIGNMENT' } },
      });
    });

    it('a duty whose cancellation is already pending is not counted (security re-review N1)', () => {
      const pending = { ...item(7, true), status: 'CANCELLED' as const };
      const t = preview(
        { uncovered: 2, slotDuties: 1 },
        {
          change: 'TRANSFER',
          categories: { H1: [item(1), pending], H2: [], H3: [], S1: [], T: [] },
        },
      );
      expect(impactGroups([t])).toMatchObject({ transferOnly: 1, transferOnlySlot: 0 });
      expect(needsOf([t], null, {}, 'MOVE').slot).toBe(false);
    });

    it('counts-only previews: duties after the end are not counted twice; slot needs come from the API', () => {
      const t = preview({ uncovered: 5, slotDuties: 1 }, { change: 'TRANSFER' });
      const e = preview({ uncovered: 2 }, { change: 'END' });
      expect(impactGroups([t, e])).toMatchObject({
        transferOnly: 3,
        transferOnlySlot: 0,
        dated: { H1: 2, H2: 0, H3: 0 },
        all: { H1: 5, H2: 0, H3: 0 },
      });
      expect(needsOf([t, e], null, { slot: true }, 'MOVE').slot).toBe(true);
    });

    it('no previews (failed): Move needs uncovered only when the dates change too (UX review #1)', () => {
      const summary = { occurrences: 3, change: 'TRANSFER' } as Parameters<typeof needsOf>[1];
      expect(needsOf([], summary, {}, 'MOVE', false).uncovered).toBe(false);
      expect(needsOf([], summary, {}, 'MOVE', true).uncovered).toBe(true);
      expect(needsOf([], summary, {}, 'UNCOVERED', false).uncovered).toBe(true);
      // A field the API refused as "not used" is forced off.
      expect(needsOf([], summary, { uncovered: false }, 'MOVE', true).uncovered).toBe(false);
    });

    it('no transfer choice when every affected duty is outside the new dates', () => {
      const all = preview({ uncovered: 2 }, { change: 'TRANSFER', categories: categories([4, 5]) });
      expect(needsOf([all, end], null, {}).transfer).toBe(false);
    });
  });
});
