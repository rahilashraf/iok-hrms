import type { ShiftOccurrence, TimetableSlot } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  type CellEdit,
  cellChange,
  cellLocation,
  dutyState,
  dutyStateLabel,
  isDate,
  isoWeekday,
  minutesBetween,
  parsePastedTimetable,
  periodTitle,
  rangeFor,
  recurrenceText,
  seriesLabel,
  shiftWallTime,
  stepDate,
  timeRange,
  weekStart,
} from './scheduling';

const duty = (over: Partial<ShiftOccurrence>): ShiftOccurrence =>
  ({
    id: '00000000-0000-4000-8000-000000000001',
    status: 'PUBLISHED',
    publishedRevision: 1,
    revision: 1,
    pending: false,
    view: 'working',
    ...over,
  }) as ShiftOccurrence;

describe('calendar dates', () => {
  it('validates real calendar dates only', () => {
    expect(isDate('2027-02-28')).toBe(true);
    expect(isDate('2027-02-29')).toBe(false);
    expect(isDate('2028-02-29')).toBe(true);
    expect(isDate('2027-13-01')).toBe(false);
    expect(isDate('27-01-01')).toBe(false);
  });

  it('weeks start on Monday (ISO), across month and year ends', () => {
    expect(isoWeekday('2026-11-16')).toBe(1);
    expect(isoWeekday('2026-11-22')).toBe(7);
    expect(weekStart('2026-11-22')).toBe('2026-11-16');
    expect(weekStart('2027-01-01')).toBe('2026-12-28');
  });

  it('each view loads a bounded range (P36-3)', () => {
    expect(rangeFor('day', '2026-11-19')).toEqual({ from: '2026-11-19', to: '2026-11-19' });
    expect(rangeFor('week', '2026-11-19')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
    expect(rangeFor('agenda', '2026-11-19')).toEqual({ from: '2026-11-19', to: '2026-12-02' });
    const month = rangeFor('month', '2026-11-19');
    expect(month.from).toBe('2026-10-26');
    expect(month.to).toBe(addDays('2026-10-26', 41));
  });

  it('steps by the view, months by calendar month', () => {
    expect(stepDate('day', '2026-11-30', 1)).toBe('2026-12-01');
    expect(stepDate('week', '2026-11-19', -1)).toBe('2026-11-12');
    expect(stepDate('month', '2027-01-31', 1)).toBe('2027-02-01');
    expect(stepDate('month', '2027-01-15', -1)).toBe('2026-12-01');
    expect(stepDate('agenda', '2026-11-19', 1)).toBe('2026-12-03');
  });

  it('formats titles and overnight times without the browser time zone', () => {
    expect(periodTitle('month', '2026-11-19')).toBe('November 2026');
    expect(timeRange('22:00', '06:00', 1)).toBe('22:00–06:00 (next day)');
    expect(timeRange('09:00', '12:00', 0)).toBe('09:00–12:00');
    expect(recurrenceText([3, 1], 2)).toBe('Every 2 weeks on Mon, Wed');
  });
});

describe('duty state (display only)', () => {
  it('distinguishes draft, published, pending and cancelled', () => {
    expect(dutyState(duty({ publishedRevision: null, status: 'DRAFT' }))).toBe('draft');
    expect(dutyState(duty({}))).toBe('published');
    expect(dutyState(duty({ revision: 2, pending: true }))).toBe('pending');
    // A pending cancellation of a published duty is still a pending change for managers.
    expect(dutyState(duty({ status: 'CANCELLED', revision: 2, pending: true }))).toBe('pending');
    expect(dutyState(duty({ status: 'CANCELLED', revision: 2, publishedRevision: 2 }))).toBe(
      'cancelled',
    );
    // Readers receive the published copy: never "pending".
    expect(dutyState(duty({ view: 'published', pending: true, revision: 2 }))).toBe('published');
    expect(dutyState(duty({ publishedRevision: null, status: 'CANCELLED' }))).toBe('cancelled');
  });

  it('names a pending cancellation as such', () => {
    expect(dutyStateLabel(duty({ status: 'CANCELLED', revision: 2, pending: true }))).toBe(
      'Pending cancellation',
    );
    expect(dutyStateLabel(duty({ revision: 2, pending: true }))).toBe('Pending change');
    expect(dutyStateLabel(duty({}))).toBe('Published');
  });
});

describe('timetable paste parsing (R7.2)', () => {
  const columns = [
    { seriesKey: 'salah:fajr', congregationKey: 'main' },
    { seriesKey: 'salah:dhuhr', congregationKey: 'main' },
  ];
  const range = { from: '2027-03-01', to: '2027-03-31' };

  it('parses tab, comma and semicolon separated lines, skipping a header and empty cells', () => {
    const text =
      'Date\tFajr\tDhuhr\n2027-03-01\t5:45\t13:15\n2027-03-02,05:44,\n2027-03-03;;13:16\n';
    const { cells, errors } = parsePastedTimetable(text, columns, range);
    expect(errors).toEqual([]);
    expect(cells.map((c) => `${c.localDate} ${c.column.seriesKey} ${c.localStartTime}`)).toEqual([
      '2027-03-01 salah:fajr 05:45',
      '2027-03-01 salah:dhuhr 13:15',
      '2027-03-02 salah:fajr 05:44',
      '2027-03-03 salah:dhuhr 13:16',
    ]);
  });

  it('rejects the whole paste on any malformed cell, listing every error', () => {
    const text =
      '2027-03-01\t25:00\t13:15\n2027-02-30\t05:00\n2027-04-01\t05:00\n2027-03-02\t05:00\t13:00\t14:00\n2027-03-05\t5.30';
    const { cells, errors } = parsePastedTimetable(text, columns, range);
    expect(cells).toEqual([]);
    expect(errors.map((e) => [e.line, e.column])).toEqual([
      [1, 2],
      [2, 1],
      [3, 1],
      [4, 4],
      [5, 2],
    ]);
    expect(errors[2]?.message).toContain('outside the timetable range');
  });

  it('refuses a date listed twice', () => {
    const { errors } = parsePastedTimetable('2027-03-01\t05:00\n2027-03-01\t05:01', columns, range);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.line).toBe(2);
  });
});

