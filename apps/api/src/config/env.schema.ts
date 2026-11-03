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
      .refine(isPostgresUrl, 'must be a postgresql:// connection URL'),
    DATABASE_HEALTH_TIMEOUT_MS: z.coerce
      .number({ error: 'must be an integer between 100 and 30000' })
      .int('must be an integer between 100 and 30000')
      .min(100, 'must be an integer between 100 and 30000')
      .max(30_000, 'must be an integer between 100 and 30000')
      .default(2000),
    TRUST_PROXY_HOPS: boundedInt(0, 10, 0).describe(
      'Number of reverse proxies in front of the API whose X-Forwarded-For entries are trusted.',
    ),
    RATE_LIMIT_ENABLED: booleanFlag.default(true),
    RATE_LIMIT_WINDOW_MS: boundedInt(1000, 3_600_000, 60_000),
    RATE_LIMIT_MAX: boundedInt(1, 100_000, 300),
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
