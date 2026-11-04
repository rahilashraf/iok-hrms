import { describe, expect, it } from 'vitest';
import {
  calendarDateSchema,
  createProgramRequestSchema,
  legalIdentityChangeRequestSchema,
  organizationReferenceQuerySchema,
  updateLegalEmployerRequestSchema,
  updateOrganizationRequestSchema,
  updateProgramRequestSchema,
} from './organization.js';

describe('organization contracts (Batch 2.1)', () => {
  it('accepts only real calendar dates', () => {
    expect(calendarDateSchema.safeParse('2028-02-29').success).toBe(true);
    for (const bad of [
      '2026-02-29',
      '2026-13-01',
      '2026-1-01',
      '2026-01-01T00:00:00Z',
      '1899-12-31',
    ]) {
      expect(calendarDateSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('keeps protected identity fields out of the ordinary organization update', () => {
    expect(
      updateOrganizationRequestSchema.safeParse({ version: 1, displayName: 'IOK Foundation' })
        .success,
    ).toBe(true);
    for (const field of ['legalName', 'timezone', 'singleton', 'id']) {
      expect(
        updateOrganizationRequestSchema.safeParse({
          version: 1,
          displayName: 'IOK Foundation',
          [field]: 'x',
        }).success,
        field,
      ).toBe(false);
    }
    expect(updateOrganizationRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('keeps legal name and status out of the ordinary legal-employer update', () => {
    const base = { version: 1, operatingName: 'IOK', reason: 'Display name' };
    expect(updateLegalEmployerRequestSchema.safeParse(base).success).toBe(true);
    expect(
      updateLegalEmployerRequestSchema.safeParse({ ...base, legalName: 'Other' }).success,
    ).toBe(false);
    expect(
      updateLegalEmployerRequestSchema.safeParse({ ...base, status: 'INACTIVE' }).success,
    ).toBe(false);
    expect(
      updateLegalEmployerRequestSchema.safeParse({ version: 1, operatingName: 'IOK' }).success,
    ).toBe(false);
  });

  it('requires a typed confirmation and a meaningful reason for identity changes', () => {
    const base = {
      version: 1,
      legalName: 'Synthetic Foundation',
      confirmLegalName: 'Synthetic Foundation',
      reason: 'Registered name change',
    };
    expect(legalIdentityChangeRequestSchema.safeParse(base).success).toBe(true);
    expect(
      legalIdentityChangeRequestSchema.safeParse({
        ...base,
        confirmLegalName: 'Synthetic foundation',
      }).success,
    ).toBe(false);
    expect(
      legalIdentityChangeRequestSchema.safeParse({ ...base, reason: 'too short' }).success,
    ).toBe(false);
    expect(legalIdentityChangeRequestSchema.safeParse({ ...base, timezone: 'UTC' }).success).toBe(
      false,
    );
  });

  it('validates program codes and operational date order', () => {
    expect(createProgramRequestSchema.safeParse({ name: 'Weekend', code: 'WS-1' }).success).toBe(
      true,
    );
    expect(
      createProgramRequestSchema.safeParse({ name: 'Weekend', code: 'has space' }).success,
    ).toBe(false);
    expect(
      createProgramRequestSchema.safeParse({
        name: 'Weekend',
        operationalStartDate: '2026-09-01',
        operationalEndDate: '2026-08-31',
      }).success,
    ).toBe(false);
    expect(
      createProgramRequestSchema.safeParse({ name: 'Weekend', departmentId: 'x' }).success,
    ).toBe(false);
    expect(updateProgramRequestSchema.safeParse({ version: 1, code: null }).success).toBe(true);
  });

  it('parses reference kinds and rejects unknown or repeated kinds', () => {
    expect(organizationReferenceQuerySchema.parse({}).kinds).toEqual([
      'programs',
      'positions',
      'workLocations',
      'legalEmployers',
    ]);
    expect(organizationReferenceQuerySchema.parse({ kinds: 'programs' }).status).toBe('ACTIVE');
    expect(organizationReferenceQuerySchema.safeParse({ kinds: 'departments' }).success).toBe(
      false,
    );
    expect(organizationReferenceQuerySchema.safeParse({ kinds: 'programs,programs' }).success).toBe(
      false,
    );
  });
});
