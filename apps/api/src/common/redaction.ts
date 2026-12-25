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
  // Kiosk secrets (Batch 4.2, review L3): nonces, the PIN pepper, enrollment and rotation codes.
  'nonce',
  'pepper',
  'enrollmentcode',
  'rotationcode',
  // The kiosk interaction-token header (`x-kiosk-interaction`; closeout).
  'kioskinteraction',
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
/** Authenticator provisioning URIs carry the TOTP secret: always removed whole. */
const OTPAUTH_URI = /\botpauth:\/\/\S+/gi;
// Values stop before trailing sentence punctuation, so "token=abc123." keeps its full stop.
const KEY_VALUE_SECRET =
  /\b(password|passwd|passphrase|passcode|pwd|secret|token|api[_-]?key|pin|otp)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;]*[^\s&,;.)])/gi;

/** Remove credentials embedded in free text (messages, URLs, error strings). */
export function redactString(value: string, maxLength = 2000): string {
  const redacted = value
    .replace(URL_CREDENTIALS, `$1$2:${REDACTED}@`)
    .replace(BEARER_TOKEN, `$1 ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(OTPAUTH_URI, REDACTED)
    .replace(KEY_VALUE_SECRET, `$1$2${REDACTED}`);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…[truncated]` : redacted;
}

// ---------------------------------------------------------------------------
// Human-written free text (audit reasons, operator labels)
//
// People type secrets and identifiers into prose ("temporary password is Welcome2026!",
// "SIN 046 454 286 corrected"). These rules extend redactString for text that is stored
// permanently. Each rule keeps the surrounding words so the text stays readable, and only
// fires on values that look secret, so "password is required" or "token expired" survive.
// ---------------------------------------------------------------------------

/** "<secret word> is|was|set to|changed to|reset to <value>" */
const STATED_SECRET =
  /\b(password|passcode|passphrase|pin|otp|token|secret|api key|(?:recovery|reset|verification|mfa|one[- ]time|security) code)(\s+(?:is|was|is now|set to|changed to|reset to)\s+)(["'“]?)([^\s"'”]*[^\s"'”.,;)])\3/gi;

/** Payment-card-like numbers: 13–19 digits, optionally grouped by spaces or dashes. */
const CARD_NUMBER = /\b\d(?:[ -]?\d){12,18}\b/g;

/** Canadian Social Insurance Number: 9 digits, ungrouped or grouped 3-3-3 consistently. */
const SIN_NUMBER = /\b\d{3}([ -]?)\d{3}\1\d{3}\b/g;

/** Bank details introduced by a keyword: "account number 1234567", "transit #12345". */
const BANK_NUMBER =
  /\b(account|acct|transit|institution)((?:\s*(?:number|no\.?|#))?\s*[:=#]?\s*)\d[\d -]{2,}\d\b/gi;

/** Long opaque tokens (32+ chars mixing letters and digits). UUIDs are kept: they are IDs. */
const OPAQUE_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for values a person would not type as an ordinary word: digits or symbols present. */
function looksSecret(value: string): boolean {
  const core = value.replace(/[.,;:!?)]+$/, '');
  return /\d/.test(core) || /[^A-Za-z]/.test(core);
}

/**
 * Redact secrets and sensitive identifiers from human-written text that is stored
 * permanently. Never truncates: callers validate length before and after.
 */
export function redactFreeText(value: string): string {
  // A value that is exactly a UUID is an identifier, never a card or SIN number: a UUID whose
  // last groups are all digits would otherwise match CARD_NUMBER and be stored masked
  // (Batch 4.6-min A review F1: audit ids used as authorization evidence must stay intact).
  if (UUID.test(value)) return value;
  return redactString(value, Number.POSITIVE_INFINITY)
    .replace(STATED_SECRET, (match, word: string, verb: string, _quote: string, secret: string) =>
      looksSecret(secret) ? `${word}${verb}${REDACTED}` : match,
    )
    .replace(BANK_NUMBER, `$1$2${REDACTED}`)
    .replace(CARD_NUMBER, REDACTED)
    .replace(SIN_NUMBER, REDACTED)
    .replace(OPAQUE_TOKEN, (token) =>
      UUID.test(token) || !/\d/.test(token) || !/[A-Za-z]/.test(token) ? token : REDACTED,
    );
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
  /** Redactor applied to string values before truncation (default: credentials only). */
  readonly redactText?: (value: string) => string;
  /**
   * Top-level fields whose value is kept exactly, with no text redaction. Only for explicitly
   * named fields whose value the caller has validated against a strict format (for example an
   * employee ID). Secret keys are still redacted, and nested or other fields are unaffected.
   */
  readonly keepTopLevel?: (key: string, value: unknown) => boolean;
}

const DEFAULTS: Required<Omit<RedactOptions, 'keepTopLevel'>> = {
  maxDepth: 6,
  maxArrayLength: 50,
  maxKeys: 100,
  maxStringLength: 2000,
  redactText: (value) => redactString(value, Number.POSITIVE_INFINITY),
};

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…[truncated]` : value;
}

/**
 * Return a JSON-safe, redacted copy of `value`. Never mutates the input and never throws.
 * Circular references, functions, symbols and bigints are summarised rather than kept.
 */
export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const opts: Required<Omit<RedactOptions, 'keepTopLevel'>> & RedactOptions = {
    ...DEFAULTS,
    ...options,
  };
  const seen = new WeakSet<object>();

  const visit = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    switch (typeof input) {
      case 'string':
        return truncate(opts.redactText(input), opts.maxStringLength);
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
      return {
        name: input.name,
        message: truncate(opts.redactText(input.message), opts.maxStringLength),
      };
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
      out[key] = isSecretKey(key)
        ? REDACTED
        : depth === 0 && typeof child === 'string' && opts.keepTopLevel?.(key, child)
          ? child
          : visit(child, depth + 1);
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
