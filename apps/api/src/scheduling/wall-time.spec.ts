import { describe, expect, it } from 'vitest';
import {
  addDays,
  daysBetween,
  DutyTimeError,
  isoWeekday,
  resolveDuty,
  resolveWallTime,
} from './wall-time.js';

const TZ = 'America/Toronto';
const HOUR = 3_600_000;

/** Second Sunday of March and first Sunday of November (Canada/US rule since 2007). */
function transitions(year: number): { spring: string; fall: string } {
  const nthSunday = (month: number, n: number) => {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const day = 1 + ((7 - first) % 7) + (n - 1) * 7;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  };
  return { spring: nthSunday(3, 2), fall: nthSunday(11, 1) };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Deterministic PRNG (mulberry32) for property tests: no extra dependency (decision P5). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const localFields = (ms: number) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(ms));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { date: `${g('year')}-${g('month')}-${g('day')}`, time: `${g('hour')}:${g('minute')}` };
};

describe('calendar helpers', () => {
  it('adds days across month and year ends and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(daysBetween('2026-11-01', '2026-11-08')).toBe(7);
    expect(isoWeekday('2026-11-02')).toBe(1); // Monday
    expect(isoWeekday('2026-11-08')).toBe(7); // Sunday
  });
});

describe('resolveWallTime (S5)', () => {
  it('maps ordinary times in winter (EST, −5) and summer (EDT, −4)', () => {
    expect(iso(resolveWallTime('2026-01-15', '08:30', TZ).instant)).toBe(
      '2026-01-15T13:30:00.000Z',
    );
    expect(iso(resolveWallTime('2026-07-15', '08:30', TZ).instant)).toBe(
      '2026-07-15T12:30:00.000Z',
    );
    expect(resolveWallTime('2026-07-15', '08:30', TZ).flag).toBeNull();
  });

  for (let year = 2026; year <= 2030; year++) {
    const { spring, fall } = transitions(year);

    it(`${year} spring change (${spring}): nonexistent 02:00–02:59 moves forward by the gap`, () => {
      for (const [wall, expectedLocal] of [
        ['02:00', '03:00'],
        ['02:30', '03:30'],
        ['02:59', '03:59'],
      ] as const) {
        const r = resolveWallTime(spring, wall, TZ);
        expect(r.flag).toBe('DST_SHIFTED');
        expect(localFields(r.instant)).toEqual({ date: spring, time: expectedLocal });
      }
      // Just before and after the gap are ordinary.
      const before = resolveWallTime(spring, '01:59', TZ);
      const after = resolveWallTime(spring, '03:00', TZ);
      expect(before.flag).toBeNull();
      expect(after.flag).toBeNull();
      expect(after.instant - before.instant).toBe(60_000);
    });

    it(`${year} fall change (${fall}): ambiguous 01:00–01:59 resolves to the first (EDT) instant`, () => {
      for (const wall of ['01:00', '01:30', '01:59']) {
        const r = resolveWallTime(fall, wall, TZ);
        expect(r.flag).toBe('DST_AMBIGUOUS_RESOLVED');
        // First instant = EDT (UTC−4): the wall time plus 4 hours.
        const [h, m] = wall.split(':').map(Number) as [number, number];
        expect(r.instant).toBe(Date.UTC(year, 10, Number(fall.slice(8)), h + 4, m));
      }
      expect(resolveWallTime(fall, '00:59', TZ).flag).toBeNull();
      expect(resolveWallTime(fall, '02:00', TZ).flag).toBeNull();
      // 02:00 EST is two hours after 01:00 EDT.
      expect(
        resolveWallTime(fall, '02:00', TZ).instant - resolveWallTime(fall, '01:00', TZ).instant,
      ).toBe(2 * HOUR);
    });
  }

  it('property: unflagged results round-trip; shifted ones land one hour later', () => {
    const next = rng(20261108);
    for (let i = 0; i < 4000; i++) {
      const date = addDays('2026-01-01', Math.floor(next() * 1826)); // 2026–2030
      const time = `${String(Math.floor(next() * 24)).padStart(2, '0')}:${String(
        Math.floor(next() * 60),
      ).padStart(2, '0')}`;
      const r = resolveWallTime(date, time, TZ);
      const back = localFields(r.instant);
      if (r.flag === 'DST_SHIFTED') {
        expect(back.date).toBe(date);
        const [h, m] = time.split(':').map(Number) as [number, number];
        expect(back.time).toBe(`${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
      } else {
        expect(back).toEqual({ date, time });
      }
    }
  });

  it('rejects malformed input', () => {
    expect(() => resolveWallTime('2026-02-30', '08:00', TZ)).toThrow(RangeError);
    expect(() => resolveWallTime('2026-02-01', '24:00', TZ)).toThrow(RangeError);
    expect(() => resolveWallTime('2026-02-01', '8:00', TZ)).toThrow(RangeError);
  });
});

describe('resolveDuty (S4–S6, SA9–SA12)', () => {
  const { spring, fall } = transitions(2026);

  it('SA1: a school day is 7 hours in EST and in EDT', () => {
    for (const date of ['2026-02-02', '2026-09-14']) {
      const r = resolveDuty(
        { localDate: date, localStartTime: '08:30', localEndTime: '15:30', endDayOffset: 0 },
        TZ,
      );
      expect(r.durationMs).toBe(7 * HOUR);
      expect(r.dstFlags).toEqual([]);
      expect(r.localDate).toBe(date);
    }
  });

  it('SA9: 02:30 on the spring change becomes 03:30 EDT, flagged DST_SHIFTED', () => {
    const r = resolveDuty(
      { localDate: spring, localStartTime: '02:30', localEndTime: '06:00', endDayOffset: 0 },
      TZ,
    );
    expect(localFields(r.startAt.getTime()).time).toBe('03:30');
    expect(r.dstFlags).toContain('DST_SHIFTED');
    expect(r.durationMs).toBe(2.5 * HOUR);
    expect(r.dstFlags).toContain('DST_DURATION_CHANGED');
  });

  it('SA10: 01:30 on the autumn change resolves to the EDT instant, flagged', () => {
    const r = resolveDuty(
      { localDate: fall, localStartTime: '01:30', localEndTime: '03:00', endDayOffset: 0 },
      TZ,
    );
    expect(r.startAt.toISOString()).toBe(`${fall}T05:30:00.000Z`);
    expect(r.dstFlags).toEqual(['DST_AMBIGUOUS_RESOLVED', 'DST_DURATION_CHANGED']);
    expect(r.durationMs).toBe(2.5 * HOUR); // 01:30 EDT → 03:00 EST
  });

  it('SA11: a 22:00–06:00 overnight duty lasts 7 h on the spring night and 9 h on the autumn night, attributed to the start date', () => {
    const springEve = addDays(spring, -1);
    const fallEve = addDays(fall, -1);
    const s = resolveDuty(
      { localDate: springEve, localStartTime: '22:00', localEndTime: '06:00', endDayOffset: 1 },
      TZ,
    );
    const f = resolveDuty(
      { localDate: fallEve, localStartTime: '22:00', localEndTime: '06:00', endDayOffset: 1 },
      TZ,
    );
    expect(s.durationMs).toBe(7 * HOUR);
    expect(f.durationMs).toBe(9 * HOUR);
    expect(s.localDate).toBe(springEve);
    expect(f.localDate).toBe(fallEve);
    expect(s.dstFlags).toEqual(['DST_DURATION_CHANGED']);
    expect(f.dstFlags).toEqual(['DST_DURATION_CHANGED']);
    // An ordinary overnight duty is 8 hours and unflagged.
    const o = resolveDuty(
      { localDate: '2026-06-05', localStartTime: '22:00', localEndTime: '06:00', endDayOffset: 1 },
      TZ,
    );
    expect(o.durationMs).toBe(8 * HOUR);
    expect(o.dstFlags).toEqual([]);
  });

  it('S4: at most 24 hours; a 24-hour wall duty across the autumn change (25 h) is refused', () => {
    const ok = resolveDuty(
      { localDate: '2026-06-05', localStartTime: '08:00', localEndTime: '08:00', endDayOffset: 1 },
      TZ,
    );
    expect(ok.durationMs).toBe(24 * HOUR);
    expect(() =>
      resolveDuty(
        {
          localDate: addDays(fall, -1),
          localStartTime: '08:00',
          localEndTime: '08:00',
          endDayOffset: 1,
        },
        TZ,
      ),
    ).toThrow(DutyTimeError);
    const spring24 = resolveDuty(
      {
        localDate: addDays(spring, -1),
        localStartTime: '08:00',
        localEndTime: '08:00',
        endDayOffset: 1,
      },
      TZ,
    );
    expect(spring24.durationMs).toBe(23 * HOUR);
    expect(() =>
      resolveDuty(
        {
          localDate: '2026-06-05',
          localStartTime: '08:00',
          localEndTime: '09:00',
          endDayOffset: 1,
        },
        TZ,
      ),
    ).toThrowError(expect.objectContaining({ problem: 'LONGER_THAN_24_HOURS' }) as Error);
  });

  it('same-day duties need end after start; otherwise endDayOffset = 1', () => {
    expect(() =>
      resolveDuty(
        {
          localDate: '2026-06-05',
          localStartTime: '22:00',
          localEndTime: '06:00',
          endDayOffset: 0,
        },
        TZ,
      ),
    ).toThrowError(expect.objectContaining({ problem: 'OVERNIGHT_REQUIRED' }) as Error);
    expect(() =>
      resolveDuty(
        {
          localDate: '2026-06-05',
          localStartTime: '09:00',
          localEndTime: '09:00',
          endDayOffset: 0,
        },
        TZ,
      ),
    ).toThrowError(expect.objectContaining({ problem: 'OVERNIGHT_REQUIRED' }) as Error);
  });

  it('wall times inside the spring gap move forward together; durations come from instants', () => {
    // 02:10–02:50 on the spring change: both shift by an hour; still a 40-minute duty.
    const r = resolveDuty(
      { localDate: spring, localStartTime: '02:10', localEndTime: '02:50', endDayOffset: 0 },
      TZ,
    );
    expect(r.durationMs).toBe(40 * 60_000);
    // 01:30–02:30: the end moves to 03:30 EDT, so the duty is 1 h of real time.
    const r2 = resolveDuty(
      { localDate: spring, localStartTime: '01:30', localEndTime: '02:30', endDayOffset: 0 },
      TZ,
    );
    expect(r2.durationMs).toBe(HOUR);
    expect(r2.dstFlags).toEqual(['DST_SHIFTED']);
  });

  it('property: every valid duty is within (0, 24h] and attributed to its start date', () => {
    const next = rng(42);
    for (let i = 0; i < 3000; i++) {
      const date = addDays('2026-01-01', Math.floor(next() * 1826));
      const sm = Math.floor(next() * 1440);
      const em = Math.floor(next() * 1440);
      const t = (m: number) =>
        `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      const endDayOffset: 0 | 1 = em > sm && next() < 0.7 ? 0 : 1;
      try {
        const r = resolveDuty(
          { localDate: date, localStartTime: t(sm), localEndTime: t(em), endDayOffset },
          TZ,
        );
        expect(r.durationMs).toBeGreaterThan(0);
        expect(r.durationMs).toBeLessThanOrEqual(24 * HOUR);
        expect(r.localDate).toBe(date);
        expect(r.endAt.getTime()).toBeGreaterThan(r.startAt.getTime());
      } catch (e) {
        expect(e).toBeInstanceOf(DutyTimeError);
      }
    }
  });
});
