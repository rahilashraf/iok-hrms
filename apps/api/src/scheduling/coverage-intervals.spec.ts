import { describe, expect, it } from 'vitest';
import { fillStatus, localTimeOf, placeWithinDuty, subtract, union } from './coverage-intervals.js';

const H = 3_600_000;
const iv = (a: number, b: number) => ({ start: a * H, end: b * H });

describe('coverage interval arithmetic (Batch 3.4B, R12.3)', () => {
  it('union merges overlapping and touching intervals, drops empty ones', () => {
    expect(union([iv(3, 4), iv(1, 2), iv(2, 3), iv(5, 5), iv(6, 8), iv(7, 9)])).toEqual([
      iv(1, 4),
      iv(6, 9),
    ]);
  });

  it('subtract: Scenario C (released 08:30–11:00, covered 08:30–10:00)', () => {
    expect(subtract([iv(8.5, 15.5)], [iv(8.5, 11)])).toEqual([iv(11, 15.5)]);
    expect(subtract([iv(8.5, 11)], [iv(8.5, 10)])).toEqual([iv(10, 11)]);
    expect(subtract([iv(8, 16)], [iv(9, 10), iv(12, 13)])).toEqual([
      iv(8, 9),
      iv(10, 12),
      iv(13, 16),
    ]);
    expect(subtract([iv(8, 9)], [iv(7, 10)])).toEqual([]);
    expect(subtract([iv(8, 9)], [])).toEqual([iv(8, 9)]);
  });

  it('fill status is derived from the released interval and confirmed coverage only', () => {
    expect(fillStatus([iv(8, 11)], [])).toBe('OPEN');
    expect(fillStatus([iv(8, 11)], [iv(8, 10)])).toBe('PARTIALLY_COVERED');
    expect(fillStatus([iv(8, 11)], [iv(8, 10), iv(10, 11)])).toBe('COVERED');
    expect(fillStatus([iv(8, 11)], [iv(7, 12)])).toBe('COVERED');
  });

  it('places wall times inside a duty, overnight included; outside is null', () => {
    const tz = 'America/Toronto';
    const day = {
      localDate: '2027-03-01',
      startAt: new Date('2027-03-01T13:30:00Z'), // 08:30 EST
      endAt: new Date('2027-03-01T20:30:00Z'), // 15:30 EST
    };
    expect(placeWithinDuty(day, '08:30', '11:00', tz)).toEqual({
      start: Date.parse('2027-03-01T13:30:00Z'),
      end: Date.parse('2027-03-01T16:00:00Z'),
    });
    expect(placeWithinDuty(day, '07:00', '09:00', tz)).toBeNull();
    expect(placeWithinDuty(day, '15:00', '16:00', tz)).toBeNull();
    const night = {
      localDate: '2027-03-01',
      startAt: new Date('2027-03-02T03:00:00Z'), // 22:00 EST
      endAt: new Date('2027-03-02T11:00:00Z'), // 06:00 EST next day
    };
    expect(placeWithinDuty(night, '23:00', '02:00', tz)).toEqual({
      start: Date.parse('2027-03-02T04:00:00Z'),
      end: Date.parse('2027-03-02T07:00:00Z'),
    });
    expect(placeWithinDuty(night, '01:00', '06:00', tz)).toEqual({
      start: Date.parse('2027-03-02T06:00:00Z'),
      end: Date.parse('2027-03-02T11:00:00Z'),
    });
    expect(localTimeOf(new Date('2027-03-02T04:00:00Z'), tz)).toBe('23:00');
  });

  it('DST: a night across the spring-forward change keeps real instants', () => {
    const tz = 'America/Toronto';
    // 2027-03-14 02:00 local does not exist (clocks go to 03:00).
    const night = {
      localDate: '2027-03-13',
      startAt: new Date('2027-03-14T03:00:00Z'), // 22:00 EST
      endAt: new Date('2027-03-14T10:00:00Z'), // 06:00 EDT
    };
    const p = placeWithinDuty(night, '01:00', '04:00', tz);
    expect(p).toEqual({
      start: Date.parse('2027-03-14T06:00:00Z'),
      end: Date.parse('2027-03-14T08:00:00Z'),
    });
  });
});
