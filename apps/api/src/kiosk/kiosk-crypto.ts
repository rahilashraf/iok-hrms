import {
  createHash,
  createHmac,
  createPublicKey,
  type KeyObject,
  randomBytes,
  randomInt,
  verify as verifySignatureRaw,
} from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { KIOSK_CODE_ALPHABET, KIOSK_CODE_LENGTH, trivialPinReason } from '@iok/contracts';
import { ARGON2_PARAMETERS } from '../auth/password/password-hasher.js';

/**
 * Kiosk cryptography (Phase 4, Batch 4.2; KIOSK-SECURITY §2–§4, P4-D6 option A).
 *
 * - Codes: 10 symbols from a 32-symbol unambiguous alphabet (50 bits), from `crypto.randomInt`.
 *   Stored only as SHA-256 (domain-separated).
 * - Device keys: ECDSA P-256 public keys as SPKI DER (91 bytes), the format WebCrypto exports with
 *   `exportKey('spki')`. Any other algorithm, curve or encoding is refused.
 * - Signatures: the raw 64-byte r‖s (IEEE P1363) form WebCrypto produces, over SHA-256. DER
 *   signatures and any other length are refused. ECDSA signatures are malleable (high-S/low-S),
 *   so a signature is not a unique identifier; replay protection relies on the single-use nonce.
 * - Tokens and nonces: 32 random bytes, base64url; stored only as SHA-256.
 * - PINs: `argon2id(pepper ‖ personId ‖ PIN)` with the existing Argon2id parameters (never weaker);
 *   the pepper lives only in the environment, with a version on every hash.
 * - Attendance numbers in the security log: HMAC-SHA256 keyed with the pepper (review F21).
 */

export function sha256(data: string | Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A new enrollment or rotation code (shown once). */
export function generateCode(): string {
  let code = '';
  for (let i = 0; i < KIOSK_CODE_LENGTH; i += 1) code += KIOSK_CODE_ALPHABET[randomInt(32)];
  return code;
}

/** The stored form of a code; `purpose` separates enrollment from rotation codes. */
export function codeHash(purpose: 'enrollment' | 'rotation', code: string): Buffer {
  return sha256(`iok-kiosk-${purpose}-code:${code}`);
}

/** An opaque random value (token or nonce) and its stored hash. */
export function randomSecret(): { value: string; hash: Buffer } {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: sha256(value) };
}

/** The stored hash of a presented token or nonce (shape-checked: 43 base64url characters). */
export function secretHash(value: string): Buffer | null {
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? sha256(value) : null;
}

const SPKI_P256_LENGTH = 91;

function decodeBase64(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * Strict P-256 SPKI validation. Returns the canonical DER (re-exported by OpenSSL and compared
 * byte for byte, so no alternative encoding is ever stored), or null.
 */
export function parseP256Spki(encoded: string): Buffer | null {
  const der = decodeBase64(encoded);
  if (!der || der.length !== SPKI_P256_LENGTH) return null;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    return null;
  }
  const canonical = key.export({ format: 'der', type: 'spki' });
  return canonical.equals(der) ? canonical : null;
}

/** Verify a base64url IEEE P1363 ECDSA P-256 / SHA-256 signature over UTF-8 `data`. */
export function verifyP256(spki: Buffer, data: string, signature: string): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const raw = Buffer.from(signature, 'base64url');
  if (raw.length !== 64) return false;
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return verifySignatureRaw(
      'sha256',
      Buffer.from(data, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      raw,
    );
  } catch {
    return false;
  }
}

/**
 * A random six-digit PIN that is not trivial (P4-D4), from `crypto.randomInt`. Generated PINs are
 * always six digits; shorter PINs are only ever chosen by an Owner (custom issuance).
 */
export function generatePin(attendanceNumber: string): string {
  for (;;) {
    const pin = String(randomInt(1_000_000)).padStart(6, '0');
    if (trivialPinReason(pin, attendanceNumber) === null) return pin;
  }
}

export interface Pepper {
  readonly version: number;
  readonly key: Buffer;
}

/** HMAC of an attendance number for the security log (never the number itself). */
export function numberHmac(pepper: Pepper, attendanceNumber: string): Buffer {
  return createHmac('sha256', pepper.key).update(`attendance-number:${attendanceNumber}`).digest();
}

/**
 * `pepper ‖ personId ‖ PIN` as ASCII text: the pepper in hex (64 characters), the UUID (36) and
 * the 4 to 6 digits — the first two have fixed widths and the PIN comes last, so no ambiguity
 * (a six-digit PIN hashes exactly as before: existing PINs stay valid). Text, not raw bytes: the Argon2 binding does not
 * round-trip arbitrary non-UTF-8 byte strings between hash and verify (found in testing), so the
 * binary pepper is hex-encoded. The secret entropy is unchanged (256 bits).
 */
function pinMaterial(pepper: Buffer, personId: string, pin: string): string {
  return `${pepper.toString('hex')}${personId}${pin}`;
}

/** Peppered Argon2id PIN hashing, with the existing password parameters. */
export class PinHasher {
  private dummy: Promise<string> | undefined;

  hash(pepper: Pepper, personId: string, pin: string): Promise<string> {
    return argonHash(pinMaterial(pepper.key, personId, pin), ARGON2_PARAMETERS);
  }

  /** Constant-time inside Argon2; never throws (malformed hashes fail closed). */
  async verify(stored: string, pepper: Pepper, personId: string, pin: string): Promise<boolean> {
    try {
      return await argonVerify(stored, pinMaterial(pepper.key, personId, pin));
    } catch {
      return false;
    }
  }

  /** The same effort as a real verification, for unknown, locked or suspended identities. */
  async verifyDummy(pin: string): Promise<void> {
    try {
      await argonVerify(
        await this.prepare(),
        pinMaterial(randomBytes(32), '00000000-0000-0000-0000-000000000000', pin),
      );
    } catch {
      // ignore
    }
  }

  /**
   * Create the dummy hash once, ahead of the first request (see KioskIdentifyService), so
   * the first unknown-identity attempt costs the same as later ones. A failure is not cached.
   */
  prepare(): Promise<string> {
    if (this.dummy === undefined) {
      const pending = argonHash(randomBytes(32).toString('hex'), ARGON2_PARAMETERS);
      this.dummy = pending;
      pending.catch(() => {
        if (this.dummy === pending) this.dummy = undefined;
      });
    }
    return this.dummy;
  }
}
