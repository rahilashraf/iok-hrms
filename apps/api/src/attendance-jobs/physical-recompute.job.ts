import type { Clock } from '../common/clock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type JobOutcome, errorCode } from './job-runs.js';
import { recomputePhysicalDay } from './physical-day.js';
import { reconcilePresence } from '../attendance-presence/presence-reconciliation.js';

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
 * The physical recompute consumer (Batch 4.3B; 4.3-Q5, 4.3B-D7). It drains only the PHYSICAL
 * work of the durable recompute requests: `processed_at` (full derivation, Batch 4.5) is never
 * set, so a request stays pending for 4.5 after its physical generation is acknowledged.
 *
 * 1. **Claim** (one short transaction, no Person lock): due requests whose physical generation
 *    is ahead of the processed one, oldest first, `FOR UPDATE SKIP LOCKED`, get a lease. A
 *    competing worker skips them; a crashed worker's lease expires and they are reclaimed.
 * 2. **Process** each in its own transaction, in the capture lock order: the Person row
 *    (`FOR NO KEY UPDATE`), then the request row `FOR UPDATE`. The generation is read under the
 *    Person lock (every producer holds it too), the day is recomputed from the evidence, and the
 *    processed generation is advanced to exactly that generation in the same transaction. A
 *    newer generation written later stays pending; an older worker can never overwrite it
 *    (the processed generation only advances, database guard).
 * 3. **Failure:** nothing is acknowledged; the attempt counter grows, the lease is released and
 *    a bounded backoff applies. The error is recorded as a non-sensitive code.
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
        await this.recordFailure(item.id, code);
        await onItemError?.(code);
      }
    }
    return { processed, failed, details: { claimed: claimed.length } };
  }

  /** Claim up to one batch of due physical work (exposed for the concurrency tests). */
  async claim(limit = this.batchSize): Promise<Claimed[]> {
    const now = this.clock.now();
    const until = new Date(now.getTime() + PHYSICAL_CLAIM_LEASE_MS);
    return this.prisma.$queryRaw<Claimed[]>`
      UPDATE attendance_recompute_requests r SET physical_claimed_until = ${until}::timestamptz
      WHERE r.id IN (
        SELECT q.id FROM attendance_recompute_requests q
        WHERE q.processed_at IS NULL AND q.physical_generation > q.physical_processed_generation
          AND (q.physical_next_attempt_at IS NULL OR q.physical_next_attempt_at <= ${now}::timestamptz)
          AND (q.physical_claimed_until IS NULL OR q.physical_claimed_until <= ${now}::timestamptz)
        ORDER BY q.created_at, q.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING r.id, r.person_id, r.local_date`;
  }

  /** Recompute one claimed Person-day; false when there was nothing left to acknowledge. */
  async processOne(item: Claimed): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM persons WHERE id = ${item.person_id}::uuid FOR NO KEY UPDATE`;
        const rows = await tx.$queryRaw<{ generation: number; processed: number; done: boolean }[]>`
          SELECT physical_generation AS generation, physical_processed_generation AS processed,
                 processed_at IS NOT NULL AS done
          FROM attendance_recompute_requests WHERE id = ${item.id}::uuid FOR UPDATE`;
        const r = rows[0];
        if (!r || r.done || r.generation <= r.processed) {
          await tx.$executeRaw`
            UPDATE attendance_recompute_requests SET physical_claimed_until = NULL
            WHERE id = ${item.id}::uuid AND processed_at IS NULL`;
          return false;
        }
        const at = this.clock.now();
        const date = item.local_date.toISOString().slice(0, 10);
        await recomputePhysicalDay(tx, item.person_id, date, at);
        // Batch 4.4 (4.4-Q1): live presence confirmations of the day are compared with the current
        // published state in the same transaction as the acknowledgement (restart-safe).
        await reconcilePresence(tx, item.person_id, date, at);
        await tx.$executeRaw`
          UPDATE attendance_recompute_requests
          SET physical_processed_generation = ${r.generation}, physical_processed_at = ${at}::timestamptz,
              physical_attempts = 0, physical_next_attempt_at = NULL,
              physical_claimed_until = NULL, physical_last_error = NULL
          WHERE id = ${item.id}::uuid AND physical_processed_generation < ${r.generation}`;
        return true;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  private async recordFailure(id: string, code: string): Promise<void> {
    const now = this.clock.now();
    const rows = await this.prisma.$queryRaw<{ attempts: number }[]>`
      SELECT physical_attempts AS attempts FROM attendance_recompute_requests WHERE id = ${id}::uuid`;
    const attempts = (rows[0]?.attempts ?? 0) + 1;
    const next = new Date(now.getTime() + retryBackoffMs(attempts));
    await this.prisma.$executeRaw`
      UPDATE attendance_recompute_requests
      SET physical_attempts = physical_attempts + 1, physical_next_attempt_at = ${next}::timestamptz,
          physical_claimed_until = NULL, physical_last_error = ${code}
      WHERE id = ${id}::uuid AND processed_at IS NULL`;
  }
}
