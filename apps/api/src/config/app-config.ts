import type { LogLevel as NestLogLevel } from '@nestjs/common';
import { envSchema, type LogLevel } from './env.schema.js';

/** Injection token for the validated, immutable application configuration. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly isProduction: boolean;
  readonly http: {
    readonly host: string;
    readonly port: number;
    /** 0 = do not trust X-Forwarded-For; n = trust the n nearest proxies. */
    readonly trustProxyHops: number;
    readonly hstsEnabled: boolean;
    readonly bodyLimitBytes: number;
  };
  readonly rateLimit: {
    readonly enabled: boolean;
    readonly windowMs: number;
    readonly max: number;
  };
  /** P38C-L2: per-user, per-route limit of the expensive previews (Owner-approved defaults 10 per 60 s, 1 in progress). */
  readonly previewRateLimit: {
    readonly max: number;
    readonly windowMs: number;
    /** Previews in progress at once per user and route. */
    readonly concurrency: number;
  };
  readonly logLevels: readonly NestLogLevel[];
  readonly database: { readonly url: string; readonly healthTimeoutMs: number };
  readonly defaultTimeZone: string;
  readonly auth: {
    readonly session: {
      readonly idleMs: number;
      readonly absoluteMs: number;
      readonly touchIntervalMs: number;
      readonly cookieSecure: boolean;
      /** `__Host-iok_session` when secure; `iok_session` for local HTTP only. */
      readonly cookieName: string;
    };
    /** Origins allowed to send state-changing browser requests (CSRF/Origin check). */
    readonly allowedOrigins: readonly string[];
    readonly lockout: {
      readonly threshold: number;
      readonly baseSeconds: number;
      readonly maxSeconds: number;
    };
    readonly loginRateLimit: {
      readonly windowMs: number;
      readonly perIp: number;
      readonly perAccount: number;
    };
    /**
     * SF-2 option A: minimum response time of a refused password sign-in, measured from the
     * start of the attempt (monotonic clock). 0 disables the floor.
     */
    readonly loginFailureMinMs: number;
  };
  readonly accounts: {
    /** Web app origin used to build one-time links (`…/activate#token=…`). */
    readonly publicUrl: string;
    readonly invitationTtlMs: number;
    readonly passwordResetTtlMs: number;
    readonly delivery: 'manual' | 'dev-mailbox';
    readonly devMailboxDir: string;
    /** Public token endpoints (activation, reset): attempts per client IP per login window. */
    readonly tokenRateLimitPerIp: number;
  };
  readonly mfa: {
    /** Current key first, then retired keys (decrypt only). Never logged or returned. */
    readonly encryptionKeys: readonly Buffer[];
    readonly issuer: string;
    readonly challengeTtlMs: number;
    readonly enrollmentTtlMs: number;
    readonly challengeMaxAttempts: number;
  };
  /** Kiosks (Batch 4.2). Peppers are held here only; never logged, stored or returned. */
  readonly kiosk: {
    /** Current pepper (null: PIN features fail closed) and retired ones, by version. */
    readonly pepper: { readonly version: number; readonly key: Buffer } | null;
    readonly previousPeppers: readonly { readonly version: number; readonly key: Buffer }[];
    readonly offlineAfterMinutes: number;
  };
  /** Background attendance jobs (Batch 4.3B, P4-D22 option a). */
  readonly attendanceJobs: {
    readonly enabled: boolean;
    /** Scheduler cadence (default 15 minutes). */
    readonly intervalMs: number;
    /** Items per job run (bounded batches). */
    readonly batchSize: number;
  };
  /** Documents (Batch 2.10). Credentials are held here only; never logged or returned. */
  readonly documents: {
    readonly storage: 'none' | 'memory' | 'local' | 'google_drive';
    readonly localDir: string;
    readonly uploadRateLimit: number;
    readonly productionApproved: boolean;
    readonly drive: {
      readonly sharedDriveId: string;
      readonly folderId: string | null;
      readonly clientEmail: string;
      readonly privateKey: string;
    } | null;
  };
}

/** Local web app origins accepted outside production when ALLOWED_ORIGINS is not set. */
const DEVELOPMENT_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'] as const;

/** Thrown when the environment is invalid. Its message lists variable names, never values. */
export class ConfigValidationError extends Error {
  constructor(public readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigValidationError';
  }
}

const LEVEL_ORDER: readonly LogLevel[] = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];

/** Nest enables an explicit list of levels; expand the threshold into that list. */
function expandLogLevels(threshold: LogLevel): NestLogLevel[] {
  return LEVEL_ORDER.slice(0, LEVEL_ORDER.indexOf(threshold) + 1);
}

