import { describe, expect, it } from 'vitest';
import {
  assignmentChangeRanges,
  type FactsSnapshot,
  materiallyChanged,
  spanPersons,
  spansOf,
} from './schedule-evidence.js';

/** Batch 4.5B-1: the pure parts of the recompute producers (OPEN-DECISIONS §0j). */
describe('schedule evidence helpers', () => {
  const span = (occurrenceId: string, personId: string, s: number, e: number) => ({
    occurrenceId,
    personId,
    start: new Date(s),
    end: new Date(e),
  });
  const snap = (entries: [string, string, ReturnType<typeof span>[]][]): FactsSnapshot => ({
    keys: new Map(entries.map(([id, key]) => [id, key])),
    spans: new Map(entries.map(([id, , spans]) => [id, spans])),
  });

  describe('assignmentChangeRanges (Q7 requirement, AT31)', () => {
    const base = { start: '2027-06-01', end: null as string | null, status: 'ACTIVE' };

    it('an unchanged assignment affects nothing', () => {
      expect(assignmentChangeRanges(base, base)).toEqual([]);
    });

    it('an end set or moved back covers the days between the old and new end', () => {
      expect(assignmentChangeRanges(base, { ...base, end: '2027-06-10' })).toEqual([
        { from: '2027-06-10', to: null },
      ]);
      expect(
        assignmentChangeRanges({ ...base, end: '2027-06-20' }, { ...base, end: '2027-06-10' }),
      ).toEqual([{ from: '2027-06-10', to: '2027-06-20' }]);
    });

    it('a start moved later or earlier covers the days between', () => {
      expect(assignmentChangeRanges(base, { ...base, start: '2027-06-05' })).toEqual([
        { from: '2027-06-01', to: '2027-06-05' },
      ]);
      expect(assignmentChangeRanges(base, { ...base, start: '2027-05-20' })).toEqual([
        { from: '2027-05-20', to: '2027-06-01' },
      ]);
    });

    it('a cancellation covers the whole old period', () => {
      expect(
        assignmentChangeRanges(
          { ...base, end: '2027-06-30' },
          { ...base, end: '2027-06-30', status: 'CANCELLED' },
        ),
      ).toEqual([{ from: '2027-06-01', to: '2027-06-30' }]);
    });

    it('a context change (program or position) covers every day from its instant', () => {
      expect(assignmentChangeRanges(base, base, '2027-06-12')).toEqual([
        { from: '2027-06-12', to: null },
      ]);
    });
  });

  describe('materiallyChanged and spans (P4-D20 option B, Q8)', () => {
    it('only a different fingerprint is material (a label or revision never reaches it)', () => {
      const before = snap([
        ['a', 'k1', [span('a', 'p1', 0, 10)]],
        ['b', 'k2', [span('b', 'p2', 0, 10)]],
      ]);
      const after = snap([
        ['a', 'k1', [span('a', 'p1', 0, 10)]],
        ['b', 'k3', [span('b', 'p3', 5, 10)]],
      ]);
      expect(materiallyChanged(before, after)).toEqual(['b']);
    });

    it('an occurrence present on one side only is changed', () => {
      expect(materiallyChanged(snap([]), snap([['n', 'k', []]]))).toEqual(['n']);
    });

    it('old and new spans are both kept (previous and new holders and substitutes)', () => {
      const before = snap([['b', 'k2', [span('b', 'p2', 0, 10)]]]);
      const after = snap([['b', 'k3', [span('b', 'p3', 5, 10), span('b', 'p4', 5, 8)]]]);
      const spans = spansOf(['b'], before, after);
      expect(spans.map((x) => x.personId)).toEqual(['p2', 'p3', 'p4']);
      expect(spanPersons(spans)).toEqual(['p2', 'p3', 'p4']);
    });
  });
});
