import type { Clock } from '../common/clock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { JobOutcome } from './job-runs.js';

/** At most this many batches per category per run (bounded work per tick). */
const MAX_BATCHES = 20;
const ATTEMPT_RETENTION_DAYS = 90;

/**
 * Short-lived security-data cleanup (Batch 4.3B; 4.3-Q8; P4-D24). Removes only:
 * - kiosk nonces past their expiry (5 minutes);
 * - kiosk interaction tokens past their expiry;
 * - kiosk request keys past their 24-hour replay period (the database guard checks its own
 *   clock, so the database time is part of the predicate);
 * - kiosk authentication attempts older than 90 days (also guarded by the database clock).
 *
 * Never: attendance evidence, audit rows, kiosk security events (their 365-day retention is
 * proposed, not approved), devices, identities, unexpired credentials or tokens, or any
 * attendance work. Each batch is its own short transaction (`FOR UPDATE SKIP LOCKED`, so it never
 * waits for a request that is using the row); a restart simply continues at the next run.
 */
export class CleanupJob {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly batchSize: number,
  ) {}

  async run(): Promise<JobOutcome> {
    const now = this.clock.now();
    const attemptsBefore = new Date(now.getTime() - ATTEMPT_RETENTION_DAYS * 86_400_000);
    const n = this.batchSize;
    const nonces = await this.drain(
      () => this.prisma.$executeRaw`
        DELETE FROM kiosk_nonces WHERE ctid IN (
          SELECT ctid FROM kiosk_nonces WHERE expires_at <= ${now}::timestamptz
          LIMIT ${n} FOR UPDATE SKIP LOCKED)`,
    );
    const tokens = await this.drain(
      () => this.prisma.$executeRaw`
        DELETE FROM kiosk_interaction_tokens WHERE ctid IN (
          SELECT ctid FROM kiosk_interaction_tokens WHERE expires_at <= ${now}::timestamptz
          LIMIT ${n} FOR UPDATE SKIP LOCKED)`,
    );
    const requestKeys = await this.drain(
      () => this.prisma.$executeRaw`
        DELETE FROM attendance_request_keys WHERE ctid IN (
          SELECT ctid FROM attendance_request_keys
          WHERE expires_at <= ${now}::timestamptz AND expires_at <= now()
          LIMIT ${n} FOR UPDATE SKIP LOCKED)`,
    );
    const authAttempts = await this.drain(
      () => this.prisma.$executeRaw`
        DELETE FROM kiosk_auth_attempts WHERE ctid IN (
          SELECT ctid FROM kiosk_auth_attempts
          WHERE occurred_at <= ${attemptsBefore}::timestamptz
            AND occurred_at <= now() - interval '90 days'
          LIMIT ${n} FOR UPDATE SKIP LOCKED)`,
    );
    const processed = nonces + tokens + requestKeys + authAttempts;
    return { processed, failed: 0, details: { nonces, tokens, requestKeys, authAttempts } };
  }

  private async drain(batch: () => Promise<number>): Promise<number> {
    let total = 0;
    for (let i = 0; i < MAX_BATCHES; i++) {
      const deleted = await batch();
      total += deleted;
      if (deleted < this.batchSize) break;
    }
    return total;
  }
}
