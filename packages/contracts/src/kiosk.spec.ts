import { describe, expect, it } from 'vitest';
import {
  EMPLOYEE_ID_PATTERN,
  employeeIdKey,
  employeeIdSchema,
  issueCustomPinResponseSchema,
  issuePinRequestSchema,
  issuePinResponseSchema,
  KIOSK_PIN_MAX_DIGITS,
  KIOSK_PIN_MIN_DIGITS,
  KIOSK_SELF_SET_PIN_PATTERN,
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
    expect(trivialPinReason('123', null)).toMatch(/4 to 6 digits/);
    expect(trivialPinReason('1234567', null)).toMatch(/4 to 6 digits/);
    expect(trivialPinReason('12a4', null)).toMatch(/4 to 6 digits/);
  });

  it('applies the same trivial rules to 4- and 5-digit PINs (custom kiosk PINs)', () => {
    for (const p of ['0000', '7777', '1234', '6789', '4321', '3210', '00000', '23456', '76543']) {
      expect(trivialPinReason(p, null)).not.toBeNull();
    }
    // A short PIN contained in the employee ID repeats it.
    expect(trivialPinReason('4829', '94829130')).toMatch(/employee ID/);
    expect(trivialPinReason('82913', '1482913')).toMatch(/employee ID/);
    // Leading zeros are digits like any other.
    for (const p of ['0482', '04829', '048291', '0907', '00071']) {
      expect(trivialPinReason(p, '55555')).toBeNull();
    }
  });

  it('accepts 4-, 5- and 6-digit PINs as text at the kiosk, leading zeros kept', () => {
    for (const pin of ['0482', '04829', '048291', '9071', '90713', '907132']) {
      expect(kioskIdentifyRequestSchema.parse({ attendanceNumber: '12345', pin })).toEqual({
        attendanceNumber: '12345',
        pin,
      });
    }
    for (const pin of ['', '1', '123', '1234567', '12 34', '12a4', '１２３４', ' 1234', '1234\n']) {
      expect(kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '12345', pin }).success).toBe(
        false,
      );
    }
    expect(
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '12345', pin: 4829 }).success,
    ).toBe(false);
    expect(KIOSK_PIN_MIN_DIGITS).toBe(4);
    expect(KIOSK_PIN_MAX_DIGITS).toBe(6);
  });

  it('issue requests: generated (no PIN) or a confirmed custom PIN of 4 to 6 digits', () => {
    expect(issuePinRequestSchema.parse({ reason: 'Synthetic' })).toEqual({ reason: 'Synthetic' });
    for (const pin of ['0482', '04829', '048291']) {
      expect(
        issuePinRequestSchema.parse({
          reason: 'Synthetic',
          customPin: pin,
          customPinConfirmation: pin,
        }),
      ).toEqual({ reason: 'Synthetic', customPin: pin, customPinConfirmation: pin });
    }
    const cases: [Record<string, unknown>, string][] = [
      [{ customPin: '0482' }, 'customPinConfirmation'],
      [{ customPinConfirmation: '0482' }, 'customPin'],
      [{ customPin: '0482', customPinConfirmation: '0483' }, 'customPinConfirmation'],
      [{ customPin: '0482', customPinConfirmation: '04820' }, 'customPinConfirmation'],
      [{ customPin: '048', customPinConfirmation: '048' }, 'customPin'],
      [{ customPin: '0482913', customPinConfirmation: '0482913' }, 'customPin'],
      [{ customPin: '04a2', customPinConfirmation: '04a2' }, 'customPin'],
      [{ customPin: '', customPinConfirmation: '' }, 'customPin'],
    ];
    for (const [extra, path] of cases) {
      const r = issuePinRequestSchema.safeParse({ reason: 'Synthetic', ...extra });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.path.join('.'))).toContain(path);
      // Validation messages never echo the submitted PIN.
      for (const v of Object.values(extra)) {
        if (typeof v === 'string' && v.length > 0) {
          expect(JSON.stringify(r.error?.issues.map((i) => i.message))).not.toContain(v);
        }
      }
    }
    expect(
      issuePinRequestSchema.safeParse({
        reason: 'Synthetic',
        customPin: 482913,
        customPinConfirmation: 482913,
      }).success,
    ).toBe(false);
    expect(issuePinRequestSchema.safeParse({ reason: 'Synthetic', pin: '482913' }).success).toBe(
      false,
    );
  });

  it('refuses a reason that carries the custom PIN (the reason is audited)', () => {
    for (const reason of [
      'New PIN 0482',
      'pin 04 82 for door',
      'code 04-82',
      'x0482y',
      'code 0/4_8,2',
      'code (04)82',
      'code \uFF10\uFF14\uFF18\uFF12', // full-width digits
      'code \u24EA482', // circled digit zero
      'code \u0660\u0664\u0668\u0662', // Arabic-Indic digits
      'code \u0966\u096A\u096E\u0968', // Devanagari digits
    ]) {
      const r = issuePinRequestSchema.safeParse({
        reason,
        customPin: '0482',
        customPinConfirmation: '0482',
      });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.path.join('.'))).toEqual(['reason']);
      expect(JSON.stringify(r.error?.issues.map((i) => i.message))).not.toContain('0482');
    }
    expect(
      issuePinRequestSchema.safeParse({
        reason: 'Owner chose the PIN with the employee, 2026-12-30',
        customPin: '0482',
        customPinConfirmation: '0482',
      }).success,
    ).toBe(true);
  });

  it('generated and self-set PINs stay six digits; a custom result never carries the PIN', () => {
    expect(
      setOwnPinRequestSchema.safeParse({ currentPassword: 'x', totpCode: '123456', newPin: '4829' })
        .success,
    ).toBe(false);
    expect(
      setOwnPinRequestSchema.safeParse({
        currentPassword: 'x',
        totpCode: '123456',
        newPin: '048291',
      }).success,
    ).toBe(true);
    expect(KIOSK_SELF_SET_PIN_PATTERN.test('04829')).toBe(false);
    const identity = {
      personId: '00000000-0000-4000-8000-000000000001',
      attendanceNumber: '12345',
      pinSet: true,
      pinSetAt: '2026-12-30T12:00:00.000Z',
      pinSetMethod: 'ADMIN_ISSUED',
      suspended: false,
      suspendedAt: null,
      lockedUntil: null,
      deviceLocks: 0,
      eligibility: 'ELIGIBLE',
      version: 2,
    };
    expect(issuePinResponseSchema.safeParse({ pin: '4829', identity }).success).toBe(false);
    expect(issuePinResponseSchema.safeParse({ pin: '048291', identity }).success).toBe(true);
    expect(
      issueCustomPinResponseSchema.safeParse({ pin: null, custom: true, identity }).success,
    ).toBe(true);
    expect(
      issueCustomPinResponseSchema.safeParse({ pin: '4829', custom: true, identity }).success,
    ).toBe(false);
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
      kioskIdentifyRequestSchema.safeParse({ attendanceNumber: '00042', pin: '482' }).success,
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
