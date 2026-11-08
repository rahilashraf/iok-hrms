import { z } from 'zod';
import { authSessionResponseSchema, PASSWORD_MAX_LENGTH } from './auth.js';
import { identityVerificationSchema } from './identity.js';

/**
 * Multi-factor authentication (Phase 1, Batch 6b). Routes are relative to API_BASE_PATH.
 *
 * Authentication levels:
 * - challenge-bound: no session; authorised only by the short-lived challenge token returned
 *   by `POST /auth/login` (202) after the password was verified;
 * - session: a full session (self-service);
 * - admin: `users.manage` and control of the account.
 */
export const MFA_ROUTES = {
  challengeVerify: '/auth/mfa/challenge/verify',
  challengeRecover: '/auth/mfa/challenge/recover',
  challengeEnrollmentStart: '/auth/mfa/challenge/enrollment',
  challengeEnrollmentConfirm: '/auth/mfa/challenge/enrollment/confirm',
  status: '/auth/mfa',
  enrollmentStart: '/auth/mfa/enrollment',
  enrollmentConfirm: '/auth/mfa/enrollment/confirm',
  recoveryCodes: '/auth/mfa/recovery-codes',
  disable: '/auth/mfa/disable',
  adminReset: (userId: string) => `/users/${userId}/mfa/reset`,
} as const;

const isoDateTime = z.iso.datetime({ offset: true });
const challengeToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'must be a valid challenge token');
const totpCode = z
  .string()
  .trim()
  .regex(/^[0-9]{6}$/, 'must be the 6-digit code from the authenticator app');
/** `XXXX-XXXX-XXXX-XXXX`; case, spaces and hyphens are ignored. */
const recoveryCode = z.string().trim().min(16).max(24);
const currentPassword = z.string().min(1).max(PASSWORD_MAX_LENGTH);

// ---------------------------------------------------------------------------
// Sign-in challenge (POST /auth/login → 202)
// ---------------------------------------------------------------------------

export const MFA_CHALLENGE_PURPOSES = ['VERIFY', 'ENROLL'] as const;

/**
 * The password was correct but no session exists yet. `VERIFY`: submit a code (or a
 * recovery code). `ENROLL`: MFA is required and not set up; the token permits only
 * enrollment. The token is returned once, is single-use and expires quickly.
 */
export const mfaChallengeResponseSchema = z
  .object({
    mfaChallenge: z
      .object({
        token: challengeToken,
        purpose: z.enum(MFA_CHALLENGE_PURPOSES),
        expiresAt: isoDateTime,
        attemptsAllowed: z.number().int().min(1),
      })
      .strict(),
  })
  .strict();
export type MfaChallengeResponse = z.infer<typeof mfaChallengeResponseSchema>;

/** `POST /auth/login`: 200 with a session, or 202 with an MFA challenge. */
export const loginResponseSchema = z.union([authSessionResponseSchema, mfaChallengeResponseSchema]);
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const challengeVerifyRequestSchema = z.object({ challengeToken, code: totpCode }).strict();
export type ChallengeVerifyRequest = z.infer<typeof challengeVerifyRequestSchema>;

export const challengeRecoverRequestSchema = z.object({ challengeToken, recoveryCode }).strict();
export type ChallengeRecoverRequest = z.infer<typeof challengeRecoverRequestSchema>;

export const challengeEnrollmentStartRequestSchema = z.object({ challengeToken }).strict();
export type ChallengeEnrollmentStartRequest = z.infer<typeof challengeEnrollmentStartRequestSchema>;

export const challengeEnrollmentConfirmRequestSchema = z
  .object({ challengeToken, code: totpCode })
  .strict();
export type ChallengeEnrollmentConfirmRequest = z.infer<
  typeof challengeEnrollmentConfirmRequestSchema
>;

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

/**
 * One-time setup data. `secret` (base32) and `otpauthUri` are shown once, to the account
 * holder only, for an authenticator app (manual entry or a QR code rendered by the web app);
 * they are never stored unencrypted or retrievable again. Expires with `expiresAt`.
 */
export const mfaEnrollmentSetupSchema = z
  .object({
    secret: z.string().regex(/^[A-Z2-7]+=*$/),
    otpauthUri: z.string().startsWith('otpauth://totp/'),
    algorithm: z.literal('SHA1'),
    digits: z.literal(6),
    period: z.literal(30),
    expiresAt: isoDateTime,
  })
  .strict();
export type MfaEnrollmentSetup = z.infer<typeof mfaEnrollmentSetupSchema>;

/** Plaintext recovery codes, shown exactly once (when generated). */
export const recoveryCodesSchema = z.array(z.string().regex(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/));

/** Enrollment confirmed during sign-in: the session is issued with the recovery codes. */
export const challengeEnrollmentConfirmedResponseSchema = authSessionResponseSchema
  .extend({ recoveryCodes: recoveryCodesSchema })
  .strict();
export type ChallengeEnrollmentConfirmedResponse = z.infer<
  typeof challengeEnrollmentConfirmedResponseSchema
>;

/** Start (or replace) enrollment from a full session: re-authenticate first. */
export const enrollmentStartRequestSchema = z
  .object({
    currentPassword,
    /** Required when an authenticator is already active (replacing it). */
    code: totpCode.optional(),
  })
  .strict();
export type EnrollmentStartRequest = z.infer<typeof enrollmentStartRequestSchema>;

export const enrollmentConfirmRequestSchema = z.object({ code: totpCode }).strict();
export type EnrollmentConfirmRequest = z.infer<typeof enrollmentConfirmRequestSchema>;

export const recoveryCodesResponseSchema = z
  .object({ recoveryCodes: recoveryCodesSchema })
  .strict();
export type RecoveryCodesResponse = z.infer<typeof recoveryCodesResponseSchema>;

export const regenerateRecoveryCodesRequestSchema = z.object({ code: totpCode }).strict();
export type RegenerateRecoveryCodesRequest = z.infer<typeof regenerateRecoveryCodesRequestSchema>;

export const disableMfaRequestSchema = z.object({ currentPassword, code: totpCode }).strict();
export type DisableMfaRequest = z.infer<typeof disableMfaRequestSchema>;

/** `GET /auth/mfa`. Never contains secrets or codes. */
export const mfaStatusResponseSchema = z
  .object({
    required: z.boolean(),
    enrolled: z.boolean(),
    verified: z.boolean(),
    enrolledAt: isoDateTime.nullable(),
    recoveryCodesRemaining: z.number().int().min(0),
    pendingEnrollmentExpiresAt: isoDateTime.nullable(),
  })
  .strict();
export type MfaStatusResponse = z.infer<typeof mfaStatusResponseSchema>;

// ---------------------------------------------------------------------------
// Administrative recovery
// ---------------------------------------------------------------------------

export const adminMfaResetRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
    /** Required when the account is linked to a Person (B13-7). */
    identityVerification: identityVerificationSchema.optional(),
  })
  .strict();
export type AdminMfaResetRequest = z.infer<typeof adminMfaResetRequestSchema>;

export const adminMfaResetResponseSchema = z
  .object({
    userId: z.uuid(),
    /** Whether the account must enrol a new authenticator at its next sign-in. */
    enrollmentRequired: z.boolean(),
    signedOut: z.number().int().min(0),
  })
  .strict();
export type AdminMfaResetResponse = z.infer<typeof adminMfaResetResponseSchema>;
