import type { AttendanceIdentity } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { IdempotentOperation } from './idempotency';
import {
  cidrsProblem,
  deviceOperations,
  formatCountdown,
  groupCode,
  groupPin,
  identityOperations,
  identitySummary,
  KIOSK_ERROR_TITLE,
  parseCidrs,
  secondsUntil,
} from './kiosk-admin';

const identity = (over: Partial<AttendanceIdentity> = {}): AttendanceIdentity => ({
  personId: '00000000-0000-4000-8000-000000000001',
  attendanceNumber: null,
  pinSet: false,
  pinSetAt: null,
  pinSetMethod: null,
  suspended: false,
  suspendedAt: null,
  lockedUntil: null,
  deviceLocks: 0,
  eligibility: 'ELIGIBLE',
  version: null,
  ...over,
});

describe('device operations', () => {
  it('offers only what the lifecycle allows', () => {
    expect(deviceOperations('PENDING_ENROLLMENT')).toEqual({
      edit: true,
      suspend: false,
      resume: false,
      revoke: true,
      newEnrollmentCode: true,
    });
    expect(deviceOperations('ACTIVE')).toMatchObject({
      suspend: true,
      resume: false,
      revoke: true,
    });
    expect(deviceOperations('SUSPENDED')).toMatchObject({ suspend: false, resume: true });
  });

  it('never offers a rotation code for an active device (the kiosk app cannot use one)', () => {
    expect(deviceOperations('ACTIVE').newEnrollmentCode).toBe(false);
    expect(deviceOperations('SUSPENDED').newEnrollmentCode).toBe(false);
  });

  it('offers nothing for a revoked device (terminal)', () => {
    expect(Object.values(deviceOperations('REVOKED')).every((v) => v === false)).toBe(true);
  });
});

describe('one-time values', () => {
  it('groups codes and PINs for reading without changing them', () => {
    expect(groupCode('ABCDE23456')).toBe('ABCDE-23456');
    expect(groupPin('482913')).toBe('482 913');
    expect(groupCode('SHORT')).toBe('SHORT');
  });

  it('counts down to the expiry and never below zero', () => {
    const now = Date.parse('2026-12-20T15:00:00Z');
    expect(secondsUntil('2026-12-20T15:15:00Z', now)).toBe(900);
    expect(secondsUntil('2026-12-20T14:59:00Z', now)).toBe(0);
    expect(formatCountdown(900)).toBe('15:00');
    expect(formatCountdown(61)).toBe('1:01');
  });
});

describe('networks', () => {
  it('splits by line or comma, trims and removes duplicates', () => {
    expect(parseCidrs(' 192.0.2.0/24\n\n198.51.100.7, 192.0.2.0/24 \n2001:db8::/48')).toEqual([
      '192.0.2.0/24',
      '198.51.100.7',
      '2001:db8::/48',
    ]);
    expect(parseCidrs('')).toEqual([]);
  });

  it('flags obvious mistakes and the limit; the API validates the rest', () => {
    expect(cidrsProblem(['192.0.2.0/24'])).toBeNull();
    expect(cidrsProblem([])).toBeNull();
    expect(cidrsProblem(['office wifi'])).toMatch(/not an IP address/);
    expect(cidrsProblem(Array.from({ length: 21 }, (_, i) => `192.0.2.${i}`))).toMatch(
      /at most 20/,
    );
  });
});

describe('identities', () => {
  it('never describes a PIN value, only whether one is set and how', () => {
    const s = identitySummary(
      identity({ attendanceNumber: '40213', pinSet: true, pinSetMethod: 'ADMIN_ISSUED' }),
    );
    expect(s).toEqual({
      number: '40213',
      pin: 'Issued by an administrator',
      state: 'Usable at a kiosk',
    });
    expect(identitySummary(identity({ pinSet: true, pinSetMethod: 'SELF_SET' })).pin).toBe(
      'Set by the person',
    );
  });

  it('reports suspension and lockouts', () => {
    expect(
      identitySummary(
        identity({
          attendanceNumber: '40213',
          pinSet: true,
          suspended: true,
          lockedUntil: '2026-12-20T16:00:00Z',
          deviceLocks: 2,
        }),
      ).state,
    ).toBe('Suspended · Temporarily locked · Locked on 2 devices');
  });

  it('needs an employee ID before a PIN; reset once one is set; never changes the ID', () => {
    expect(identityOperations(identity())).toEqual({
      pin: null,
      unlock: false,
      suspend: false,
      restore: false,
    });
    expect(identitySummary(identity()).number).toBe('No employee ID');
    expect(identityOperations(identity({ attendanceNumber: '0040213' }))).toMatchObject({
      pin: 'ISSUE',
    });
    // ID-1: the summary shows the employee ID exactly as entered (leading zeros kept).
    expect(identitySummary(identity({ attendanceNumber: '0040213' })).number).toBe('0040213');
    expect(Object.keys(identityOperations(identity()))).not.toContain('number');
    expect(identityOperations(identity({ attendanceNumber: '40213', pinSet: true })).pin).toBe(
      'RESET',
    );
  });

  it('keeps unlock, suspension and restoration distinct (P4-O1)', () => {
    const base = { attendanceNumber: '40213', pinSet: true };
    expect(identityOperations(identity(base))).toMatchObject({
      unlock: false,
      suspend: true,
      restore: false,
    });
    expect(identityOperations(identity({ ...base, deviceLocks: 1 })).unlock).toBe(true);
    expect(identityOperations(identity({ ...base, suspended: true }))).toMatchObject({
      suspend: false,
      restore: true,
      unlock: false,
    });
  });
});

describe('credential requests', () => {
  it('reuse the key while the request is unchanged and use a new one when it changes', () => {
    let n = 0;
    const op = new IdempotentOperation(() => `key-${++n}`);
    const first = op.keyFor({ reason: 'Synthetic' });
    expect(op.keyFor({ reason: 'Synthetic' })).toBe(first);
    expect(op.keyFor({ reason: 'Other' })).not.toBe(first);
    op.reset();
    expect(op.keyFor({ reason: 'Synthetic' })).toBe('key-3');
  });

  it('explain a refused replay and a self-issuance refusal', () => {
    expect(KIOSK_ERROR_TITLE.REPLAY_NOT_ALLOWED).toBe('This was already done');
    expect(KIOSK_ERROR_TITLE.SELF_ENTRY).toMatch(/own kiosk PIN/);
  });
});
