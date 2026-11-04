import { createHash } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../errors/app-exception.js';

/** Replay window of the approved contract (API-CONTRACTS.md §1). */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Response header set on a replayed response. */
export const IDEMPOTENCY_REPLAYED_HEADER = 'Idempotency-Replayed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The validated, lower-cased `Idempotency-Key` header, or null when absent. */
export function parseIdempotencyKey(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !UUID.test(value.trim())) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The Idempotency-Key header must be a UUID.',
    });
  }
  return value.trim().toLowerCase();
}

/**
 * Controller parameter: the request's optional `Idempotency-Key` (UUID). Use only on create
 * routes, and pass it to {@link IdempotencyService.run} inside the mutation's transaction.
 */
export const IdempotencyKeyHeader = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | null =>
    parseIdempotencyKey(ctx.switchToHttp().getRequest<Request>().headers['idempotency-key']),
);

/** JSON with object keys sorted at every level, so equal payloads hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
    return Object.fromEntries(
      Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    );
  });
}

/** SHA-256 of the route scope and the validated request body (never stored in clear). */
export function requestHash(scope: string, body: unknown): Buffer {
  return createHash('sha256')
    .update(`${scope}\n${canonicalJson(body ?? null)}`)
    .digest();
}
