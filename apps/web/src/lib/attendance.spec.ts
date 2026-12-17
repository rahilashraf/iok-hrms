import { ATTENDANCE_EXCEPTION_TYPES } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildCorrectionRequest,
  currentStatus,
  derivationNotices,
  EXCEPTION_LABELS,
  formatDuration,
  hourTicks,
  isCalendarDateParam,
  localInstant,
  offsetMinutesAt,
  placeInterval,
  timelineRange,
} from './attendance';

const H = 3_600_000;
const M = 60_000;

describe('formatDuration', () => {
  it('formats hours and minutes, rounding down', () => {
    expect(formatDuration(0)).toBe('0 min');
    expect(formatDuration(45 * M)).toBe('45 min');
    expect(formatDuration(2 * H)).toBe('2 h');
    expect(formatDuration(7 * H + 30 * M + 59_999)).toBe('7 h 30 min');
    expect(formatDuration(30_000)).toBe('under 1 min');
  });

  it('keeps a missing value missing (never a zero)', () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(undefined)).toBeNull();
    expect(formatDuration(-1)).toBeNull();
    expect(formatDuration(Number.NaN)).toBeNull();
  });
});

describe('labels', () => {
  it('has a neutral label for every exception type the API can return', () => {
    for (const type of ATTENDANCE_EXCEPTION_TYPES) {
      expect(EXCEPTION_LABELS[type]).toMatch(/\S/);
    }
  });
});

const derivation = {
  state: 'FULL' as const,
  version: 1,
  derivedAt: '2026-12-01T20:00:00Z',
  recomputePending: false,
  retrying: false,
  current: true,
  underivableCode: null,
  personDayHash: null,
};

describe('derivationNotices', () => {
  it('is silent for a settled day', () => {
    expect(derivationNotices(derivation)).toEqual([]);
  });

  it('explains a pending or retried recalculation', () => {
    expect(
      derivationNotices({ ...derivation, recomputePending: true, current: false })[0],
    ).toMatchObject({ title: 'Recalculating', tone: 'info' });
    expect(
      derivationNotices({
        ...derivation,
        recomputePending: true,
        retrying: true,
        current: false,
      })[0],
    ).toMatchObject({ title: 'Recalculation is being retried', tone: 'warning' });
  });

  it('names the reason code only when the API sent it', () => {
    const [withCode] = derivationNotices({
      ...derivation,
      state: 'UNDERIVABLE',
      underivableCode: 'NO_POLICY',
    });
    expect(withCode?.body).toContain('NO_POLICY');
    const [without] = derivationNotices({ ...derivation, state: 'UNDERIVABLE' });
    expect(without?.body).not.toContain('reason code');
  });

  it('marks provisional and physical-only days', () => {
    expect(derivationNotices({ ...derivation, state: 'PROVISIONAL' })[0]?.title).toBe(
      'Provisional figures',
    );
    expect(derivationNotices({ ...derivation, state: 'PHYSICAL_ONLY' })[0]?.title).toBe(
      'Clocked time only',
    );
  });
});

describe('currentStatus', () => {
  const session = (
    startAt: string,
    endAt: string | null,
    breaks: { startAt: string; endAt: string | null }[] = [],
  ) => ({
    ownerDate: '2026-12-01',
    startAt,
    endAt,
    status: endAt ? ('CLOSED' as const) : ('OPEN' as const),
    breaks,
  });

  it('reports not clocked in, clocked in, on break and clocked out', () => {
    expect(currentStatus([])).toEqual({ kind: 'NOT_CLOCKED_IN' });
    expect(currentStatus([session('2026-12-01T13:31:00Z', null)])).toEqual({
      kind: 'CLOCKED_IN',
      since: '2026-12-01T13:31:00Z',
    });
    expect(
      currentStatus([
        session('2026-12-01T13:31:00Z', null, [{ startAt: '2026-12-01T17:02:00Z', endAt: null }]),
      ]),
    ).toEqual({ kind: 'ON_BREAK', since: '2026-12-01T17:02:00Z' });
    expect(
      currentStatus([
        session('2026-12-01T13:00:00Z', '2026-12-01T15:00:00Z'),
        session('2026-12-01T16:00:00Z', '2026-12-01T18:00:00Z'),
      ]),
    ).toEqual({ kind: 'CLOCKED_OUT', at: '2026-12-01T18:00:00Z' });
  });
});