/**
 * Validate the environment and build the configuration object.
 * Fails fast with every problem at once so operators can fix them in one pass.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || '(root)';
      // Only the variable name and our own message: zod messages never include the input here.
      return `${name} ${issue.message}`;
    });
    throw new ConfigValidationError(problems);
  }

  const env = result.data;
  const cookieSecure = env.SESSION_COOKIE_SECURE ?? env.NODE_ENV === 'production';

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    http: Object.freeze({
      host: env.HOST,
      port: env.PORT,
      trustProxyHops: env.TRUST_PROXY_HOPS,
      hstsEnabled: env.HTTP_HSTS_ENABLED ?? env.NODE_ENV === 'production',
      bodyLimitBytes: env.REQUEST_BODY_LIMIT_KB * 1024,
    }),
    rateLimit: Object.freeze({
      enabled: env.RATE_LIMIT_ENABLED,
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      max: env.RATE_LIMIT_MAX,
    }),
    previewRateLimit: Object.freeze({
      max: env.PREVIEW_RATE_LIMIT_MAX,
      windowMs: env.PREVIEW_RATE_LIMIT_WINDOW_MS,
      concurrency: env.PREVIEW_CONCURRENCY_MAX,
    }),
    logLevels: Object.freeze(expandLogLevels(env.LOG_LEVEL)),
    database: Object.freeze({
      url: env.DATABASE_URL,
      healthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
    }),
    defaultTimeZone: env.DEFAULT_TIMEZONE,
    auth: Object.freeze({
      session: Object.freeze({
        idleMs: env.SESSION_IDLE_MINUTES * 60_000,
        absoluteMs: env.SESSION_ABSOLUTE_HOURS * 3_600_000,
        touchIntervalMs: env.SESSION_TOUCH_INTERVAL_SECONDS * 1000,
        cookieSecure,
        cookieName: cookieSecure ? '__Host-iok_session' : 'iok_session',
      }),
      allowedOrigins: Object.freeze([...(env.ALLOWED_ORIGINS ?? DEVELOPMENT_ORIGINS)]),
      lockout: Object.freeze({
        threshold: env.LOGIN_LOCKOUT_THRESHOLD,
        baseSeconds: env.LOGIN_LOCKOUT_BASE_SECONDS,
        maxSeconds: env.LOGIN_LOCKOUT_MAX_SECONDS,
      }),
      loginRateLimit: Object.freeze({
        windowMs: env.LOGIN_RATE_LIMIT_WINDOW_MS,
        perIp: env.LOGIN_RATE_LIMIT_PER_IP,
        perAccount: env.LOGIN_RATE_LIMIT_PER_ACCOUNT,
      }),
      loginFailureMinMs: env.LOGIN_FAILURE_MIN_MS,
    }),
    accounts: Object.freeze({
      publicUrl: env.APP_PUBLIC_URL ?? 'http://localhost:3000',
      invitationTtlMs: env.INVITATION_TTL_HOURS * 3_600_000,
      passwordResetTtlMs: env.PASSWORD_RESET_TTL_MINUTES * 60_000,
      delivery: env.INVITATION_DELIVERY,
      devMailboxDir: env.DEV_MAILBOX_DIR,
      tokenRateLimitPerIp: env.ACCOUNT_TOKEN_RATE_LIMIT_PER_IP,
    }),
    mfa: Object.freeze({
      encryptionKeys: Object.freeze(
        [env.MFA_ENCRYPTION_KEY, ...env.MFA_ENCRYPTION_PREVIOUS_KEYS].map(decodeKey),
      ),
      issuer: env.MFA_ISSUER,
      challengeTtlMs: env.MFA_CHALLENGE_TTL_SECONDS * 1000,
      enrollmentTtlMs: env.MFA_ENROLLMENT_TTL_MINUTES * 60_000,
      challengeMaxAttempts: env.MFA_CHALLENGE_MAX_ATTEMPTS,
    }),
    kiosk: Object.freeze({
      pepper: env.KIOSK_PIN_PEPPER
        ? Object.freeze({
            version: env.KIOSK_PIN_PEPPER_VERSION,
            key: decodeKey(env.KIOSK_PIN_PEPPER),
          })
        : null,
      previousPeppers: Object.freeze(
        env.KIOSK_PIN_PREVIOUS_PEPPERS.map((p) =>
          Object.freeze({ version: p.version, key: decodeKey(p.key) }),
        ),
      ),
      offlineAfterMinutes: env.KIOSK_OFFLINE_AFTER_MINUTES,
    }),
    attendanceJobs: Object.freeze({
      enabled: env.ATTENDANCE_JOBS_ENABLED ?? env.NODE_ENV !== 'test',
      intervalMs: env.ATTENDANCE_JOBS_INTERVAL_MS,
      batchSize: env.ATTENDANCE_JOBS_BATCH_SIZE,
    }),
    documents: Object.freeze({
      storage: env.DOCUMENT_STORAGE,
      localDir: env.DOCUMENT_LOCAL_DIR,
      uploadRateLimit: env.DOCUMENT_UPLOAD_RATE_LIMIT,
      productionApproved: env.DOCUMENTS_PRODUCTION_APPROVED,
      drive:
        env.DOCUMENT_STORAGE === 'google_drive' &&
        env.GOOGLE_DRIVE_SHARED_DRIVE_ID &&
        env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
        env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
          ? Object.freeze({
              sharedDriveId: env.GOOGLE_DRIVE_SHARED_DRIVE_ID,
              folderId: env.GOOGLE_DRIVE_FOLDER_ID ?? null,
              clientEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
              privateKey: env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY,
            })
          : null,
    }),
  });
}

function decodeKey(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
