import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ageReclassificationRequestSchema,
  createContactRequestSchema,
  createEmergencyContactRequestSchema,
  createPersonRequestSchema,
  setEmployeeIdRequestSchema,
  duplicateCandidateSchema,
  EXCLUDED_FIELD_NAMES,
  emergencyContactRecordSchema,
  normalizeEmail,
  normalizePhone,
  personCreatedResponseSchema,
  personDetailSchema,
  personDisplayName,
  personHistoryResponseSchema,
  personLifecycleResponseSchema,
  personListQuerySchema,
  personListResponseSchema,
  personRevisionSchema,
  personSummarySchema,
  protectedDetailsSchema,
  TIER_2_FIELD_NAMES,
  updatePersonRequestSchema,
  updateProtectedDetailsRequestSchema,
  workContactSchema,
} from './index.js';

/** Every object key reachable in a zod schema (recursing into objects, arrays, unions). */
function fieldNames(schema: z.ZodType): Set<string> {
  const names = new Set<string>();
  const visit = (s: unknown): void => {
    const def = (s as { def?: Record<string, unknown> } | undefined)?.def;
    if (!def) return;
    const shape = (s as { shape?: Record<string, unknown> }).shape;
    if (def.type === 'object' && shape) {
      for (const [key, value] of Object.entries(shape)) {
        names.add(key);
        visit(value);
      }
      return;
    }
    for (const key of ['element', 'innerType', 'in', 'out', 'schema']) {
      if (def[key]) visit(def[key]);
    }
    if (Array.isArray(def.options)) for (const o of def.options) visit(o);
  };
  visit(schema);
  return names;
}

const TIER_1_RESPONSES = {
  personSummarySchema,
  personListResponseSchema,
  personDetailSchema,
  personCreatedResponseSchema,
  personLifecycleResponseSchema,
  workContactSchema,
  duplicateCandidateSchema,
};

describe('people contracts: privacy tiers', () => {
  it.each(Object.entries(TIER_1_RESPONSES))('%s carries no tier-2 field', (_name, schema) => {
    const names = fieldNames(schema);
    expect(names.size).toBeGreaterThan(0);
    for (const field of TIER_2_FIELD_NAMES) expect(names.has(field), field).toBe(false);
  });

  it('the tier-2 schema really holds the tier-2 fields (the scan is not vacuous)', () => {
    const names = fieldNames(protectedDetailsSchema);
    for (const field of [
      'dateOfBirth',
      'ageVerification',
      'personalContacts',
      'emergencyContacts',
    ]) {
      expect(names.has(field)).toBe(true);
    }
    expect(fieldNames(personHistoryResponseSchema).has('protectedSnapshot')).toBe(true);
  });

  it('no people schema collects excluded information (decision P9)', () => {
    const all = [
      ...Object.values(TIER_1_RESPONSES),
      protectedDetailsSchema,
      emergencyContactRecordSchema,
      personRevisionSchema,
      createPersonRequestSchema,
      updatePersonRequestSchema,
      updateProtectedDetailsRequestSchema,
      createEmergencyContactRequestSchema,
    ];
    for (const schema of all) {
      const names = [...fieldNames(schema)].map((n) => n.toLowerCase());
      for (const excluded of EXCLUDED_FIELD_NAMES) {
        expect(
          names.some((n) => n.includes(excluded.toLowerCase())),
          excluded,
        ).toBe(false);
      }
    }
  });
});

