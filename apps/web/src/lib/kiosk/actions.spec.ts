import type { KioskAttendanceState, KioskCaptureResponse } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import {
  confirmationOf,
  formatTime,
  isDeviceRefusal,
  isFinalAfterReplay,
  isStateConflict,
  offeredActions,
  presenceLabel,
  refusalMessage,
  stateSummary,
} from './actions';

const NONE: KioskAttendanceState = {
  session: 'NONE',
  sessionStartedAt: null,
  stale: false,
  clockOutAllowed: false,
  break: 'NONE',
  breakStartedAt: null,
};
const OPEN: KioskAttendanceState = {
  session: 'OPEN',
  sessionStartedAt: '2027-01-04T13:31:00Z',
  stale: false,
  clockOutAllowed: true,
  break: 'NONE',
  breakStartedAt: null,
};
const names = (state: KioskAttendanceState, cats: ('CLOCK' | 'BREAK' | 'PRESENCE')[]) =>
  offeredActions(state, cats).map((a) => a.action);

describe('offeredActions (FRONTEND-AND-UX §4.3)', () => {
  it('not clocked in: clock in, plus a reviewed clock-out without a clock-in', () => {
    expect(names(NONE, ['CLOCK', 'BREAK'])).toEqual(['CLOCK_IN', 'RECORD_ORPHAN_CLOCK_OUT']);
    expect(names(NONE, ['PRESENCE'])).toEqual([]);
  });

  it('clocked in: clock out, and start break only with the BREAK category', () => {
    expect(names(OPEN, ['CLOCK', 'BREAK'])).toEqual(['CLOCK_OUT', 'BREAK_START']);
    expect(names(OPEN, ['CLOCK'])).toEqual(['CLOCK_OUT']);
  });

  it('closing an open session is offered even without any category (KIOSK-SECURITY §4.6)', () => {
    expect(names(OPEN, [])).toEqual(['CLOCK_OUT']);
    expect(names({ ...OPEN, break: 'OPEN', breakStartedAt: OPEN.sessionStartedAt }, [])).toEqual([
      'BREAK_END',
      'CLOCK_OUT',
    ]);
  });

  it('stale session: clock out now within the maximum, or start a new session', () => {
    expect(names({ ...OPEN, stale: true }, ['CLOCK'])).toEqual([
      'CLOCK_OUT',
      'START_NEW_AFTER_STALE',
    ]);
    const pastMax = { ...OPEN, stale: true, clockOutAllowed: false };
    expect(names(pastMax, ['CLOCK'])).toEqual(['START_NEW_AFTER_STALE']);
    expect(offeredActions(pastMax, ['CLOCK'])[0]?.tone).toBe('primary');
    expect(names(pastMax, [])).toEqual([]);
  });

  it('offers nothing to close while the server says clocking out is not allowed', () => {
    expect(names({ ...OPEN, clockOutAllowed: false }, ['CLOCK', 'BREAK'])).toEqual([]);
  });
});

