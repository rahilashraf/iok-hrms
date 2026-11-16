import { describe, expect, it } from 'vitest';
import {
  hasUnseenWarningSubject,
  changeOf,
  itemView,
  type PendingRow,
  planUnits,
  publicationWarnings,
  startedChange,
} from './publication-plan.js';

const NOW = new Date('2026-12-01T12:00:00Z');
let n = 0;
const id = () => `0196f1a0-0000-7000-8000-${String(++n).padStart(12, '0')}`;

function row(over: Partial<PendingRow> = {}): PendingRow {
  return {
    subject_type: 'OCCURRENCE',
    id: id(),
    program_id: 'p',
    assignment_id: 'a',
    person_id: 'person-1',
    slot_id: null,
    succeeds_id: null,
    series_key: null,
    local_date: new Date('2026-12-05T00:00:00Z'),
    local_start_time: new Date('1970-01-01T09:00:00Z'),
    local_end_time: new Date('1970-01-01T10:00:00Z'),
    label: null,
    status: 'DRAFT',
    revision: 1,
    published_revision: null,
    start_at: new Date('2026-12-05T14:00:00Z'),
    published_start_at: null,
    self_prepared: false,
    updated_at: NOW,
    publishable: true,
    changed_fields: [],
    ...over,
  };
}

describe('publication planning (Batch 3.2)', () => {
  it('a slot and its duties form one unit; ordinary duties are units of their own', () => {
    const slot = row({ subject_type: 'SLOT', person_id: null, assignment_id: null });
    slot.slot_id = slot.id;
    const holder = row({ slot_id: slot.id });
    const lone = row();
    const plan = planUnits([holder, lone, slot], null);
    expect(plan.units.map((u) => u.key).sort()).toEqual(
      [`slot:${slot.id}`, `occurrence:${lone.id}`].sort(),
    );
    const slotUnit = plan.units.find((u) => u.key === `slot:${slot.id}`);
    // The slot is listed before its duties.
    expect(slotUnit?.members.map((m) => m.id)).toEqual([slot.id, holder.id]);
  });

  it('a successor and its pending predecessor publish together', () => {
    const predecessor = row({ status: 'CANCELLED', published_revision: 2, revision: 3 });
    const successor = row({ succeeds_id: predecessor.id, assignment_id: 'b', person_id: 'p2' });
    const plan = planUnits([successor, predecessor], null);
    expect(plan.units).toHaveLength(1);
    expect(plan.units[0]?.members.map((m) => m.id).sort()).toEqual(
      [predecessor.id, successor.id].sort(),
    );
  });

  it('a unit with any member the caller may not publish is withheld whole, silently (F3)', () => {
    const slot = row({ subject_type: 'SLOT', person_id: null, publishable: true });
    slot.slot_id = slot.id;
    const hidden = row({ slot_id: slot.id, publishable: false });
    const visible = row({ slot_id: slot.id });
    const plan = planUnits([slot, hidden, visible], null);
    expect(plan.units).toEqual([]);
  });

  it('marks the units that involve the caller’s own Person (R6)', () => {
    const own = row({ person_id: 'me' });
    const other = row();
    const plan = planUnits([own, other], 'me');
    expect([...plan.selfUnits]).toEqual([`occurrence:${own.id}`]);
    expect(planUnits([own, other], null).selfUnits.size).toBe(0);
  });

  it('change kinds: never published → ADDED; cancelled → CANCELLED; otherwise CHANGED', () => {
    expect(changeOf(row())).toBe('ADDED');
    expect(changeOf(row({ status: 'CANCELLED', published_revision: 1, revision: 2 }))).toBe(
      'CANCELLED',
    );
    expect(changeOf(row({ status: 'PUBLISHED', published_revision: 2, revision: 3 }))).toBe(
      'CHANGED',
    );
  });

  it('a change has started when either the working or the published start has passed', () => {
    expect(startedChange(row(), NOW)).toBe(false);
    expect(startedChange(row({ start_at: NOW }), NOW)).toBe(true);
    expect(startedChange(row({ published_start_at: new Date('2026-12-01T11:00:00Z') }), NOW)).toBe(
      true,
    );
  });

  it('warnings: SELF_PREPARED and STARTED_DUTY_CHANGE list their subjects (owner decision W)', () => {
    const self = row({ self_prepared: true });
    const started = row({ start_at: new Date('2026-11-30T09:00:00Z') });
    expect(publicationWarnings([self, started, row()], NOW)).toEqual([
      { code: 'SELF_PREPARED', subjectIds: [self.id] },
      { code: 'STARTED_DUTY_CHANGE', subjectIds: [started.id] },
    ]);
    expect(publicationWarnings([row()], NOW)).toEqual([]);
  });

  it('a view never reports changed fields for an addition', () => {
    const added = itemView(row({ changed_fields: ['time'] }), 'u', NOW);
    expect(added).toMatchObject({ change: 'ADDED', changedFields: [], started: false });
    const changed = itemView(
      row({ status: 'PUBLISHED', published_revision: 2, revision: 3, changed_fields: ['time'] }),
      'u',
      NOW,
    );
    expect(changed.changedFields).toEqual(['time']);
  });
});

