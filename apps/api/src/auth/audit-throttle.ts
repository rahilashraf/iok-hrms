/**
 * Records an event at most once per key per interval, to keep repeated security noise
 * (a revoked cookie replayed in a loop, attempts against a locked account) from flooding
 * the append-only audit trail. Bounded memory; per process.
 */
export class AuditThrottle {
  private readonly lastRecorded = new Map<string, number>();

  constructor(
    private readonly intervalMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  shouldRecord(key: string, nowMs: number): boolean {
    const last = this.lastRecorded.get(key);
    if (last !== undefined && nowMs - last < this.intervalMs) return false;

    if (last === undefined && this.lastRecorded.size >= this.maxKeys) {
      // Drop the oldest entry (Map preserves insertion order).
      const oldest = this.lastRecorded.keys().next().value;
      if (oldest !== undefined) this.lastRecorded.delete(oldest);
    }
    this.lastRecorded.delete(key);
    this.lastRecorded.set(key, nowMs);
    return true;
  }
}
