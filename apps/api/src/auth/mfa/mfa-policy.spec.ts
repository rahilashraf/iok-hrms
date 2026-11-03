import { describe, expect, it } from 'vitest';
import type { EffectiveGrant } from '../../access/authorization.types.js';
import { mfaRequiredByGrants } from './mfa-policy.js';

const grant = (
  roleKey: string | null,
  scopeType: EffectiveGrant['scopeType'],
  permissions: string[],
): EffectiveGrant => ({
  grantId: 'g',
  roleId: 'r',
  roleKey,
  roleName: roleKey ?? 'Custom',
  scopeType,
  scopeId: null,
  permissions: new Set(permissions),
});

describe('MFA policy', () => {
  it('is required for Owner, Admin and Payroll Staff', () => {
    for (const key of ['OWNER', 'ADMIN', 'PAYROLL_STAFF']) {
      expect(mfaRequiredByGrants([grant(key, 'ORGANIZATION', [])])).toBe(true);
    }
  });

  it('is optional for Employee-only and role-less accounts', () => {
    expect(mfaRequiredByGrants([])).toBe(false);
    expect(mfaRequiredByGrants([grant('EMPLOYEE', 'SELF', ['leave.request', 'users.read'])])).toBe(
      false,
    );
  });

  it('an extra Employee grant never lowers the requirement', () => {
    expect(
      mfaRequiredByGrants([
        grant('EMPLOYEE', 'SELF', ['leave.request']),
        grant('PAYROLL_STAFF', 'ORGANIZATION', ['payroll.prepare']),
      ]),
    ).toBe(true);
  });

  it('custom roles: any access beyond the holder’s own data requires MFA', () => {
    expect(mfaRequiredByGrants([grant(null, 'ORGANIZATION', ['users.read'])])).toBe(true);
    expect(mfaRequiredByGrants([grant(null, 'SELF', ['leave.request'])])).toBe(false);
    // A custom role with no effective permissions confers nothing.
    expect(mfaRequiredByGrants([grant(null, 'ORGANIZATION', [])])).toBe(false);
  });
});
