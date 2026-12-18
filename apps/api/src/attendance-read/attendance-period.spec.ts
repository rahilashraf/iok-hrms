import type { AttendanceDayView, AttendanceTimesheetDay } from '@iok/contracts';
import { attendanceTimesheetDaySchema, attendanceTimesheetSchema } from '@iok/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  AttendancePeriodService,
  datesOf,
  keysetPage,
  statusOf,
  summarizeDay,
  summarizePeriod,
} from './attendance-period.service.js';

/**
 * Phase 4.8 A1: the pure timesheet and daily-list summaries. Only the day-view fields these
 * helpers read are populated; the integration suite builds real views.
 */
const H = 3_600_000;
const PERSON = '00000000-0000-4000-8000-000000000001';
const A1 = '00000000-0000-4000-8000-0000000000a1';
const A2 = '00000000-0000-4000-8000-0000000000a2';
const P1 = '00000000-0000-4000-8000-0000000000b1';
const P2 = '00000000-0000-4000-8000-0000000000b2';

type Assignment = AttendanceDayView['assignments'][number];
const assignment = (o: Partial<Assignment>): Assignment =>
  ({
    assignmentId: A1,
    programId: P1,
    state: 'FULL',
    attributedMs: H,
    attributedScheduledMs: H,
    presence: null,
    ...o,
  }) as Assignment;

const view = (o: Partial<AttendanceDayView> = {}): AttendanceDayView =>
  ({
    personId: PERSON,
    date: '2027-03-01',
    visibility: 'FULL',
    derivation: { state: 'FULL', current: true, recomputePending: false },
    totals: {
      netUniqueMs: 2 * H,
      uniqueScheduledMs: 2 * H,
      physicalMs: 3 * H,
      unscheduledMs: H,
      presence: { expected: 1, confirmed: 1, flagged: 0 },
    },
    coveredSessionMs: null,
    physical: { unresolvedSession: false },
    sessions: [],
    assignments: [assignment({})],
    exceptions: [],
    ...o,
  }) as unknown as AttendanceDayView;

const day = (o: Partial<AttendanceTimesheetDay>): AttendanceTimesheetDay => ({
  ...summarizeDay(view()),
  ...o,
});

describe('datesOf', () => {
  it('lists every date inclusive, across month and year boundaries', () => {
    expect(datesOf('2027-03-01', '2027-03-01')).toEqual(['2027-03-01']);
    expect(datesOf('2029-12-30', '2030-01-02')).toEqual([
      '2029-12-30',
      '2029-12-31',
      '2030-01-01',
      '2030-01-02',
    ]);
    expect(datesOf('2028-02-01', '2028-03-02')).toHaveLength(31);
    expect(datesOf('2027-03-02', '2027-03-01')).toEqual([]);
  });
});

describe('summarizeDay', () => {
  it('copies only what the view shows and counts only its open exceptions', () => {
    const s = summarizeDay(
      view({
        exceptions: [
          { status: 'OPEN', severity: 'BLOCKS_APPROVAL' },
          { status: 'OPEN', severity: 'WARNING' },
          { status: 'RESOLVED', severity: 'BLOCKS_APPROVAL' },
        ] as unknown as AttendanceDayView['exceptions'],
      }),
    );
    expect(attendanceTimesheetDaySchema.parse(s)).toEqual(s);
    expect(s.exceptions).toEqual({ open: 2, blocking: 1 });
    expect(s.totals).toMatchObject({ netUniqueMs: 2 * H, physicalMs: 3 * H });
  });

  it('a CLIPPED view keeps no Person-level totals', () => {
    const s = summarizeDay(view({ visibility: 'CLIPPED', totals: null, coveredSessionMs: H }));
    expect(s.totals).toBeNull();
    expect(s.coveredSessionMs).toBe(H);
    expect(JSON.stringify(s)).not.toContain('netUniqueMs');
  });
});

