import { createHash } from 'node:crypto';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'] as const;

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'postgresql:' || url.protocol === 'postgres:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * A `options` query parameter would replace the startup options the API pins on every connection
 * (src/prisma/session-options.ts; review S4), so it is refused, in any letter case.
 */
function hasOptionsParameter(value: string): boolean {
  try {
    return [...new URL(value).searchParams.keys()].some((key) => key.toLowerCase() === 'options');
  } catch {
    return false;
  }
}

function boundedInt(min: number, max: number, fallback: number) {
  const message = `must be an integer between ${min} and ${max}`;
  return z.coerce
    .number({ error: message })
    .int(message)
    .min(min, message)
    .max(max, message)
    .default(fallback);
}

/** Strict boolean: only `true`/`false`/`1`/`0`, so a typo never silently disables a control. */
const booleanFlag = z
  .enum(['true', 'false', '1', '0'], { error: 'must be true or false' })
  .transform((value) => value === 'true' || value === '1');

/** One browser origin: scheme, host and optional port; no path, query or trailing slash. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}

/** Comma-separated origins, e.g. `https://hrms.example.org,https://staging.example.org`. */
/**
 * A 256-bit key, base64 (standard or url-safe). Rejects degenerate keys (one repeated byte)
 * that indicate a placeholder rather than random material.
 */
function isEncryptionKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) return false;
  const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return bytes.length === 32 && new Set(bytes).size > 1;
}

const originList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ''),
  )
  .pipe(
    z
      .array(z.string().refine(isOrigin, 'must contain only origins like https://hrms.example.org'))
      .min(1, 'must list at least one origin'),
  );

/**
 * Environment variables accepted by the API. Later batches extend this schema.
 * Messages must never echo the received value: some variables contain credentials.
 */
/**
 * Synthetic MFA keys used by the test suites (derived from public labels). They are not
 * secrets, which is exactly why production must never run with them.
 */
/** Synthetic kiosk PIN pepper used by the test suites (public label; never a production secret). */
const SYNTHETIC_PIN_PEPPERS: readonly string[] = [
  'iok-hrms synthetic kiosk pepper - not a secret',
].map((label) => createHash('sha256').update(label).digest('base64'));

