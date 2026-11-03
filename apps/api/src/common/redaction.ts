/**
 * Sensitive-data redaction shared by logging and audit details.
 *
 * Redaction is key-based (anything that looks like a secret field is replaced whole) and
 * value-based (credentials embedded in strings such as connection URLs or bearer tokens).
 * It also bounds size and depth so a caller cannot dump an entire record or request.
 */

export const REDACTED = '[REDACTED]';

/**
 * Fragments of field names whose values are always secret. Matched case-insensitively
 * anywhere in the key with `_`, `-` and spaces ignored, so `newPassword`, `x-api-key`,
 * `sessionToken`, `DATABASE_URL` and `totpSecret` are all caught. Over-redaction is the
 * safe direction: a redacted non-secret costs little, a logged secret costs a lot.
 */
const SECRET_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'session',
  'csrf',
  'credential',
  'privatekey',
  'totp',
  'mfacode',
  'recoverycode',
  'connectionstring',
  'databaseurl',
  'signature',
  'hash',
  'salt',
  // Personal identifiers that later payroll phases must never place in logs or audit details.
  'socialinsurance',
  'bankaccount',
  'accountnumber',
  'transitnumber',
] as const;

/**
 * Short names that are secret only as a whole word of the key (`pin`, `kioskPin`,
 * `otp_code`, `sin`), so `pinned`, `shipping` and `business` are left alone.
 */
const SECRET_KEY_WORDS = new Set(['pin', 'otp', 'sin', 'pwd', 'dsn']);

/** Split `kioskPinHash`, `x-api-key` or `DATABASE_URL` into lowercase words. */
function wordsOf(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

export function isSecretKey(key: string): boolean {
  const words = wordsOf(key);
  if (words.some((w) => SECRET_KEY_WORDS.has(w))) return true;
  const normalized = words.join('');
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^:/?#@\s]+):([^@/?#\s]+)@/gi;
const BEARER_TOKEN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const KEY_VALUE_SECRET =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|pin)\s*[=:]\s*("[^"]*"|'[^']*'|[^\s&,;]+)/gi;

/** Remove credentials embedded in free text (messages, URLs, error strings). */
export function redactString(value: string, maxLength = 2000): string {
  const redacted = value
    .replace(URL_CREDENTIALS, `$1$2:${REDACTED}@`)
    .replace(BEARER_TOKEN, `$1 ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(KEY_VALUE_SECRET, `$1=${REDACTED}`);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…[truncated]` : redacted;
}

export interface RedactOptions {
  /** Maximum nesting depth before values are summarised. */
  readonly maxDepth?: number;
  /** Maximum array items kept. */
  readonly maxArrayLength?: number;
  /** Maximum object keys kept. */
  readonly maxKeys?: number;
  /** Maximum string length kept. */
  readonly maxStringLength?: number;
}

const DEFAULTS: Required<RedactOptions> = {
  maxDepth: 6,
  maxArrayLength: 50,
  maxKeys: 100,
  maxStringLength: 2000,
};

/**
 * Return a JSON-safe, redacted copy of `value`. Never mutates the input and never throws.
 * Circular references, functions, symbols and bigints are summarised rather than kept.
 */
export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const opts = { ...DEFAULTS, ...options };
  const seen = new WeakSet<object>();

  const visit = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    switch (typeof input) {
      case 'string':
        return redactString(input, opts.maxStringLength);
      case 'number':
        return Number.isFinite(input) ? input : String(input);
      case 'boolean':
        return input;
      case 'bigint':
        return input.toString();
      case 'function':
      case 'symbol':
        return `[${typeof input}]`;
    }

    const obj = input;
    if (input instanceof Date) {
      return Number.isNaN(input.getTime()) ? 'Invalid Date' : input.toISOString();
    }
    if (seen.has(obj)) return '[Circular]';
    if (depth >= opts.maxDepth) return Array.isArray(input) ? '[Array]' : '[Object]';
    seen.add(obj);

    if (input instanceof Error) {
      // Only the type and a redacted message. Stack traces and attached properties
      // (driver errors can carry connection details) are left out.
      return { name: input.name, message: redactString(input.message, opts.maxStringLength) };
    }
    if (Buffer.isBuffer(input) || ArrayBuffer.isView(input)) {
      return '[Binary]';
    }
    if (Array.isArray(input)) {
      const items = input.slice(0, opts.maxArrayLength).map((item) => visit(item, depth + 1));
      if (input.length > opts.maxArrayLength) {
        items.push(`…[${input.length - opts.maxArrayLength} more]`);
      }
      return items;
    }

    const out: Record<string, unknown> = {};
    const entries = Object.entries(input as Record<string, unknown>);
    for (const [key, child] of entries.slice(0, opts.maxKeys)) {
      out[key] = isSecretKey(key) ? REDACTED : visit(child, depth + 1);
    }
    if (entries.length > opts.maxKeys) {
      out['…'] = `[${entries.length - opts.maxKeys} more keys]`;
    }
    return out;
  };

  try {
    return visit(value, 0);
  } catch {
    return '[Unserializable]';
  }
}
