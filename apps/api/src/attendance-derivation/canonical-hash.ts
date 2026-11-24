import { createHash } from 'node:crypto';

/**
 * Batch 4.5A: the canonical derivation encoding (`IOK-ATT-DERIV-1`).
 *
 * A value is encoded as JSON with object keys sorted (recursively), arrays kept in the order the
 * caller canonically sorted them, numbers as integers only and instants as ISO-8601 UTC strings
 * with milliseconds. The hash is SHA-256 over the domain tag and that encoding, so equal inputs
 * and outputs always give byte-equal hashes, and any change to an included value changes it.
 */
export const DERIVATION_HASH_DOMAIN = 'IOK-ATT-DERIV-1';

export type Canonical =
  null | boolean | number | string | readonly Canonical[] | { readonly [key: string]: Canonical };

export function canonicalJson(value: Canonical): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError('canonical numbers are safe integers (milliseconds, counts)');
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${(value as readonly Canonical[]).map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as { readonly [key: string]: Canonical };
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k]!)}`).join(',')}}`;
}

export function derivationHash(value: Canonical): Buffer {
  return createHash('sha256')
    .update(DERIVATION_HASH_DOMAIN)
    .update('\n')
    .update(canonicalJson(value))
    .digest();
}

/** An instant in its canonical form. */
export const iso = (ms: number): string => new Date(ms).toISOString();
