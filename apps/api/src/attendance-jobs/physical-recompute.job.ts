import { POLICY_FENCE_CLASS } from '../attendance/schedule-evidence.js';
import type { Clock } from '../common/clock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type JobOutcome, errorCode } from './job-runs.js';
import { deriveAndStore, storePhysicalOnly } from '../attendance-derivation/derivation.js';
import { nextDate, previousDate } from '../attendance/policy-resolution.js';

/** How long a claimed request is reserved for its worker before another may reclaim it. */
export const PHYSICAL_CLAIM_LEASE_MS = 5 * 60_000;
/** Retry backoff after a failure: 1, 2, 4 … minutes, at most one hour. */
export function retryBackoffMs(attempts: number): number {
  return Math.min(60 * 60_000, 60_000 * 2 ** Math.max(0, attempts - 1));
}

interface Claimed {
  id: string;
  person_id: string;
  local_date: Date;
}

/**
 * The attendance recompute consumer: the 4.3B physical consumer completed with the full
 * derivation (Batch 4.5A; 4.3-Q5, 4.3B-D7; OPEN-DECISIONS §0i).
 *
 * 1. **Claim** (one short transaction, no Person lock): due requests that are not yet fully
 *    derived (`processed_at IS NULL`), oldest first, `FOR UPDATE SKIP LOCKED`, get a lease. A
 *    competing worker skips them; a crashed worker's lease expires and they are reclaimed.
 * 2. **Process** each in its own transaction, in the producers' lock order: the Person row
 *    (`FOR NO KEY UPDATE`, the single serialization point), then the Person's pending request
 *    rows of the window (the request date ± 1, ascending) `FOR UPDATE`. Every producer of
 *    derivation input for this Person holds the same Person lock, so nothing changes while the
 *    window is derived (`deriveAndStore`: the physical projection, the full derivation of each
 *    owner date and the assignment-days they reach). The generations are re-read before the
 *    acknowledgement (consistency check), and every locked request is then acknowledged —
 *    physical generation and `processed_at` — in the same transaction as the projection rows.
 *    An input that arrives later waits for the Person lock and then opens a NEW pending request
 *    (the acknowledged row is final), so a newer generation is never hidden behind an older
 *    acknowledgement (database guard: `processed_at` only with the newest physical generation).
 * 3. **Failure:** nothing of the attempt is kept. In a separate transaction the request's own
 *    date gets the 4.3B physical projection (the physical-only fallback; any earlier full result
 *    of the date is withdrawn), the physical generation is acknowledged, `processed_at` stays
 *    null, and the attempt counter, a bounded backoff and a non-sensitive error code are
 *    recorded. Deterministic input defects do not fail: they are recorded UNDERIVABLE.
 */
