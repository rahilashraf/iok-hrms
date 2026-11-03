import { describe, expect, it } from 'vitest';
import {
  challengeRecoverRequestSchema,
  challengeVerifyRequestSchema,
  enrollmentStartRequestSchema,
  loginResponseSchema,
  mfaChallengeResponseSchema,
  mfaStatusResponseSchema,
} from './mfa.js';

const TOKEN = 'A'.repeat(43);

describe('MFA contracts', () => {
  it('accepts only 6-digit codes and well-formed challenge tokens', () => {
    expect(
      challengeVerifyRequestSchema.parse({ challengeToken: TOKEN, code: ' 123456 ' }).code,
    ).toBe('123456');
    for (const code of ['12345', '1234567', 'abcdef', '']) {
      expect(challengeVerifyRequestSchema.safeParse({ challengeToken: TOKEN, code }).success).toBe(
        false,
      );
    }
    expect(
      challengeVerifyRequestSchema.safeParse({ challengeToken: 'short', code: '123456' }).success,
    ).toBe(false);
    expect(
      challengeRecoverRequestSchema.safeParse({ challengeToken: TOKEN, recoveryCode: 'x' }).success,
    ).toBe(false);
  });

  it('distinguishes a session from a challenge in the login response', () => {
    const challenge = {
      mfaChallenge: {
        token: TOKEN,
        purpose: 'ENROLL',
        expiresAt: '2026-11-04T12:00:00.000Z',
        attemptsAllowed: 5,
      },
    };
    expect(mfaChallengeResponseSchema.safeParse(challenge).success).toBe(true);
    expect(loginResponseSchema.safeParse(challenge).success).toBe(true);
    expect(
      mfaChallengeResponseSchema.safeParse({
        mfaChallenge: { ...challenge.mfaChallenge, purpose: 'BYPASS' },
      }).success,
    ).toBe(false);
  });

  it('status never carries secrets or codes (strict)', () => {
    const status = {
      required: true,
      enrolled: true,
      verified: true,
      enrolledAt: null,
      recoveryCodesRemaining: 10,
      pendingEnrollmentExpiresAt: null,
    };
    expect(mfaStatusResponseSchema.safeParse(status).success).toBe(true);
    expect(mfaStatusResponseSchema.safeParse({ ...status, secret: 'X' }).success).toBe(false);
    expect(mfaStatusResponseSchema.safeParse({ ...status, recoveryCodes: ['ABCD'] }).success).toBe(
      false,
    );
  });

  it('starting enrollment from a session requires the current password', () => {
    expect(enrollmentStartRequestSchema.safeParse({}).success).toBe(false);
    expect(enrollmentStartRequestSchema.safeParse({ currentPassword: 'x' }).success).toBe(true);
  });
});