describe('publication units with coverage (Batch 3.4B)', () => {
  const base = {
    program_id: 'p',
    slot_id: null,
    succeeds_id: null,
    series_key: null,
    local_date: new Date('2027-01-10T00:00:00Z'),
    local_start_time: new Date('1970-01-01T09:00:00Z'),
    local_end_time: new Date('1970-01-01T10:00:00Z'),
    label: null,
    revision: 1,
    published_revision: null,
    start_at: new Date('2027-01-10T14:00:00Z'),
    published_start_at: null,
    self_prepared: false,
    updated_at: new Date(),
    publishable: true,
    changed_fields: [],
  };

  it('a request and its coverage join their duty; involvement covers the holder and the substitute', () => {
    const rows = [
      {
        ...base,
        subject_type: 'OCCURRENCE' as const,
        id: 'o1',
        assignment_id: 'a1',
        person_id: 'h',
        status: 'DRAFT',
      },
      {
        ...base,
        subject_type: 'COVERAGE_REQUIREMENT' as const,
        id: 'q1',
        assignment_id: 'a1',
        person_id: 'h',
        status: 'PUBLISHED',
        parent_occurrence_id: 'o1',
      },
      {
        ...base,
        subject_type: 'COVERAGE' as const,
        id: 'c1',
        assignment_id: 'a2',
        person_id: 's',
        other_person_id: 'h',
        status: 'DRAFT',
        parent_occurrence_id: 'o1',
      },
      // Coverage whose duty has no pending change still has the duty's unit key.
      {
        ...base,
        subject_type: 'COVERAGE' as const,
        id: 'c2',
        assignment_id: 'a2',
        person_id: 's',
        other_person_id: 'h2',
        status: 'DRAFT',
        parent_occurrence_id: 'o9',
      },
    ];
    const plan = planUnits(rows, 's');
    expect(plan.units.map((u) => [u.key, u.members.map((m) => m.id)])).toEqual([
      ['occurrence:o1', ['o1', 'q1', 'c1']],
      ['occurrence:o9', ['c2']],
    ]);
    expect([...plan.selfUnits].sort()).toEqual(['occurrence:o1', 'occurrence:o9']);
    expect([...planUnits(rows, 'h2').selfUnits]).toEqual(['occurrence:o9']);
    // A withheld member withholds its whole unit.
    expect(
      planUnits([...rows.slice(0, 2), { ...rows[2]!, publishable: false }], null).units,
    ).toEqual([]);
  });

  it('G7 L1: a warning subject not listed under the same code in the review is unseen', () => {
    const reviewed = [
      { code: 'OVERLAP_DIFFERENT_LOCATIONS' as const, subjectIds: ['a', 'b'] },
      { code: 'UNDELIVERABLE_RECIPIENTS' as const, subjectIds: ['p'] },
    ];
    expect(hasUnseenWarningSubject([], reviewed)).toBe(false);
    expect(
      hasUnseenWarningSubject(
        [{ code: 'OVERLAP_DIFFERENT_LOCATIONS', subjectIds: ['b'] }],
        reviewed,
      ),
    ).toBe(false);
    // A new subject under an acknowledged code, or a known subject under another code.
    expect(
      hasUnseenWarningSubject(
        [{ code: 'OVERLAP_DIFFERENT_LOCATIONS', subjectIds: ['b', 'c'] }],
        reviewed,
      ),
    ).toBe(true);
    expect(
      hasUnseenWarningSubject([{ code: 'UNDELIVERABLE_RECIPIENTS', subjectIds: ['a'] }], reviewed),
    ).toBe(true);
    expect(hasUnseenWarningSubject([{ code: 'SELF_PREPARED', subjectIds: ['p'] }], [])).toBe(true);
  });
});