describe('summarizePeriod', () => {
  const p = { from: '2027-03-01', to: '2027-03-07', period: 'WEEK' as const };

  it('FULL: sums per-day unique totals once; days without totals are counted, not guessed', () => {
    const days = [
      day({ date: '2027-03-01' }),
      day({ date: '2027-03-02', totals: null, assignments: [] }),
      day({ date: '2027-03-03' }),
    ];
    const s = attendanceTimesheetSchema.parse(summarizePeriod(PERSON, p, 'FULL', days));
    expect(s.totals).toEqual({
      netUniqueMs: 4 * H,
      uniqueScheduledMs: 4 * H,
      physicalMs: 6 * H,
      daysWithoutTotals: 1,
    });
    expect(s.coveredSessionMs).toBeNull();
  });

  it('per assignment: summed, sorted, days without values counted; a program shown only if uniform', () => {
    const days = [
      day({
        date: '2027-03-01',
        assignments: [
          summarizeDay(view({ assignments: [assignment({ assignmentId: A2 })] })).assignments[0]!,
          summarizeDay(view()).assignments[0]!,
        ],
      }),
      day({
        date: '2027-03-02',
        assignments: [
          summarizeDay(view({ assignments: [assignment({ programId: P2, attributedMs: null })] }))
            .assignments[0]!,
        ],
      }),
    ];
    const s = summarizePeriod(PERSON, p, 'FULL', days);
    expect(s.assignments.map((a) => a.assignmentId)).toEqual([A1, A2]);
    expect(s.assignments[0]).toMatchObject({
      programId: null,
      attributedMs: H,
      daysWithoutValues: 1,
    });
    expect(s.assignments[1]).toMatchObject({
      programId: P1,
      attributedMs: H,
      daysWithoutValues: 0,
    });
  });

  it('CLIPPED: no Person totals; only covered session time', () => {
    const days = [
      day({ totals: null, coveredSessionMs: H }),
      day({ date: '2027-03-02', totals: null, coveredSessionMs: 2 * H }),
    ];
    const s = attendanceTimesheetSchema.parse(summarizePeriod(PERSON, p, 'CLIPPED', days));
    expect(s.totals).toBeNull();
    expect(s.coveredSessionMs).toBe(3 * H);
  });

  it('is deterministic: the same days give the same output', () => {
    const days = [day({}), day({ date: '2027-03-02' })];
    expect(JSON.stringify(summarizePeriod(PERSON, p, 'FULL', days))).toBe(
      JSON.stringify(summarizePeriod(PERSON, p, 'FULL', [...days])),
    );
  });
});

describe('statusOf', () => {
  type S = AttendanceDayView['sessions'];
  const sess = (o: Record<string, unknown>) => ({ status: 'CLOSED', endAt: 'x', breaks: [], ...o });
  it('FULL only; CLIPPED never states a live status', () => {
    expect(
      statusOf(view({ visibility: 'CLIPPED', sessions: [sess({ endAt: null })] as unknown as S })),
    ).toBeNull();
  });
  it('NOT_CLOCKED_IN, CLOCKED_IN, ON_BREAK, CLOCKED_OUT, UNRESOLVED', () => {
    expect(statusOf(view())).toBe('NOT_CLOCKED_IN');
    expect(statusOf(view({ sessions: [sess({ endAt: null })] as unknown as S }))).toBe(
      'CLOCKED_IN',
    );
    expect(
      statusOf(
        view({ sessions: [sess({ endAt: null, breaks: [{ endAt: null }] })] as unknown as S }),
      ),
    ).toBe('ON_BREAK');
    expect(statusOf(view({ sessions: [sess({})] as unknown as S }))).toBe('CLOCKED_OUT');
    expect(statusOf(view({ sessions: [sess({ status: 'UNRESOLVED' })] as unknown as S }))).toBe(
      'UNRESOLVED',
    );
    expect(
      statusOf(
        view({ physical: { unresolvedSession: true } } as unknown as Partial<AttendanceDayView>),
      ),
    ).toBe('UNRESOLVED');
  });
});

describe('keysetPage', () => {
  const ids = Array.from({ length: 9 }, (_, i) => `id-${i}`);
  const select = (cursor: string | undefined, n: number) =>
    Promise.resolve(
      ids
        .filter((id) => cursor === undefined || id > cursor)
        .slice(0, n)
        .map((id) => ({ id })),
    );
  const all = async (limit: number, keep: (id: string) => boolean) => {
    const seen: string[] = [];
    const cursors: (string | null)[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await keysetPage(select, cursor, limit, (id) =>
        Promise.resolve(keep(id) ? id : null),
      );
      seen.push(...page.items);
      cursors.push(page.nextCursor);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return { seen, cursors };
  };

  it('fills pages past skipped candidates; no duplicates or gaps; ends with null', async () => {
    const keep = (id: string) => !['id-1', 'id-2', 'id-5'].includes(id);
    const { seen, cursors } = await all(2, keep);
    expect(seen).toEqual(ids.filter(keep));
    // Every cursor is a returned Person, never a skipped one.
    for (const c of cursors.filter((c) => c !== null)) expect(seen).toContain(c);
  });

  it('a skipped last candidate never becomes the cursor; all skipped is an empty final page', async () => {
    const { seen, cursors } = await all(3, (id) => id === 'id-0');
    expect(seen).toEqual(['id-0']);
    expect(cursors).toEqual([null]);
    expect(await all(4, () => false)).toEqual({ seen: [], cursors: [null] });
  });
});

describe('read transaction bound', () => {
  it('a snapshot that outruns its timeout (P2028) is the generic 503, never a 500', async () => {
    const recordDenied = vi.fn();
    const prisma = {
      $transaction: vi.fn(() =>
        Promise.reject(Object.assign(new Error('Transaction already closed'), { code: 'P2028' })),
      ),
    };
    const service = new AttendancePeriodService(
      prisma as never,
      { recordDenied } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const auth = { user: { id: PERSON } } as never;
    await expect(service.dayList(auth, { date: '2027-03-01', limit: 50 })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ maxWait: 10_000, timeout: 30_000 }),
    );
    expect(recordDenied).not.toHaveBeenCalled();
  });
});
