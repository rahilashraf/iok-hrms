import type { LoggerService, LogLevel as NestLogLevel } from '@nestjs/common';
import { type DestinationStream, type Logger, type LoggerOptions, pino } from 'pino';
import type { AppConfig } from '../../config/app-config.js';
import { getRequestContext } from '../context/request-context.js';
import { redact, redactString } from '../redaction.js';

/** Injection token for the application's structured logger. */
export const APP_LOGGER = Symbol('APP_LOGGER');
export type AppLogger = Logger;

/** Nest level names (used in LOG_LEVEL) mapped to pino levels. */
const PINO_LEVEL: Readonly<Record<NestLogLevel, pino.Level>> = {
  fatal: 'fatal',
  error: 'error',
  warn: 'warn',
  log: 'info',
  debug: 'debug',
  verbose: 'trace',
};

/** Server-side error shape: type, redacted message and redacted stack. No attached fields. */
function serializeError(value: unknown): unknown {
  if (!(value instanceof Error)) return redact(value);
  return {
    type: value.name,
    message: redactString(value.message),
    ...(value.stack ? { stack: redactString(value.stack, 8000) } : {}),
  };
}

/**
 * Build the JSON logger. Every log object passes through {@link redact}, every message
 * through {@link redactString}, and each line carries the request's correlation ID.
 */
export function createLogger(config: AppConfig, destination?: DestinationStream): AppLogger {
  const threshold = config.logLevels[config.logLevels.length - 1] ?? 'log';
  const options: LoggerOptions = {
    level: PINO_LEVEL[threshold],
    base: { service: 'iok-hrms-api', env: config.nodeEnv },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'msg',
    // Replaces pino's default error serializer, which copies every attached property.
    serializers: { err: serializeError },
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => {
        // `err` was already reduced by serializeError; redact everything else.
        const { err, ...rest } = object;
        const safe = redact(rest) as Record<string, unknown>;
        return err === undefined ? safe : { ...safe, err };
      },
    },
    mixin: () => {
      const correlationId = getRequestContext()?.correlationId;
      return correlationId ? { correlationId } : {};
    },
    hooks: {
      logMethod(args, method) {
        const redacted = args.map((arg) => (typeof arg === 'string' ? redactString(arg) : arg));
        method.apply(this, redacted as Parameters<typeof method>);
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

/** Routes Nest's own framework logs into the structured logger. */
export class NestLoggerAdapter implements LoggerService {
  constructor(private readonly logger: AppLogger) {}

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.write('trace', message, params);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(level: pino.Level, message: unknown, params: unknown[]): void {
    // Nest passes the context name last; for errors, a stack string may precede it.
    const context = typeof params[params.length - 1] === 'string' ? params.pop() : undefined;
    const stack = level === 'error' && typeof params[0] === 'string' ? params.shift() : undefined;
    const fields: Record<string, unknown> = { context };
    if (stack) fields.stack = redactString(stack as string, 8000);

    if (message instanceof Error) {
      this.logger[level]({ ...fields, err: message }, message.message);
    } else if (typeof message === 'object' && message !== null) {
      this.logger[level]({ ...fields, data: message });
    } else {
      this.logger[level](fields, String(message));
    }
  }
}