describe('people contracts: requests', () => {
  const base = { legalGivenNames: 'Amina', ageCategory: 'KNOWN_ADULT', employeeId: '0012345' };

  it('requires an explicit age category (no silent default, P39)', () => {
    expect(
      createPersonRequestSchema.safeParse({ legalGivenNames: 'Amina', employeeId: '0012345' })
        .success,
    ).toBe(false);
    for (const ageCategory of ['KNOWN_ADULT', 'KNOWN_MINOR', 'UNKNOWN']) {
      expect(createPersonRequestSchema.safeParse({ ...base, ageCategory }).success).toBe(true);
    }
    expect(createPersonRequestSchema.safeParse({ ...base, ageCategory: 'ADULT' }).success).toBe(
      false,
    );
  });

  it('requires a manually entered employee ID of 5 to 10 digits, kept as typed (ID-1..ID-5)', () => {
    const { employeeId: _omitted, ...noId } = base;
    expect(createPersonRequestSchema.safeParse(noId).success).toBe(false);
    // Owner decision 2026-12-25: all-zero IDs are refused; leading zeros otherwise stay allowed.
    for (const employeeId of [
      '1234',
      '12345678901',
      '12a45',
      ' 12345',
      '',
      '１２３４５',
      '00000',
      '0000000000',
    ]) {
      expect(createPersonRequestSchema.safeParse({ ...base, employeeId }).success).toBe(false);
    }
    for (const employeeId of ['00001', '01234', '1234567', '0012345678']) {
      expect(createPersonRequestSchema.parse({ ...base, employeeId }).employeeId).toBe(employeeId);
    }
    expect(personListQuerySchema.safeParse({ hasEmployeeId: 'false' }).success).toBe(true);
    expect(personListQuerySchema.safeParse({ hasEmployeeId: 'no' }).success).toBe(false);
    expect(
      setEmployeeIdRequestSchema.safeParse({ employeeId: '12345', version: 1, reason: 'x' })
        .success,
    ).toBe(true);
    for (const bad of [
      { employeeId: '12345', version: 1 },
      { employeeId: '12345', version: 1, reason: '' },
      { employeeId: '1234', version: 1, reason: 'x' },
      { employeeId: '000000', version: 1, reason: 'x' },
      { employeeId: '12345', reason: 'x' },
      { employeeId: '12345', version: 1, reason: 'x', extra: 1 },
    ]) {
      expect(setEmployeeIdRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts a single name (no assumed family name) and needs a letter', () => {
    expect(
      createPersonRequestSchema.parse({ ...base, legalGivenNames: '  Sukarno ' }),
    ).toMatchObject({
      legalGivenNames: 'Sukarno',
    });
    expect(createPersonRequestSchema.safeParse({ ...base, legalGivenNames: '---' }).success).toBe(
      false,
    );
  });

  it('is strict: no unapproved or excluded fields, no date of birth at creation', () => {
    for (const extra of [
      { dateOfBirth: '2000-01-01' },
      { sin: '1' },
      { homeAddress: 'x' },
      { status: 'ACTIVE' },
    ]) {
      expect(createPersonRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
    expect(
      updatePersonRequestSchema.safeParse({ version: 1, ageCategory: 'KNOWN_ADULT' }).success,
    ).toBe(false);
    // Batch 2.4 and 2.5 filters are accepted; later-batch filters are still rejected.
    expect(
      personListQuerySchema.safeParse({ programId: '00000000-0000-4000-8000-000000000000' })
        .success,
    ).toBe(true);
    expect(personListQuerySchema.safeParse({ hasAccount: 'true' }).success).toBe(true);
    expect(personListQuerySchema.safeParse({ hasAccount: 'yes' }).success).toBe(false);
    expect(personListQuerySchema.safeParse({ supervisedByMe: 'true' }).success).toBe(true);
    expect(personListQuerySchema.safeParse({ supervisedByMe: 'mine' }).success).toBe(false);
  });

  it('normalizes work contacts on creation', () => {
    expect(
      createPersonRequestSchema.parse({
        ...base,
        workEmail: ' Amina.T@Example.TEST ',
        workPhone: '(519) 555-0123',
      }),
    ).toMatchObject({ workEmail: 'amina.t@example.test', workPhone: '+15195550123' });
    expect(
      createPersonRequestSchema.safeParse({ ...base, workEmail: 'not-an-email' }).success,
    ).toBe(false);
  });

  it('needs both the duplicate token and a reason, or neither', () => {
    expect(
      createPersonRequestSchema.safeParse({ ...base, duplicateConfirmationToken: 't' }).success,
    ).toBe(false);
    expect(
      createPersonRequestSchema.safeParse({
        ...base,
        duplicateConfirmationToken: 't',
        duplicateConfirmationReason: 'Different person, same name',
      }).success,
    ).toBe(true);
  });

  it('a legal-name change needs a reason; a preferred-name change does not', () => {
    expect(updatePersonRequestSchema.safeParse({ version: 1, legalGivenNames: 'B' }).success).toBe(
      false,
    );
    expect(updatePersonRequestSchema.safeParse({ version: 1, legalFamilyName: null }).success).toBe(
      false,
    );
    expect(updatePersonRequestSchema.safeParse({ version: 1, preferredName: 'Bee' }).success).toBe(
      true,
    );
    expect(updatePersonRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('age reclassification needs a reason and a version', () => {
    expect(
      ageReclassificationRequestSchema.safeParse({ version: 1, ageCategory: 'KNOWN_ADULT' })
        .success,
    ).toBe(false);
    expect(
      ageReclassificationRequestSchema.safeParse({
        version: 1,
        ageCategory: 'KNOWN_ADULT',
        reason: 'ID sighted',
      }).success,
    ).toBe(true);
  });

  it('protected-detail updates pair verification status and method', () => {
    const ok = { version: 1, reason: 'Recorded for the volunteer program' };
    expect(
      updateProtectedDetailsRequestSchema.safeParse({ ...ok, dateOfBirth: '2010-02-30' }).success,
    ).toBe(false);
    expect(
      updateProtectedDetailsRequestSchema.safeParse({ ...ok, dateOfBirth: null }).success,
    ).toBe(true);
    expect(
      updateProtectedDetailsRequestSchema.safeParse({
        ...ok,
        ageVerification: { status: 'VERIFIED' },
      }).success,
    ).toBe(false);
    expect(
      updateProtectedDetailsRequestSchema.safeParse({
        ...ok,
        ageVerification: { status: 'UNVERIFIED', method: 'DECLARATION' },
      }).success,
    ).toBe(false);
    expect(
      updateProtectedDetailsRequestSchema.safeParse({ version: 1, dateOfBirth: null }).success,
    ).toBe(false);
  });

  it('contact values are normalized per kind; purpose is fixed at creation', () => {
    expect(
      createContactRequestSchema.parse({
        kind: 'PHONE',
        purpose: 'PERSONAL',
        value: '+44 20 7946 0958',
      }),
    ).toMatchObject({ value: '+442079460958', isPrimary: false });
    expect(
      createContactRequestSchema.safeParse({ kind: 'EMAIL', purpose: 'WORK', value: '555' })
        .success,
    ).toBe(false);
  });

  it('emergency contacts collect only name, relationship, phone and priority (P8)', () => {
    expect(
      createEmergencyContactRequestSchema.parse({ name: 'Example Contact', phone: '519.555.0100' }),
    ).toEqual({ name: 'Example Contact', phone: '+15195550100', priority: 1 });
    expect(
      createEmergencyContactRequestSchema.safeParse({
        name: 'X',
        phone: '5195550100',
        email: 'x@example.test',
      }).success,
    ).toBe(false);
    expect(
      createEmergencyContactRequestSchema.safeParse({ name: 'X', phone: '5195550100', priority: 0 })
        .success,
    ).toBe(false);
  });
});

describe('people contracts: normalization', () => {
  it.each([
    ['5195550123', '+15195550123'],
    ['1 (519) 555-0123', '+15195550123'],
    ['+1 519 555 0123', '+15195550123'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('phone %s → %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  it.each(['123', '0195550123', '555-0123', '+0 123 456 789', '519-555-0123 x12', 'phone'])(
    'rejects phone %s',
    (raw) => {
      expect(normalizePhone(raw)).toBeNull();
    },
  );

  it('lower-cases and trims emails and rejects non-addresses', () => {
    expect(normalizeEmail('  A.B@Example.Test ')).toBe('a.b@example.test');
    expect(normalizeEmail('a@b')).toBeNull();
    expect(normalizeEmail('two@@example.test')).toBeNull();
  });

  it('derives the display name from the preferred name, else the legal names', () => {
    expect(
      personDisplayName({ legalGivenNames: 'Amina', legalFamilyName: 'Test', preferredName: null }),
    ).toBe('Amina Test');
    expect(
      personDisplayName({ legalGivenNames: 'Sukarno', legalFamilyName: null, preferredName: null }),
    ).toBe('Sukarno');
    expect(
      personDisplayName({
        legalGivenNames: 'Amina',
        legalFamilyName: 'Test',
        preferredName: 'Mina',
      }),
    ).toBe('Mina');
  });
});
