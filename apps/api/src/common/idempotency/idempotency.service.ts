import { Injectable } from '@nestjs/common';
import { AccessRefusal } from '../../access/access-mutation.js';
import { AppException } from '../errors/app-exception.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { Clock } from '../clock.js';
import { IDEMPOTENCY_WINDOW_MS, requestHash } from './idempotency.js';

/** Advisory-lock class for idempotency keys (two-key form: class, hash of actor and key). */
const IDEMPOTENCY_LOCK_CLASS = 7_101;
/** Expired rows deleted per write (bounded, so a write never does unbounded clean-up). */
const PURGE_BATCH = 100;

export interface IdempotentRequest {
  readonly actorUserId: string;
  /** From {@link IdempotencyKeyHeader}; null runs the work without idempotency. */
  readonly key: string | null;
  /** Route scope, e.g. `POST /organization/programs` (include path ids, never body data). */
  readonly scope: string;
  /** The validated request body. Only its SHA-256 is stored. */
  readonly body: unknown;
}

export interface IdempotentResult<T> {
  readonly status: number;
  readonly body: T;
  /** True when the stored response of an earlier identical request was returned. */
  readonly replayed: boolean;
}

/**
 * Idempotent create requests (API-CONTRACTS.md §1). Call {@link run} INSIDE the mutation's
 * transaction, after authorization, so the stored response commits or rolls back with the
 * change it describes:
 *
 * - the (actor, key) pair is locked with a transaction-scoped advisory lock, so concurrent
 *   requests with the same key are serialised: the second waits, then replays the first;
 * - a live record with the same request hash returns the stored status and body (no new
 *   change, no new audit event); a different hash is a `409 CONFLICT`;
 * - otherwise `work` runs and its successful result is stored for 24 hours. Failures throw
 *   and roll back, so they are never stored or replayed;
 * - keys are scoped to the signed-in actor and replay still requires the actor's current
 *   authority (checked before this runs);
 * - only a hash of the request is stored. The response body IS stored, so routes may use
 *   this only when their response contains no protected-tier data.
 *
 * Lock order: access-control lock → idempotency key lock → the change's own rows.
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly clock: Clock) {}

  /**
   * Read-only lookup before work that cannot be rolled back (Batch 2.10: a document upload
   * writes bytes to the document store before its transaction). Returns the stored response
   * for a replay, `null` when the key is new or expired, and refuses a key reused for a
   * different request. `run` still decides authoritatively inside the transaction.
   */
  async peek<T>(
    reader: Prisma.TransactionClient,
    request: IdempotentRequest,
    parseStored: (stored: unknown) => T,
  ): Promise<IdempotentResult<T> | null> {
    if (request.key === null) return null;
    const existing = await reader.idempotencyKey.findUnique({
      where: { actorUserId_key: { actorUserId: request.actorUserId, key: request.key } },
    });
    if (!existing || existing.expiresAt <= this.clock.now()) return null;
    if (!Buffer.from(existing.requestHash).equals(requestHash(request.scope, request.body))) {
      // Outside a transaction runner: an application error, not an AccessRefusal.
      throw new AppException('CONFLICT', {
        detail: 'This Idempotency-Key was already used for a different request. Use a new key.',
      });
    }
    return {
      status: existing.responseStatus,
      body: parseStored(existing.responseBody),
      replayed: true,
    };
  }

  /**
   * Batch 4.2: idempotency for a response that carries a ONE-TIME SECRET (an enrollment or
   * rotation code, an administrator-issued PIN). The key is locked and recorded exactly like
   * {@link run}, but the response body is NEVER stored: a replay of the same request is refused
   * with `409 REPLAY_NOT_ALLOWED` (the operation is not repeated and nothing is disclosed); a
   * different request with the key is `409 CONFLICT`.
   */
  async runSecret<T>(
    tx: Prisma.TransactionClient,
    request: IdempotentRequest,
    work: () => Promise<{ status: number; body: T }>,
  ): Promise<{ status: number; body: T }> {
    if (request.key === null) return work();
    const hash = requestHash(request.scope, request.body);
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(${IDEMPOTENCY_LOCK_CLASS}::int,
                                   hashtext(${`${request.actorUserId}:${request.key}`}))`;
    const now = this.clock.now();
    const existing = await tx.idempotencyKey.findUnique({
      where: { actorUserId_key: { actorUserId: request.actorUserId, key: request.key } },
    });
    if (existing && existing.expiresAt > now) {
      if (!Buffer.from(existing.requestHash).equals(hash)) {
        throw new AccessRefusal(
          'CONFLICT',
          'This Idempotency-Key was already used for a different request. Use a new key.',
        );
      }
      throw new AccessRefusal(
        'REPLAY_NOT_ALLOWED',
        'This request was already completed. Its one-time result is not shown again.',
      );
    }
    const result = await work();
    await tx.$executeRaw`
      DELETE FROM idempotency_keys WHERE id IN (
        SELECT id FROM idempotency_keys WHERE expires_at <= ${now}::timestamptz
        ORDER BY expires_at LIMIT ${PURGE_BATCH})`;
    if (existing) await tx.idempotencyKey.deleteMany({ where: { id: existing.id } });
    await tx.idempotencyKey.create({
      data: {
        actorUserId: request.actorUserId,
        key: request.key,
        scope: request.scope,
        requestHash: new Uint8Array(hash),
        responseStatus: result.status,
        // Never the secret-bearing body (no response replay for these routes).
        responseBody: { replay: 'refused' },
        createdAt: now,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_WINDOW_MS),
      },
    });
    return result;
  }

  async run<T>(
    tx: Prisma.TransactionClient,
    request: IdempotentRequest,
    parseStored: (stored: unknown) => T,
    work: () => Promise<{ status: number; body: T }>,
  ): Promise<IdempotentResult<T>> {
    if (request.key === null) return { ...(await work()), replayed: false };

    const hash = requestHash(request.scope, request.body);
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(${IDEMPOTENCY_LOCK_CLASS}::int,
                                   hashtext(${`${request.actorUserId}:${request.key}`}))`;
    const now = this.clock.now();
    const existing = await tx.idempotencyKey.findUnique({
      where: { actorUserId_key: { actorUserId: request.actorUserId, key: request.key } },
    });
    if (existing && existing.expiresAt > now) {
      if (!Buffer.from(existing.requestHash).equals(hash)) {
        throw new AccessRefusal(
          'CONFLICT',
          'This Idempotency-Key was already used for a different request. Use a new key.',
        );
      }
      return {
        status: existing.responseStatus,
        body: parseStored(existing.responseBody),
        replayed: true,
      };
    }

    const result = await work();
    await tx.$executeRaw`
      DELETE FROM idempotency_keys WHERE id IN (
        SELECT id FROM idempotency_keys WHERE expires_at <= ${now}::timestamptz
        ORDER BY expires_at LIMIT ${PURGE_BATCH})`;
    if (existing) await tx.idempotencyKey.deleteMany({ where: { id: existing.id } });
    await tx.idempotencyKey.create({
      data: {
        actorUserId: request.actorUserId,
        key: request.key,
        scope: request.scope,
        requestHash: new Uint8Array(hash),
        responseStatus: result.status,
        responseBody: result.body as Prisma.InputJsonValue,
        createdAt: now,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_WINDOW_MS),
      },
    });
    return { ...result, replayed: false };
  }
}