export class PhysicalRecomputeJob {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly batchSize: number,
  ) {}

  async run(onItemError?: (code: string) => Promise<void>): Promise<JobOutcome> {
    const claimed = await this.claim();
    let processed = 0;
    let failed = 0;
    for (const item of claimed) {
      try {
        if (await this.processOne(item)) processed++;
      } catch (error) {
        failed++;
        const code = errorCode(error);
        await this.recordFailure(item, code);
        await onItemError?.(code);
      }
    }
    return { processed, failed, details: { claimed: claimed.length } };
  }

  /** Claim up to one batch of due work (exposed for the concurrency tests). */
  async claim(limit = this.batchSize): Promise<Claimed[]> {
    const now = this.clock.now();
    const until = new Date(now.getTime() + PHYSICAL_CLAIM_LEASE_MS);
    return this.prisma.$queryRaw<Claimed[]>`
      UPDATE attendance_recompute_requests r SET physical_claimed_until = ${until}::timestamptz
      WHERE r.id IN (
        SELECT q.id FROM attendance_recompute_requests q
        WHERE q.processed_at IS NULL
          AND (q.physical_next_attempt_at IS NULL OR q.physical_next_attempt_at <= ${now}::timestamptz)
          AND (q.physical_claimed_until IS NULL OR q.physical_claimed_until <= ${now}::timestamptz)
        ORDER BY q.created_at, q.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING r.id, r.person_id, r.local_date`;
  }

  /** Derive one claimed request's window; false when there was nothing left to acknowledge. */
  async processOne(item: Claimed, hooks?: ProcessHooks): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        // Batch 4.5B-1 (re-review N1): the policy-change fence, shared, before the Person.
        await tx.$queryRaw`SELECT 1 AS fenced FROM pg_advisory_xact_lock_shared(${POLICY_FENCE_CLASS}::int, 1)`;
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${item.person_id}::uuid FOR NO KEY UPDATE`;
        const date = item.local_date.toISOString().slice(0, 10);
        const from = previousDate(date);
        const to = nextDate(date);
        const pending = await tx.$queryRaw<{ id: string; generation: number; local_date: Date }[]>`
          SELECT id, physical_generation AS generation, local_date FROM attendance_recompute_requests
          WHERE person_id = ${item.person_id}::uuid AND processed_at IS NULL
            AND local_date BETWEEN ${from}::date AND ${to}::date
          ORDER BY local_date, id FOR UPDATE`;
        if (!pending.some((r) => r.id === item.id)) {
          // Already fully derived (by a neighbouring window): only release the lease.
          await tx.$executeRaw`
            UPDATE attendance_recompute_requests SET physical_claimed_until = NULL
            WHERE id = ${item.id}::uuid AND processed_at IS NULL`;
          return false;
        }
        const at = this.clock.now();
        await deriveAndStore(
          tx,
          item.person_id,
          date,
          at,
          pending.map((r) => r.local_date.toISOString().slice(0, 10)),
        );
        await hooks?.beforeAcknowledge?.();
        // Consistency re-check folded into the acknowledgement: each locked request is
        // acknowledged only if it still carries the generation the derivation saw (nothing can
        // advance it while the Person is held); any mismatch rolls the whole window back.
        const acknowledged = await tx.$queryRaw<{ id: string }[]>`
          UPDATE attendance_recompute_requests r
          SET physical_processed_at = CASE WHEN r.physical_processed_generation < r.physical_generation
                                           THEN ${at}::timestamptz ELSE r.physical_processed_at END,
              physical_attempts = CASE WHEN r.physical_processed_generation < r.physical_generation
                                       THEN 0 ELSE r.physical_attempts END,
              physical_processed_generation = r.physical_generation,
              physical_next_attempt_at = NULL, physical_claimed_until = NULL,
              physical_last_error = NULL, processed_at = ${at}::timestamptz
          FROM unnest(${pending.map((x) => x.id)}::uuid[], ${pending.map((x) => x.generation)}::int[]) AS x(id, generation)
          WHERE r.id = x.id AND r.physical_generation = x.generation AND r.processed_at IS NULL
          RETURNING r.id`;
        if (acknowledged.length !== pending.length) throw new Error('E_DERIVATION_INPUT_CHANGED');
        return true;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  /**
   * After a failure: the physical-only fallback for the request's own date (its newest physical
   * generation acknowledged, `processed_at` left null), then the retry bookkeeping.
   */
  private async recordFailure(item: Claimed, code: string): Promise<void> {
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM persons WHERE id = ${item.person_id}::uuid FOR NO KEY UPDATE`;
          const rows = await tx.$queryRaw<
            { generation: number; processed: number; done: boolean }[]
          >`
            SELECT physical_generation AS generation, physical_processed_generation AS processed,
                   processed_at IS NOT NULL AS done
            FROM attendance_recompute_requests WHERE id = ${item.id}::uuid FOR UPDATE`;
          const r = rows[0];
          if (!r || r.done) return;
          const at = this.clock.now();
          await storePhysicalOnly(
            tx,
            item.person_id,
            item.local_date.toISOString().slice(0, 10),
            at,
          );
          if (r.generation > r.processed) {
            await tx.$executeRaw`
              UPDATE attendance_recompute_requests
              SET physical_processed_generation = ${r.generation},
                  physical_processed_at = ${at}::timestamptz
              WHERE id = ${item.id}::uuid AND physical_processed_generation < ${r.generation}
                AND processed_at IS NULL`;
          }
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
    } catch {
      // The fallback is best effort; the retry below still happens.
    }
    const now = this.clock.now();
    const rows = await this.prisma.$queryRaw<{ attempts: number }[]>`
      SELECT physical_attempts AS attempts FROM attendance_recompute_requests WHERE id = ${item.id}::uuid`;
    const attempts = (rows[0]?.attempts ?? 0) + 1;
    const next = new Date(now.getTime() + retryBackoffMs(attempts));
    await this.prisma.$executeRaw`
      UPDATE attendance_recompute_requests
      SET physical_attempts = physical_attempts + 1, physical_next_attempt_at = ${next}::timestamptz,
          physical_claimed_until = NULL, physical_last_error = ${code}
      WHERE id = ${item.id}::uuid AND processed_at IS NULL`;
  }
}

/** Test seams (barrier tests): called inside the transaction, before the acknowledgement. */
export interface ProcessHooks {
  readonly beforeAcknowledge?: () => Promise<void>;
}
