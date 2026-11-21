import { describe, expect, it } from 'vitest';
import { type ContextInterval, contextAt, dayContext } from './assignment-context.js';

const POS = '0193c000-0000-7000-8000-0000000000b1';
const PROG = '0193c000-0000-7000-8000-0000000000c1';
const POS2 = '0193c000-0000-7000-8000-0000000000b2';
const PROG2 = '0193c000-0000-7000-8000-0000000000c2';
const T = new Date('2027-03-10T15:00:00.000Z');

const interval = (over: Partial<ContextInterval> = {}): ContextInterval => ({
  positionId: POS,
  programId: PROG,
  reliable: true,
  provenance: 'CREATED',
  validFrom: null,
  validTo: null,
  fromDate: null,
  toDate: null,
  ...over,
});

const transferred = [
  interval({ validTo: T, toDate: '2027-03-10' }),
  interval({
    positionId: POS2,
    programId: PROG2,
    provenance: 'TRANSITION',
    validFrom: T,
    fromDate: '2027-03-10',
  }),
];

describe('assignment context (Batch 4.1A)', () => {
  it('dayContext: one context, a transition day (ambiguous, both values listed), unknown history', () => {
    expect(dayContext([interval()], '2027-01-01')).toEqual({
      kind: 'SINGLE',
      positionId: POS,
      programId: PROG,
      reconstructed: false,
    });
    expect(dayContext(transferred, '2027-03-09')).toEqual({
      kind: 'SINGLE',
      positionId: POS,
      programId: PROG,
      reconstructed: false,
    });
    expect(dayContext(transferred, '2027-03-10')).toEqual({
      kind: 'AMBIGUOUS',
      positionIds: [POS, POS2].sort(),
      programIds: [PROG, PROG2].sort(),
    });
    expect(dayContext(transferred, '2027-03-11')).toEqual({
      kind: 'SINGLE',
      positionId: POS2,
      programId: PROG2,
      reconstructed: false,
    });
    // A position-only change on the day is still ambiguous.
    const positionOnly = [
      interval({ validTo: T, toDate: '2027-03-10' }),
      interval({ positionId: POS2, validFrom: T, fromDate: '2027-03-10' }),
    ];
    expect(dayContext(positionOnly, '2027-03-10').kind).toBe('AMBIGUOUS');
    const legacy = [
      interval({
        positionId: null,
        programId: null,
        reliable: false,
        provenance: 'UNKNOWN_LEGACY',
        toDate: '2027-03-05',
      }),
      interval({ provenance: 'MIGRATION_BASELINE', fromDate: '2027-03-05' }),
    ];
    expect(dayContext(legacy, '2027-03-05')).toEqual({ kind: 'UNKNOWN' });
    expect(dayContext(legacy, '2027-03-06').kind).toBe('SINGLE');
    expect(dayContext([], '2027-03-06')).toEqual({ kind: 'UNKNOWN' });
  });

  it('4.1A-Q1: reconstructed legacy context is distinguished from verified context', () => {
    const legacy = [
      interval({ provenance: 'RECONSTRUCTED', validTo: T, toDate: '2027-03-10' }),
      interval({
        positionId: POS2,
        provenance: 'TRANSITION',
        validFrom: T,
        fromDate: '2027-03-10',
      }),
    ];
    expect(dayContext(legacy, '2027-03-09')).toMatchObject({ kind: 'SINGLE', reconstructed: true });
    expect(dayContext(legacy, '2027-03-11')).toMatchObject({
      kind: 'SINGLE',
      reconstructed: false,
    });
    expect(contextAt(legacy, new Date(T.getTime() - 1))).toMatchObject({
      provenance: 'RECONSTRUCTED',
    });
  });

  it('contextAt: half-open intervals, the transition instant belongs to the new context; unknown stays unknown', () => {
    expect(contextAt(transferred, new Date(T.getTime() - 1))).toMatchObject({
      kind: 'KNOWN',
      programId: PROG,
    });
    expect(contextAt(transferred, T)).toMatchObject({
      kind: 'KNOWN',
      programId: PROG2,
      provenance: 'TRANSITION',
    });
    expect(contextAt(transferred, new Date('2030-01-01T00:00:00Z'))).toMatchObject({
      programId: PROG2,
    });
    const legacy = [
      interval({
        positionId: null,
        programId: null,
        reliable: false,
        provenance: 'UNKNOWN_LEGACY',
        validTo: T,
      }),
      interval({ provenance: 'MIGRATION_BASELINE', validFrom: T }),
    ];
    expect(contextAt(legacy, new Date(T.getTime() - 1))).toEqual({ kind: 'UNKNOWN' });
    expect(contextAt(legacy, T)).toMatchObject({ kind: 'KNOWN', provenance: 'MIGRATION_BASELINE' });
    expect(contextAt([], T)).toEqual({ kind: 'UNKNOWN' });
    // Overlapping rows (prevented by the exclusion constraint) are never resolved.
    expect(contextAt([interval(), interval({ programId: PROG2 })], T)).toEqual({ kind: 'UNKNOWN' });
  });
});
