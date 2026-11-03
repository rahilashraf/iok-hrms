import { createHash, randomInt } from 'node:crypto';

/** Crockford base32 (no I, L, O, U): unambiguous to read and type. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_COUNT = 10;
/** 16 symbols × 5 bits = 80 bits each: infeasible to guess within any attempt limit. */
const SYMBOLS = 16;

/** `XXXX-XXXX-XXXX-XXXX`, from the CSPRNG. */
export function generateRecoveryCode(): string {
  let raw = '';
  for (let i = 0; i < SYMBOLS; i += 1) raw += ALPHABET[randomInt(ALPHABET.length)];
  return raw.match(/.{4}/g)?.join('-') ?? raw;
}

/** Case, spaces and hyphens ignored; O→0 and I/L→1 as Crockford base32 specifies. */
export function normalizeRecoveryCode(input: string): string | null {
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== SYMBOLS || [...cleaned].some((c) => !ALPHABET.includes(c))) return null;
  return cleaned;
}

/**
 * SHA-256 with a domain prefix. A slow hash is unnecessary: each code carries 80 bits of
 * entropy, so even a leaked hash table cannot be reversed by guessing.
 */
export function hashRecoveryCode(normalized: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    createHash('sha256').update('iok-hrms/recovery-code/v1:').update(normalized).digest(),
  );
}
