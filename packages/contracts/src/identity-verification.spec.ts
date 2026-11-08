import { describe, expect, it } from 'vitest';
import {
  createInvitationRequestSchema,
  identityVerificationSchema,
  issuePasswordResetRequestSchema,
  reissueInvitationRequestSchema,
} from './identity.js';
import { adminMfaResetRequestSchema } from './mfa.js';
import { reactivateUserRequestSchema } from './users.js';

const uuid = '00000000-0000-4000-8000-000000000001';

describe('identity verification for linked-account recovery (B13-7)', () => {
  it('accepts only the documented methods and nothing else', () => {
    expect(identityVerificationSchema.safeParse({ method: 'IN_PERSON' }).success).toBe(true);
    expect(identityVerificationSchema.safeParse({ method: 'VIDEO_WITH_PHOTO_ID' }).success).toBe(
      true,
    );
    expect(identityVerificationSchema.safeParse({ method: 'EMAIL' }).success).toBe(false);
    // No document numbers or other protected values can be attached.
    expect(
      identityVerificationSchema.safeParse({ method: 'IN_PERSON', idNumber: 'X123' }).success,
    ).toBe(false);
  });

  it('is optional on every recovery request (the API requires it for linked accounts)', () => {
    const v = { method: 'IN_PERSON' };
    expect(issuePasswordResetRequestSchema.safeParse({ userId: uuid, reason: 'R' }).success).toBe(
      true,
    );
    expect(
      issuePasswordResetRequestSchema.safeParse({
        userId: uuid,
        reason: 'R',
        identityVerification: v,
      }).success,
    ).toBe(true);
    expect(
      reactivateUserRequestSchema.safeParse({ reason: 'R', identityVerification: v }).success,
    ).toBe(true);
    expect(
      adminMfaResetRequestSchema.safeParse({ reason: 'R', identityVerification: v }).success,
    ).toBe(true);
    expect(reissueInvitationRequestSchema.safeParse({}).success).toBe(true);
    expect(reissueInvitationRequestSchema.safeParse(undefined).success).toBe(true);
    expect(reissueInvitationRequestSchema.safeParse({ identityVerification: v }).success).toBe(
      true,
    );
    expect(
      createInvitationRequestSchema.safeParse({
        email: 'a@example.test',
        displayName: 'A',
        roles: [{ roleId: uuid, scopeType: 'SELF' }],
        identityVerification: v,
      }).success,
    ).toBe(true);
  });
});
