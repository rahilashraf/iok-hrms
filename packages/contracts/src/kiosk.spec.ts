import { describe, expect, it } from 'vitest';
import {
  EMPLOYEE_ID_PATTERN,
  employeeIdKey,
  employeeIdSchema,
  kioskIdentifyRequestSchema,
  kioskSigningInput,
  setOwnPinRequestSchema,
  trivialPinReason,
} from './kiosk.js';

describe('kiosk contracts (Batch 4.2)', () => {
  it('builds the versioned canonical signing text and refuses ambiguous fields', () => {
    expect(
      kioskSigningInput({
        method: 'POST',
        path: '/api/v1/kiosk/identify',
        bodySha256Hex: 'ab',
        nonce: 'n',
        interactionSha256Hex: '',
        deviceId: 'd',
        credentialVersion: 2,
      }),
    ).toBe('IOK-KIOSK-V2\nPOST\n/api/v1/kiosk/identify\nab\nn\n\nd\n2');
    // Line 6 binds an interaction token by its digest (closeout correction).
    const digest = 'a'.repeat(64);
    expect(
      kioskSigningInput({
        method: 'POST',
        path: '/api/v1/kiosk/end-interaction',
        bodySha256Hex: 'ab',
        nonce: 'n',
        interactionSha256Hex: digest,
        deviceId: 'd',
        credentialVersion: 2,
      }).split('\n'),
    ).toEqual([
      'IOK-KIOSK-V2',
      'POST',
      '/api/v1/kiosk/end-interaction',
      'ab',
      'n',
      digest,
      'd',
      '2',
    ]);
    // Only a lowercase hex digest or nothing: never the raw token or another representation.
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'tokenvalue']) {
      expect(() =>
        kioskSigningInput({
          method: 'POST',
          path: '/p',
          bodySha256Hex: '',
          nonce: '',
          interactionSha256Hex: bad,
          deviceId: 'd',
          credentialVersion: 1,
        }),
      ).toThrow(/interaction digest/);
    }
    expect(() =>
      kioskSigningInput({
        method: 'POST',
        path: '/x\nGET',
        bodySha256Hex: '',
        nonce: '',
        interactionSha256Hex: '',
        deviceId: 'd',
        credentialVersion: 1,
      }),
    ).toThrow(/line breaks/);
  });

  it('refuses the approved trivial PINs only', () => {
    for (const p of ['000000', '111111', '123456', '345678', '987654', '654321']) {
      expect(trivialPinReason(p, null)).not.toBeNull();
    }
    expect(trivialPinReason('912345', '12345')).toMatch(/employee ID/);
    expect(trivialPinReason('123459', '12345')).toMatch(/employee ID/);
    // ID-1: a longer employee ID that contains the PIN is refused too.
    expect(trivialPinReason('482913', '9482913')).toMatch(/employee ID/);
    expect(trivialPinReason('482913', '0004829130')).toMatch(/employee ID/);
    expect(trivialPinReason('482913', '1234567890')).toBeNull();
    for (const p of ['482913', '121212', '102938', '582914'])
      expect(trivialPinReason(p, '00042')).toBeNull();
    expect(trivialPinReason('12345', null)).toMatch(/six digits/);
  });

  it('the employee ID is 5-10 digits as text; zero-equivalence uses the stripped key', () => {
    for (const id of ['00042', '12345', '1234567', '0000000001', '9999999999']) {
      expect(employeeIdSchema.parse(id)).toBe(id);
      expect(kioskIdentifyRequestSchema.parse({ attendanceNumber: id, pin: '482913' })).toEqual({
        attendanceNumber: id,
        pin: '482913',
      });
    }
    for (const bad of [
      '1234',
      '12345678901',
      '12 345',
      '1234a',
      '-12345',
      '',
      ' 12345',
      12345,
      // Owner decision 2026-12-25: no all-zero ID, at any length.
      '00000',
      '0000000',
      '0000000000',
    ]) {
      expect(employeeIdSchema.safeParse(bad).success, String(bad)).toBe(false);
    }
    expect(employeeIdKey('012345')).toBe(employeeIdKey('12345'));
    expect(employeeIdKey('0012345')).toBe('12345');
    expect(employeeIdKey('120345')).not.toBe(employeeIdKey('12345'));
    expect(
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '00000', pin: '482913' }).success,
    ).toBe(false);
    expect(EMPLOYEE_ID_PATTERN.test('00001')).toBe(true);
    expect(EMPLOYEE_ID_PATTERN.test('0000000000')).toBe(false);
  });

  it('identification takes a 5-10 digit number (leading zeros kept) and a six-digit PIN', () => {
    expect(kioskIdentifyRequestSchema.parse({ attendanceNumber: '00042', pin: '482913' })).toEqual({
      attendanceNumber: '00042',
      pin: '482913',
    });
    expect(
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: 42, pin: '482913' }).success,
    ).toBe(false);
    expect(
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '0042', pin: '482913' }).success,
    ).toBe(false);
    expect(
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '00042', pin: '48291' }).success,
    ).toBe(false);
    const bad = setOwnPinRequestSchema.safeParse({
      currentPassword: 'x',
      totpCode: '123456',
      newPin: 'abcdef',
    });
    expect(bad.success).toBe(false);
    // Validation messages never echo the submitted PIN.
    expect(JSON.stringify(bad.error)).not.toContain('abcdef');
  });
});