describe('messages', () => {
  it('uses one generic message for every identification failure', () => {
    expect(refusalMessage('KIOSK_IDENTIFICATION_FAILED')).toBe(
      'Employee ID or PIN not recognised.',
    );
    expect(refusalMessage('VALIDATION_FAILED')).toBe('Employee ID or PIN not recognised.');
  });

  it('never shows a count for throttling and has a safe default', () => {
    expect(refusalMessage('KIOSK_THROTTLED')).toBe('Please wait a moment and try again.');
    expect(refusalMessage('SOMETHING_NEW')).toMatch(/could not be recorded/);
  });

  it('classifies device refusals and state conflicts', () => {
    expect(isDeviceRefusal('DEVICE_NOT_REGISTERED')).toBe(true);
    expect(isDeviceRefusal('DEVICE_SUSPENDED')).toBe(true);
    expect(isDeviceRefusal('KIOSK_THROTTLED')).toBe(false);
    expect(isStateConflict('ALREADY_CLOCKED_IN')).toBe(true);
    expect(isStateConflict('INTERACTION_EXPIRED')).toBe(false);
  });

  it('on a retry, only refusals decided after the replay lookup are final (P4-D8)', () => {
    // Decided after the server looked for the first attempt's committed result: final.
    for (const code of [
      'ALREADY_CLOCKED_IN',
      'NOT_CLOCKED_IN',
      'INTERACTION_EXPIRED',
      'ACTION_NOT_PERMITTED',
      'ALREADY_CONFIRMED',
      'OCCURRENCE_NOT_ELIGIBLE',
      'SESSION_RULES_UNAVAILABLE',
    ]) {
      expect(isFinalAfterReplay(code)).toBe(true);
    }
    // Decided before it (or ambiguous): the first attempt may still have been recorded.
    for (const code of [
      'KIOSK_THROTTLED',
      'RATE_LIMITED',
      'DEVICE_NOT_REGISTERED',
      'DEVICE_SUSPENDED',
      'BAD_REQUEST',
      'ROUTE_NOT_FOUND',
      'CONFLICT',
      'UNKNOWN',
    ]) {
      expect(isFinalAfterReplay(code)).toBe(false);
    }
  });

  it('labels responsibilities from the duty label, else the slot and congregation', () => {
    const base = {
      occurrenceId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      startAt: '2027-01-04T18:15:00Z',
      endAt: '2027-01-04T18:45:00Z',
      withinWindow: true,
      alreadyCovered: false,
    };
    expect(presenceLabel({ ...base, label: 'Dhuhr', slotLabel: 'x', congregation: null })).toBe(
      'Dhuhr',
    );
    expect(presenceLabel({ ...base, label: null, slotLabel: 'jumuah', congregation: '2' })).toBe(
      'jumuah (congregation 2)',
    );
    expect(presenceLabel({ ...base, label: null, slotLabel: null, congregation: null })).toBe(
      'Scheduled responsibility',
    );
  });

  it('formats times in the tablet time zone, with the weekday when not today', () => {
    const at = new Date(2027, 0, 4, 8, 31);
    expect(formatTime(at.toISOString(), new Date(2027, 0, 4, 12, 0))).toBe('08:31');
    expect(formatTime(at.toISOString(), new Date(2027, 0, 5, 12, 0))).toMatch(/^Mon\.? 08:31$/);
  });

  it('summarises the state without anything but the Person’s own times', () => {
    expect(stateSummary(NONE)).toBe('Not clocked in.');
    expect(stateSummary({ ...OPEN, stale: true })).toMatch(/^Still clocked in since /);
  });
});

describe('confirmationOf (success only from the server’s committed answer)', () => {
  const response: KioskCaptureResponse = {
    result: 'RECORDED',
    action: 'CLOCK_IN',
    eventId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    recordedAt: new Date(2027, 0, 4, 8, 31).toISOString(),
    state: OPEN,
    message: 'Clocked in.',
  };
  const pending = { action: 'CLOCK_IN' as const, label: 'Clock in', body: new Uint8Array() };

  it('uses the server message and the server time', () => {
    expect(confirmationOf(pending, response, false).title).toMatch(/^Clocked in at /);
  });

  it('says "Already recorded" for a replayed result', () => {
    expect(confirmationOf(pending, response, true).title).toMatch(/^Already recorded at /);
  });

  it('flags presence outside the window and keeps the open session visible', () => {
    const text = confirmationOf(
      { action: 'PRESENCE_CONFIRM', label: 'Dhuhr', body: new Uint8Array() },
      {
        ...response,
        action: 'PRESENCE_CONFIRM',
        message: 'Confirmed.',
        presence: {
          occurrenceId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
          status: 'FLAGGED',
          withinWindow: false,
        },
      },
      false,
    );
    expect(text.title).toMatch(/^Dhuhr confirmed at /);
    expect(text.lines).toEqual([
      'Recorded for review: this is outside the usual time.',
      'Your clocked-in session is still open.',
    ]);
  });
});