const SYNTHETIC_MFA_KEYS: readonly string[] = [
  'iok-hrms synthetic test key - not a secret',
  'iok-hrms e2e synthetic key',
].map((label) => createHash('sha256').update(label).digest('base64'));

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z
      .string()
      .trim()
      .min(1, 'must not be empty')
      .default('0.0.0.0')
      .describe('Bind address. Use "::" for Railway private networking (IPv6).'),
    PORT: z.coerce
      .number({ error: 'must be an integer between 1 and 65535' })
      .int('must be an integer between 1 and 65535')
      .min(1, 'must be an integer between 1 and 65535')
      .max(65535, 'must be an integer between 1 and 65535')
      .default(3001),
    LOG_LEVEL: z
      .enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` })
      .default('log'),
    DATABASE_URL: z
      .string({ error: 'is required' })
      .trim()
      .min(1, 'is required')
      .refine(isPostgresUrl, 'must be a postgresql:// connection URL')
      .refine(
        (value) => !hasOptionsParameter(value),
        'must not carry an options parameter (the API sets its session options itself)',
      ),
    DATABASE_HEALTH_TIMEOUT_MS: z.coerce
      .number({ error: 'must be an integer between 100 and 30000' })
      .int('must be an integer between 100 and 30000')
      .min(100, 'must be an integer between 100 and 30000')
      .max(30_000, 'must be an integer between 100 and 30000')
      .default(2000),
    TRUST_PROXY_HOPS: boundedInt(0, 10, 0).describe(
      'Reverse proxies in front of the API whose X-Forwarded-For entries are trusted. Behind the web app forwarder (which sends one validated address) this is 1; never count the edge proxy too.',
    ),
    RATE_LIMIT_ENABLED: booleanFlag.default(true),
    RATE_LIMIT_WINDOW_MS: boundedInt(1000, 3_600_000, 60_000),
    RATE_LIMIT_MAX: boundedInt(1, 100_000, 300),
    // P38C-L2: per-user, per-route limit of the expensive previews (schedule impact, move-future-
    // duties preview, attendance recalculation preview, schedule publication preview). Values approved by the Owner on
    // 2026-12-25: 10 per 60 s and 1 in progress (the defaults).
    PREVIEW_RATE_LIMIT_MAX: boundedInt(1, 1000, 10).describe(
      'Requests per user per preview route per PREVIEW_RATE_LIMIT_WINDOW_MS (P38C-L2; Owner-approved default 10).',
    ),
    PREVIEW_RATE_LIMIT_WINDOW_MS: boundedInt(1000, 3_600_000, 60_000),
    PREVIEW_CONCURRENCY_MAX: boundedInt(1, 10, 1).describe(
      'Previews in progress at once per user per preview route (P38C-L2; Owner-approved default 1).',
    ),
    HTTP_HSTS_ENABLED: booleanFlag.optional().describe('Defaults to true in production.'),
    REQUEST_BODY_LIMIT_KB: boundedInt(1, 10_240, 100),
    DEFAULT_TIMEZONE: z
      .string()
      .trim()
      .default('America/Toronto')
      .refine(isValidTimeZone, 'must be a valid IANA time zone, e.g. America/Toronto'),

    // Sessions (decision Q6: 30-minute idle, 12-hour absolute by default).
    SESSION_IDLE_MINUTES: boundedInt(5, 1440, 30),
    SESSION_ABSOLUTE_HOURS: boundedInt(1, 168, 12),
    SESSION_TOUCH_INTERVAL_SECONDS: boundedInt(0, 600, 60).describe(
      'Minimum seconds between activity writes for one session (limits database writes).',
    ),
    SESSION_COOKIE_SECURE: booleanFlag
      .optional()
      .describe('Defaults to true in production, where false is rejected.'),
    ALLOWED_ORIGINS: originList
      .optional()
      .describe('Browser origins allowed to send state-changing requests. Required in production.'),

    // Sign-in protection (decision: progressive, temporary lockouts).
    LOGIN_LOCKOUT_THRESHOLD: boundedInt(3, 20, 5),
    LOGIN_LOCKOUT_BASE_SECONDS: boundedInt(10, 3600, 60),
    LOGIN_LOCKOUT_MAX_SECONDS: boundedInt(60, 86_400, 1800),
    LOGIN_RATE_LIMIT_WINDOW_MS: boundedInt(60_000, 86_400_000, 900_000),
    LOGIN_RATE_LIMIT_PER_IP: boundedInt(1, 10_000, 50),
    LOGIN_RATE_LIMIT_PER_ACCOUNT: boundedInt(1, 1000, 10),
    LOGIN_FAILURE_MIN_MS: boundedInt(0, 2000, 300).describe(
      'SF-2 option A: a refused sign-in responds no sooner than this many milliseconds after it started (timer wait; 0 disables). Successful sign-ins and 429 responses are not delayed.',
    ),

    // Invitations, activation and administrator-assisted password reset (Batch 5).
    APP_PUBLIC_URL: z
      .string()
      .trim()
      .refine(isOrigin, 'must be the web app origin, e.g. https://hrms.example.org')
      .optional()
      .describe('Base of one-time activation/reset links. Required (https) in production.'),
    INVITATION_TTL_HOURS: boundedInt(1, 720, 72),
    PASSWORD_RESET_TTL_MINUTES: boundedInt(10, 1440, 60),
    INVITATION_DELIVERY: z
      .enum(['manual', 'dev-mailbox'], { error: 'must be manual or dev-mailbox' })
      .default('manual')
      .describe('manual: link returned once to the administrator. dev-mailbox: local files.'),
    DEV_MAILBOX_DIR: z.string().trim().min(1).default('.dev-mailbox'),
    ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: boundedInt(1, 10_000, 30),

    // Multi-factor authentication (Batch 6b). The key encrypts TOTP secrets at rest
    // (AES-256-GCM). Required in every environment: MFA is never silently disabled.
    MFA_ENCRYPTION_KEY: z
      .string({ error: 'is required (base64 of 32 random bytes)' })
      .trim()
      .refine(isEncryptionKey, 'must be base64 of exactly 32 random bytes'),
    // Kiosk PINs (Phase 4, Batch 4.2; KIOSK-SECURITY §4.3). A 32-byte random pepper, never stored
    // in the database. Optional: without it, PIN issuance and kiosk identification fail closed
    // (503); production provisioning is a prerequisite (docs/DEPLOYMENT.md).
    KIOSK_PIN_PEPPER: z
      .string()
      .trim()
      .optional()
      .refine(
        (v) => v === undefined || isEncryptionKey(v),
        'must be base64 of exactly 32 random bytes',
      ),
    KIOSK_PIN_PEPPER_VERSION: boundedInt(1, 32_767, 1),
    /** Retired peppers kept for verification only: `version:base64,version:base64`. */
    KIOSK_PIN_PREVIOUS_PEPPERS: z
      .string()
      .trim()
      .optional()
      .transform((value) =>
        (value ?? '')
          .split(',')
          .map((k) => k.trim())
          .filter((k) => k !== '')
          .map((k) => {
            const [v, key] = k.split(':');
            return { version: Number(v), key: key ?? '' };
          }),
      )
      .refine(
        (list) =>
          list.every(
            (p) =>
              Number.isInteger(p.version) &&
              p.version >= 1 &&
              p.version <= 32_767 &&
              isEncryptionKey(p.key),
          ),
        'must be comma-separated version:base64 pairs (32-byte keys)',
      ),
    KIOSK_OFFLINE_AFTER_MINUTES: boundedInt(1, 1440, 30),
    // Batch 4.3B (P4-D22): in-process attendance jobs. Off by default under NODE_ENV=test so that
    // background work never interferes with test isolation; tests drive the jobs directly.
    ATTENDANCE_JOBS_ENABLED: booleanFlag.optional(),
    ATTENDANCE_JOBS_INTERVAL_MS: boundedInt(60_000, 86_400_000, 900_000),
    ATTENDANCE_JOBS_BATCH_SIZE: boundedInt(1, 1_000, 100),
    MFA_ENCRYPTION_PREVIOUS_KEYS: z
      .string()
      .trim()
      .optional()
      .transform((value) =>
        (value ?? '')
          .split(',')
          .map((k) => k.trim())
          .filter((k) => k !== ''),
      )
      .refine(
        (keys) => keys.every(isEncryptionKey),
        'must be comma-separated base64 keys of exactly 32 bytes each',
      )
      .describe('Retired keys, kept only to decrypt secrets until they are re-encrypted.'),
    MFA_ISSUER: z.string().trim().min(1).max(64).default('IOK HRMS'),
    MFA_CHALLENGE_TTL_SECONDS: boundedInt(60, 900, 300),
    MFA_ENROLLMENT_TTL_MINUTES: boundedInt(2, 30, 10),
    MFA_CHALLENGE_MAX_ATTEMPTS: boundedInt(1, 10, 5),

    // Documents (Phase 2, Batch 2.10; decisions P28, P29, P30, P43). Document bytes go to the
    // document store; `none` (the default) leaves every document route answering 503.
    DOCUMENT_STORAGE: z
      .enum(['none', 'memory', 'local', 'google_drive'], {
        error: 'must be none, memory, local or google_drive',
      })
      .default('none')
      .describe('memory: tests only. local: development only. google_drive: Drive API v3.'),
    DOCUMENT_LOCAL_DIR: z.string().trim().min(1).default('.document-store'),
    DOCUMENT_UPLOAD_RATE_LIMIT: boundedInt(1, 1000, 30).describe(
      'Uploads per user per 10 minutes (P29: 30).',
    ),
    DOCUMENTS_PRODUCTION_APPROVED: booleanFlag
      .default(false)
      .describe(
        'Owner approval of production storage and safeguards (P28, P30, P43). Even when true, production document routes stay unavailable until an approved malware scanner exists.',
      ),
    GOOGLE_DRIVE_SHARED_DRIVE_ID: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{8,100}$/, 'must be a Shared Drive ID')
      .optional(),
    GOOGLE_DRIVE_FOLDER_ID: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{8,100}$/, 'must be a Drive folder ID')
      .optional()
      .describe('Optional parent folder inside the Shared Drive (created by HRMS itself).'),
    GOOGLE_SERVICE_ACCOUNT_EMAIL: z
      .string()
      .trim()
      .regex(/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/, 'must be a service account email')
      .optional(),
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: z
      .string()
      .optional()
      .transform((value) => value?.replace(/\\n/g, '\n').trim())
      .refine(
        (value) =>
          value === undefined ||
          (value.startsWith('-----BEGIN PRIVATE KEY-----') &&
            value.endsWith('-----END PRIVATE KEY-----')),
        'must be a PEM private key (secret; never commit it)',
      ),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.SESSION_COOKIE_SECURE === false) {
        ctx.addIssue({
          code: 'custom',
          path: ['SESSION_COOKIE_SECURE'],
          message: 'must not be false in production',
        });
      }
      if (!env.APP_PUBLIC_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_PUBLIC_URL'],
          message: 'is required in production',
        });
      } else if (!env.APP_PUBLIC_URL.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_PUBLIC_URL'],
          message: 'must use https:// in production',
        });
      }
      if (env.INVITATION_DELIVERY === 'dev-mailbox') {
        ctx.addIssue({
          code: 'custom',
          path: ['INVITATION_DELIVERY'],
          message: 'dev-mailbox is not allowed in production',
        });
      }
      // The approved topology (docs/DEPLOYMENT.md): browser → edge → web app → API. The web
      // app's forwarder is the API's only proxy and sends one validated address; 0 would make
      // every client share one rate-limit bucket, more than 1 would trust client-written
      // X-Forwarded-For entries (spoofing, rate-limit bypass).
      if (env.TRUST_PROXY_HOPS !== 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY_HOPS'],
          message:
            'must be 1 in production (the web app forwarder is the only proxy in front of the API; see docs/DEPLOYMENT.md)',
        });
      }
      if (!env.RATE_LIMIT_ENABLED) {
        ctx.addIssue({
          code: 'custom',
          path: ['RATE_LIMIT_ENABLED'],
          message: 'must not be false in production',
        });
      }
      // SF-2 option A: the failed sign-in floor is a security control; never off in production.
      if (env.LOGIN_FAILURE_MIN_MS === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['LOGIN_FAILURE_MIN_MS'],
          message: 'must not be 0 in production',
        });
      }
      if (env.KIOSK_PIN_PEPPER && SYNTHETIC_PIN_PEPPERS.includes(env.KIOSK_PIN_PEPPER)) {
        ctx.addIssue({
          code: 'custom',
          path: ['KIOSK_PIN_PEPPER'],
          message:
            'is a published test pepper; generate a random production pepper (docs/DEPLOYMENT.md)',
        });
      }
      if (SYNTHETIC_MFA_KEYS.includes(env.MFA_ENCRYPTION_KEY)) {
        ctx.addIssue({
          code: 'custom',
          path: ['MFA_ENCRYPTION_KEY'],
          message: 'is a published test key; generate a random production key (docs/DEPLOYMENT.md)',
        });
      }
      // P43: production never stores documents in memory or on the local disk.
      if (env.DOCUMENT_STORAGE === 'memory' || env.DOCUMENT_STORAGE === 'local') {
        ctx.addIssue({
          code: 'custom',
          path: ['DOCUMENT_STORAGE'],
          message: `${env.DOCUMENT_STORAGE} storage is not allowed in production (decision P43)`,
        });
      }
      if (!env.ALLOWED_ORIGINS) {
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOWED_ORIGINS'],
          message: 'is required in production',
        });
      } else if (env.ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOWED_ORIGINS'],
          message: 'must use https:// origins in production',
        });
      }
    }
    if (env.DOCUMENT_STORAGE === 'google_drive') {
      for (const name of [
        'GOOGLE_DRIVE_SHARED_DRIVE_ID',
        'GOOGLE_SERVICE_ACCOUNT_EMAIL',
        'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY',
      ] as const) {
        if (!env[name]) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'is required when DOCUMENT_STORAGE is google_drive',
          });
        }
      }
    }
    if (env.KIOSK_PIN_PREVIOUS_PEPPERS.some((p) => p.version === env.KIOSK_PIN_PEPPER_VERSION)) {
      ctx.addIssue({
        code: 'custom',
        path: ['KIOSK_PIN_PREVIOUS_PEPPERS'],
        message: 'must not reuse the current KIOSK_PIN_PEPPER_VERSION',
      });
    }
    if (env.MFA_ENCRYPTION_PREVIOUS_KEYS.includes(env.MFA_ENCRYPTION_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['MFA_ENCRYPTION_PREVIOUS_KEYS'],
        message: 'must not contain the current MFA_ENCRYPTION_KEY',
      });
    }
    if (env.SESSION_IDLE_MINUTES > env.SESSION_ABSOLUTE_HOURS * 60) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_IDLE_MINUTES'],
        message: 'must not exceed SESSION_ABSOLUTE_HOURS',
      });
    }
    if (env.LOGIN_LOCKOUT_MAX_SECONDS < env.LOGIN_LOCKOUT_BASE_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['LOGIN_LOCKOUT_MAX_SECONDS'],
        message: 'must be at least LOGIN_LOCKOUT_BASE_SECONDS',
      });
    }
  });

export type LogLevel = (typeof LOG_LEVELS)[number];
export type Env = z.infer<typeof envSchema>;
