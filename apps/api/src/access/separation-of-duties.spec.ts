import { describe, expect, it } from 'vitest';
import { AppException } from '../common/errors/app-exception.js';
import { assertNotSelfApproval } from './separation-of-duties.js';

describe('assertNotSelfApproval', () => {
  it('allows an independent approver', () => {
    expect(() =>
      assertNotSelfApproval({
        approverUserId: 'owner',
        involvedUserIds: ['payroll', null, undefined],
      }),
    ).not.toThrow();
  });

  it.each([
    ['the proposer', ['owner']],
    ['the subject of the change', ['payroll', 'owner']],
  ])('refuses approval by %s, whatever their roles', (_label, involved) => {
    try {
      assertNotSelfApproval({ approverUserId: 'owner', involvedUserIds: involved });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AppException);
      expect((error as AppException).code).toBe('FORBIDDEN');
    }
  });
});
