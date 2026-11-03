import { randomBytes } from 'node:crypto';
import { HOTP, Secret, TOTP } from 'otpauth';

/**
 * TOTP parameters (RFC 6238) chosen for compatibility: SHA-1, 6 digits, 30-second steps is
 * what Google Authenticator, Microsoft Authenticator, 1Password and other common apps
 * support universally (some ignore other parameters silently). Security comes from the
 * 160-bit random secret, single use of each time step, a ±1-step skew window, and attempt
 * limits, not from the hash function (HMAC-SHA-1 remains sound for this purpose).
 */
export const TOTP_PARAMETERS = Object.freeze({
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
} as const);

/** Accept the current step and one step either side (±30 s of clock skew). */
export const TOTP_SKEW_STEPS = 1;

/** 160 bits, the RFC 4226 recommended secret length. */
const SECRET_BYTES = 20;

export function generateTotpSecret(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(randomBytes(SECRET_BYTES));
}

export function toBase32(secret: Uint8Array): string {
  return new Secret({ buffer: Uint8Array.from(secret).buffer }).base32;
}

/** `otpauth://totp/Issuer:account?secret=…&issuer=…` for authenticator apps (QR content). */
export function provisioningUri(secret: Uint8Array, issuer: string, account: string): string {
  return new TOTP({
    issuer,
    label: account,
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    ...TOTP_PARAMETERS,
  }).toString();
}

export function timeStep(timestampMs: number): number {
  return TOTP.counter({ period: TOTP_PARAMETERS.period, timestamp: timestampMs });
}

/** The code for a step (used by tests and to document the algorithm). */
export function totpAt(secret: Uint8Array, timestampMs: number): string {
  return HOTP.generate({
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    algorithm: TOTP_PARAMETERS.algorithm,
    digits: TOTP_PARAMETERS.digits,
    counter: timeStep(timestampMs),
  });
}

/**
 * The accepted time step for `code`, or null. Comparison is constant-time (the library uses
 * `crypto.timingSafeEqual`). The caller enforces single use: a step at or below the
 * credential's last accepted step is a replay.
 */
export function matchTotpStep(
  secret: Uint8Array,
  code: string,
  timestampMs: number,
): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const counter = timeStep(timestampMs);
  const delta = HOTP.validate({
    token: code,
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    algorithm: TOTP_PARAMETERS.algorithm,
    digits: TOTP_PARAMETERS.digits,
    counter,
    window: TOTP_SKEW_STEPS,
  });
  return delta === null ? null : counter + delta;
}
