import { overlapSchema } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { differentLocations, type OverlapRow } from './overlap-detection.js';
import { OverlapService } from './overlap.service.js';

const X = '0196f1a0-0000-7000-8000-000000000001';
const Y = '0196f1a0-0000-7000-8000-000000000002';
const AUTH = '0196f1a0-0000-7000-8000-0000000000a1';

function row(over: Partial<OverlapRow> = {}): OverlapRow {
  return {
    person_id: '0196f1a0-0000-7000-8000-0000000000f1',
    x_id: X,
    y_id: Y,
    x_kind: 'OCCURRENCE',
    y_kind: 'OCCURRENCE',
    x_assignment: '0196f1a0-0000-7000-8000-0000000000b1',
    y_assignment: '0196f1a0-0000-7000-8000-0000000000b2',
    x_program: '0196f1a0-0000-7000-8000-0000000000c1',
    y_program: '0196f1a0-0000-7000-8000-0000000000c2',
    x_date: new Date('2026-12-05T00:00:00Z'),
    y_date: new Date('2026-12-05T00:00:00Z'),
    x_start: new Date('2026-12-05T14:00:00Z'),
    x_end: new Date('2026-12-05T17:00:00Z'),
    y_start: new Date('2026-12-05T16:00:00Z'),
    y_end: new Date('2026-12-05T18:00:00Z'),
    x_location: '0196f1a0-0000-7000-8000-0000000000d1',
    y_location: '0196f1a0-0000-7000-8000-0000000000d2',
    x_slot: null,
    y_slot: null,
    x_label: 'Synthetic Grade 4',
    y_label: 'Synthetic secret circle',
    overlap_start: new Date('2026-12-05T16:00:00Z'),
    overlap_end: new Date('2026-12-05T17:00:00Z'),
    authorization_id: AUTH,
    ...over,
  };
}

type Access = Map<string, { visible: boolean; working: boolean }>;
const access = (
  x: readonly [boolean, boolean] | null,
  y: readonly [boolean, boolean] | null,
): Access => {
  const m: Access = new Map();
  if (x) m.set(X, { visible: x[0], working: x[1] });
  if (y) m.set(Y, { visible: y[0], working: y[1] });
  return m;
};

describe('OverlapService.project (S29, O3)', () => {
  it('shows both sides, the authorization and the location comparison when both are visible', () => {
    const [o] = OverlapService.project([row()], 'WORKING', access([true, true], [true, true]));
    expect(overlapSchema.parse(o)).toMatchObject({
      status: 'AUTHORIZED',
      authorizationId: AUTH,
      differentLocations: true,
      overlapStartAt: '2026-12-05T16:00:00.000Z',
      overlapEndAt: '2026-12-05T17:00:00.000Z',
      a: { visibility: 'FULL', occurrenceId: X, label: 'Synthetic Grade 4' },
      b: { visibility: 'FULL', occurrenceId: Y, label: 'Synthetic secret circle' },
    });
  });

  it('shows the hidden side as BUSY with nothing else, to a manager of the visible side', () => {
    for (const [x, y, busy] of [
      [[true, true], [false, false], 'b'],
      [[false, false], [true, true], 'a'],
      [[true, true], null, 'b'],
    ] as const) {
      const out = OverlapService.project([row()], 'WORKING', access(x, y));
      expect(out).toHaveLength(1);
      const o = overlapSchema.parse(out[0]);
      expect(o[busy]).toEqual({ visibility: 'BUSY' });
      expect(o.authorizationId).toBeNull();
      expect(o.differentLocations).toBeNull();
      // Status is shown (O3) but nothing identifying the other side.
      expect(o.status).toBe('AUTHORIZED');
      const text = JSON.stringify(o);
      const hidden = busy === 'b' ? [Y, 'secret circle', '18:00'] : [X, 'Grade 4', '14:00'];
      for (const secret of [...hidden, AUTH]) expect(text).not.toContain(secret);
    }
  });

  it('hides the overlap from a caller who sees one side but does not manage it', () => {
    expect(
      OverlapService.project([row()], 'PUBLISHED', access([true, false], [false, false])),
    ).toEqual([]);
    expect(
      OverlapService.project([row()], 'WORKING', access([true, false], [false, false])),
    ).toEqual([]);
  });

  it('returns nothing when neither side is visible', () => {
    expect(OverlapService.project([row()], 'WORKING', access(null, null))).toEqual([]);
    expect(
      OverlapService.project([row()], 'PUBLISHED', access([false, true], [false, true])),
    ).toEqual([]);
  });

  it('the WORKING view needs management; the PUBLISHED view needs visibility', () => {
    // Visible but not managed on both sides: published view shows both; working view nothing.
    expect(
      OverlapService.project([row()], 'PUBLISHED', access([true, false], [true, false])),
    ).toHaveLength(1);
    expect(
      OverlapService.project([row()], 'WORKING', access([true, false], [true, false])),
    ).toEqual([]);
  });

  it('marks an unauthorized overlap', () => {
    const [o] = OverlapService.project(
      [row({ authorization_id: null })],
      'WORKING',
      access([true, true], [true, true]),
    );
    expect(o).toMatchObject({ status: 'UNAUTHORIZED', authorizationId: null });
  });
});

describe('differentLocations (ARCHITECTURE §7.3)', () => {
  it('is true only for two known, different locations', () => {
    expect(differentLocations(row())).toBe(true);
    expect(differentLocations(row({ y_location: row().x_location }))).toBe(false);
    expect(differentLocations(row({ y_location: null }))).toBe(false);
    expect(differentLocations(row({ x_location: null }))).toBe(false);
  });
});