describe('timeline layout', () => {
  const base = Date.UTC(2026, 11, 1, 13, 0);

  it('widens the range to whole hours, at least one hour', () => {
    expect(timelineRange([])).toBeNull();
    expect(timelineRange([{ startMs: base + 10 * M, endMs: base + 20 * M }])).toEqual({
      startMs: base,
      endMs: base + H,
    });
    expect(
      timelineRange([
        { startMs: base + 30 * M, endMs: base + 2 * H + 5 * M },
        { startMs: base + H, endMs: base + H },
      ]),
    ).toEqual({ startMs: base, endMs: base + 3 * H });
  });

  it('places intervals as percentages, clamped, with a minimum width for markers', () => {
    const range = { startMs: base, endMs: base + 4 * H };
    expect(placeInterval(range, base + H, base + 2 * H)).toEqual({ leftPct: 25, widthPct: 25 });
    expect(placeInterval(range, base - H, base + H)).toEqual({ leftPct: 0, widthPct: 25 });
    expect(placeInterval(range, base + 4 * H, base + 4 * H)).toEqual({
      leftPct: 99.25,
      widthPct: 0.75,
    });
  });

  it('steps hour ticks so at most the maximum are shown', () => {
    expect(hourTicks({ startMs: base, endMs: base + 4 * H })).toHaveLength(5);
    expect(hourTicks({ startMs: base, endMs: base + 24 * H }).length).toBeLessThanOrEqual(9);
  });
});

describe('dates and local times', () => {
  it('validates calendar dates', () => {
    expect(isCalendarDateParam('2026-12-01')).toBe(true);
    expect(isCalendarDateParam('2026-02-30')).toBe(false);
    expect(isCalendarDateParam('2026-12-1')).toBe(false);
    expect(isCalendarDateParam(null)).toBe(false);
  });

  it('reads Toronto offsets in winter and summer', () => {
    expect(offsetMinutesAt(Date.UTC(2026, 0, 15, 12))).toBe(-300);
    expect(offsetMinutesAt(Date.UTC(2026, 6, 15, 12))).toBe(-240);
  });

  it('converts a wall time to an instant with its offset', () => {
    expect(localInstant('2026-12-01', '08:30')).toEqual({
      ok: true,
      iso: '2026-12-01T08:30:00-05:00',
    });
    expect(localInstant('2026-07-01', '08:30')).toEqual({
      ok: true,
      iso: '2026-07-01T08:30:00-04:00',
    });
  });

  it('never guesses a skipped or repeated daylight-saving time', () => {
    // 2026-03-08 02:30 does not exist in Toronto; 2026-11-01 01:30 happens twice.
    expect(localInstant('2026-03-08', '02:30')).toEqual({ ok: false, reason: 'NONEXISTENT' });
    expect(localInstant('2026-11-01', '01:30')).toEqual({ ok: false, reason: 'AMBIGUOUS' });
    expect(localInstant('2026-11-01', '03:30')).toEqual({
      ok: true,
      iso: '2026-11-01T03:30:00-05:00',
    });
    expect(localInstant('2026-12-01', '24:00')).toEqual({ ok: false, reason: 'INVALID' });
  });
});

describe('buildCorrectionRequest', () => {
  it('builds a missing-punch request with an offset instant and a trimmed reason', () => {
    expect(
      buildCorrectionRequest('2026-12-01', {
        kind: 'MISSING_PUNCH',
        punchType: 'CLOCK_OUT',
        time: '17:05',
        reason: '  Kiosk was offline  ',
      }),
    ).toEqual({
      ok: true,
      body: {
        kind: 'MISSING_PUNCH',
        localDate: '2026-12-01',
        reason: 'Kiosk was offline',
        proposed: { type: 'CLOCK_OUT', occurredAt: '2026-12-01T17:05:00-05:00' },
      },
    });
  });

  it('builds an "other" request with an empty proposal', () => {
    expect(
      buildCorrectionRequest('2026-12-01', {
        kind: 'OTHER',
        punchType: '',
        time: '',
        reason: 'My second session is missing',
      }),
    ).toEqual({
      ok: true,
      body: {
        kind: 'OTHER',
        localDate: '2026-12-01',
        reason: 'My second session is missing',
        proposed: {},
      },
    });
  });

  it('reports every missing field', () => {
    const result = buildCorrectionRequest('2026-12-01', {
      kind: 'MISSING_PUNCH',
      punchType: '',
      time: '',
      reason: 'abc',
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(Object.keys(result.errors).sort()).toEqual(['punchType', 'reason', 'time']);
  });

  it('refuses ambiguous daylight-saving times and over-long reasons', () => {
    const result = buildCorrectionRequest('2026-11-01', {
      kind: 'MISSING_PUNCH',
      punchType: 'CLOCK_IN',
      time: '01:30',
      reason: 'x'.repeat(501),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.time).toContain('happens twice');
      expect(result.errors.reason).toContain('500');
    }
  });
});
