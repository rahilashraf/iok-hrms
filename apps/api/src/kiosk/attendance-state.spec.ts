import { describe, expect, it } from 'vitest';
import {
  type AttendanceSnapshot,
  NO_ATTENDANCE_STATE,
  type OpenSessionRow,
  stateOf,
} from './attendance-state.js';
import { offeredActions } from './kiosk-identify.service.js';

/** Batch 4.3A: the kiosk physical state (P4-D12; KIOSK-SECURITY §4.6) and the offered actions. */
describe('stateOf', () => {
  const start = new Date('2027-06-03T12:00:00.000Z'); // 08:00 in Toronto
  const session = (maxMinutes = 960): OpenSessionRow => ({
    id: 's1',
    local_date: new Date('2027-06-03T00:00:00.000Z'),
    start_at: start,
    horizon_at: new Date(start.getTime() + maxMinutes * 60_000),
    max_session_minutes: maxMinutes,
    long_session_minutes: null,
    version: 1,
  });
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

  it('same day, inside the maximum: not stale; clock-out allowed only after the start instant', () => {
    expect(stateOf(session(), null, at(0), '2027-06-03')).toMatchObject({
      session: 'OPEN',
      stale: false,
      clockOutAllowed: false,
      break: 'NONE',
    });
    expect(stateOf(session(), null, at(1), '2027-06-03')).toMatchObject({
      stale: false,
      clockOutAllowed: true,
    });
  });

  it('exactly at the maximum: clock-out still allowed (end ≤ horizon); one millisecond later: stale, refused', () => {
    expect(stateOf(session(), null, at(960), '2027-06-04')).toMatchObject({
      clockOutAllowed: true,
    });
    const after = new Date(at(960).getTime() + 1);
    expect(stateOf(session(), null, after, '2027-06-04')).toMatchObject({
      stale: true,
      clockOutAllowed: false,
    });
  });

  it('an earlier local start date makes the session stale even inside the maximum (overnight)', () => {
    expect(stateOf(session(), null, at(600), '2027-06-04')).toMatchObject({
      stale: true,
      clockOutAllowed: true,
    });
  });

  it('reports an open break and its start', () => {
    const b = { id: 'b1', start_at: at(30) };
    expect(stateOf(session(), b, at(40), '2027-06-03')).toMatchObject({
      break: 'OPEN',
      breakStartedAt: at(30).toISOString(),
    });
  });
});

describe('offeredActions', () => {
  const open = (clockOutAllowed: boolean, brk: 'NONE' | 'OPEN'): AttendanceSnapshot => ({
    session: null,
    openBreak: null,
    state: {
      session: 'OPEN',
      sessionStartedAt: '2027-06-03T12:00:00.000Z',
      stale: !clockOutAllowed,
      clockOutAllowed,
      break: brk,
      breakStartedAt: brk === 'OPEN' ? '2027-06-03T13:00:00.000Z' : null,
    },
  });
  const none: AttendanceSnapshot = { session: null, openBreak: null, state: NO_ATTENDANCE_STATE };
  const all = ['CLOCK', 'BREAK', 'PRESENCE'] as const;

  it('without a session: the policy actions the device permits', () => {
    expect(offeredActions(['CLOCK', 'BREAK'], none, all)).toEqual(['CLOCK', 'BREAK']);
    expect(offeredActions(['CLOCK', 'BREAK'], none, ['CLOCK'])).toEqual(['CLOCK']);
    expect(offeredActions([], none, all)).toEqual([]);
  });

  it('an open, closeable session can always be closed, whatever the current policy (§4.6)', () => {
    expect(offeredActions([], open(true, 'NONE'), all)).toEqual(['CLOCK']);
    expect(offeredActions([], open(true, 'OPEN'), all)).toEqual(['CLOCK', 'BREAK']);
  });

  it('past the maximum nothing is added (start-new needs current eligibility)', () => {
    expect(offeredActions([], open(false, 'OPEN'), all)).toEqual([]);
  });

  it('never offers what the device does not permit', () => {
    expect(offeredActions([], open(true, 'OPEN'), ['CLOCK'])).toEqual(['CLOCK']);
    expect(offeredActions(['CLOCK'], open(true, 'NONE'), ['PRESENCE'])).toEqual([]);
  });
});
