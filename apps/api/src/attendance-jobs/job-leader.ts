import pg from 'pg';
import { DATABASE_SESSION_OPTIONS } from '../prisma/session-options.js';

/** Advisory lock (class, key) held by the one leading API instance (P4-D22 option a). */
export const JOB_LEADER_LOCK = { classId: 7420, key: 1 } as const;

/** No leader-lock connect or query waits longer than this. */
export const LEADER_IO_TIMEOUT_MS = 10_000;

/**
 * Job leadership for the in-process attendance scheduler (Batch 4.3B; P4-D22 option a).
 *
 * The leader holds a SESSION-level PostgreSQL advisory lock on a dedicated connection (the
 * existing `pg` driver, outside the Prisma pool), so:
 * - only one API instance runs the jobs at a time, whatever the number of instances;
 * - the lock is released by PostgreSQL itself when that connection ends (process exit, crash,
 *   network loss), so a failed leader never blocks processing permanently: another instance
 *   acquires it at its next tick;
 * - the lock is never held inside an attendance transaction, so it blocks no capture.
 *
 * A non-leader does not keep a connection open between ticks.
 */
export class JobLeader {
  private client: pg.Client | null = null;
  private leading = false;

  constructor(private readonly connectionString: string) {}

  /** True while this instance holds the leader lock on a live connection. */
  isLeader(): boolean {
    return this.leading && this.client !== null;
  }

  /**
   * Try to become (or stay) the leader. Never waits for the lock. Returns false, without
   * throwing, when the database is unavailable.
   */
  async acquire(): Promise<boolean> {
    try {
      if (this.isLeader()) {
        // Still the same session? (A dropped connection has already released the lock.)
        await this.client?.query('SELECT 1');
        return this.isLeader();
      }
      const client = this.client ?? (await this.connect());
      const r = await client.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_lock($1::int, $2::int) AS ok',
        [JOB_LEADER_LOCK.classId, JOB_LEADER_LOCK.key],
      );
      this.leading = r.rows[0]?.ok === true;
      if (!this.leading) await this.disconnect();
      return this.leading;
    } catch {
      await this.disconnect();
      return false;
    }
  }

  /** Give up leadership (shutdown): unlock explicitly, then close the session. */
  async release(): Promise<void> {
    const client = this.client;
    if (client && this.leading) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
          JOB_LEADER_LOCK.classId,
          JOB_LEADER_LOCK.key,
        ]);
      } catch {
        // The connection is gone: PostgreSQL has released the session lock already.
      }
    }
    await this.disconnect();
  }

  private async connect(): Promise<pg.Client> {
    // Bounded waits and keepalives on both ends (review M2): a half-open connection must neither
    // hang a tick nor keep the session lock on an orphaned server backend for hours.
    const client = new pg.Client({
      connectionString: this.connectionString,
      options: DATABASE_SESSION_OPTIONS,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: LEADER_IO_TIMEOUT_MS,
      query_timeout: LEADER_IO_TIMEOUT_MS,
      statement_timeout: LEADER_IO_TIMEOUT_MS,
    });
    const lost = () => {
      if (this.client === client) {
        this.client = null;
        this.leading = false;
      }
    };
    client.on('error', lost);
    client.on('end', lost);
    await client.connect();
    this.client = client;
    // Server-side TCP keepalives: PostgreSQL notices a vanished leader within about a minute and
    // ends its backend, releasing the lock (instead of the operating-system default of hours).
    await client.query(
      'SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3',
    );
    return client;
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.leading = false;
    if (client) {
      // A half-open socket can make a graceful end wait for the operating system; give it a
      // bounded time, then drop the socket (the server's keepalive releases the lock).
      let timer: NodeJS.Timeout | undefined;
      const ended = await Promise.race([
        client.end().then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), LEADER_IO_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!ended) {
        (
          client as unknown as { connection?: { stream?: { destroy(): void } } }
        ).connection?.stream?.destroy();
      }
    }
  }
}