describe('timetable diff (display only)', () => {
  const column = { seriesKey: 'salah:dhuhr', congregationKey: 'main' };
  const slot = {
    localDate: '2027-03-01',
    localStartTime: '13:15',
    localEndTime: '13:45',
    holderMode: 'SINGLE',
    status: 'DRAFT',
    holders: [
      { assignmentId: 'a', status: 'DRAFT' },
      { assignmentId: 'old', status: 'CANCELLED' },
    ],
  } as unknown as TimetableSlot;
  const edit = (over: Partial<CellEdit>): CellEdit => ({
    localDate: '2027-03-01',
    column,
    localStartTime: '13:15',
    localEndTime: '13:45',
    holderMode: 'SINGLE',
    holders: ['a'],
    cancelled: false,
    ...over,
  });

  it('compares edits with the live holders only', () => {
    expect(cellChange(edit({}), slot)).toBe('unchanged');
    expect(cellChange(edit({ localStartTime: '13:20' }), slot)).toBe('time');
    expect(cellChange(edit({ holders: ['b'] }), slot)).toBe('holders');
    expect(cellChange(edit({ holders: ['b'], localEndTime: '14:00' }), slot)).toBe(
      'time-and-holders',
    );
    expect(cellChange(edit({ cancelled: true }), slot)).toBe('cancel');
    expect(cellChange(edit({}), undefined)).toBe('new');
    expect(cellChange(edit({ cancelled: true }), undefined)).toBe('unchanged');
  });

  it('sends a work location for new slots only; existing slots keep theirs (Imam D3)', () => {
    const loc = '00000000-0000-4000-8000-00000000000a';
    expect(cellLocation(edit({}), undefined, loc)).toEqual({ workLocationId: loc });
    // A cancelled slot that is reinstated keeps its own location (review L6).
    expect(cellChange(edit({}), { ...slot, status: 'CANCELLED' })).toBe('new');
    expect(cellLocation(edit({}), { ...slot, status: 'CANCELLED' }, loc)).toEqual({});
    expect(cellLocation(edit({}), undefined, '')).toEqual({});
    expect(cellLocation(edit({}), slot, loc)).toEqual({});
    expect(cellLocation(edit({ localStartTime: '13:20' }), slot, loc)).toEqual({});
    expect(cellLocation(edit({ cancelled: true }), undefined, loc)).toEqual({});
  });
});

describe('wall-time arithmetic (never wraps past midnight)', () => {
  it('shifts within the day and refuses to cross it', () => {
    expect(shiftWallTime('13:15', 10)).toBe('13:25');
    expect(shiftWallTime('00:05', -10)).toBeNull();
    expect(shiftWallTime('23:55', 5)).toBeNull();
    expect(minutesBetween('13:15', '13:45')).toBe(30);
    expect(minutesBetween('13:45', '13:15')).toBeNull();
  });

  it('labels series keys', () => {
    expect(seriesLabel('salah:dhuhr')).toBe('Dhuhr');
    expect(seriesLabel('salah:jumuah', '2')).toBe('Jumuah (2)');
    expect(seriesLabel('adhan:early_fajr')).toBe('Early Fajr');
  });
});

describe('timetable columns', () => {
  it('parses series keys with optional congregations and rejects invalid keys', async () => {
    const { parseColumns } = await import('./scheduling');
    expect(parseColumns('salah:fajr, salah:jumuah/2 ,salah:fajr').columns).toEqual([
      { seriesKey: 'salah:fajr', congregationKey: 'main' },
      { seriesKey: 'salah:jumuah', congregationKey: '2' },
    ]);
    expect(parseColumns('Salah:Fajr').error).toContain('not a valid series key');
    expect(parseColumns(' , ').error).toBe('Enter at least one series key.');
  });
});
