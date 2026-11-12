import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { assertSafeTestDatabase } from '../../scripts/test-database-guard.js';

/**
 * Raw SQL writers for the Batch 3.1A concurrency suite (ARCHITECTURE-CLARIFICATIONS R10.6).
 * They bypass the API on purpose: the database must hold the invariants by itself. Every
 * writer keeps the revision rules (a snapshot per revision), so only the constraint under test
 * can refuse the commit. Synthetic data only.
 */

export interface Keys {
  readonly assignment: string;
  readonly person: string;
  readonly program: string;
  readonly position: string;
}

/** Fixed test day (inside every fixture assignment, which starts on or before 2026-01-01). */
export const DAY = '2027-06-01';

/** Slot `h` is [h:00, h+1:00) UTC on {@link DAY}; wall times are synthetic but consistent. */
export function slot(h: number): { start: string; end: string; from: string; to: string } {
  const hh = (n: number) => String(n).padStart(2, '0');
  return {
    start: `${DAY}T${hh(h)}:00:00.000Z`,
    end: `${DAY}T${hh(h + 1)}:00:00.000Z`,
    from: `${hh(h)}:00`,
    to: `${hh(h + 1)}:00`,
  };
}

export async function connect(url = process.env.DATABASE_URL): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/**
 * Deadlock detection delay for race connections on **disposable test clusters only**
 * (Owner decision "Option A", Batch 3.4A, 2026-11-12). PostgreSQL's default is 1 s. The T1
 * races accept a deadlock abort (`40P01`) as a correct outcome, and each one used to cost a
 * full second, so the suite's runtime depended on how many laps happened to deadlock. Faster
 * detection changes no outcome: a deadlock is still detected and one transaction aborted.
 */
export const TEST_DEADLOCK_TIMEOUT = '100ms';

/**
 * A raw connection for the concurrency races, with {@link TEST_DEADLOCK_TIMEOUT} in effect.
 *
 * - Refuses anything but a guarded, local `*_test` database (the repository's own guard).
 * - Uses the session setting when the role may set it (the CI service user is the
 *   container's superuser). Otherwise the dedicated test container must already be
 *   configured with it (`ALTER SYSTEM`, see docs/phase-3/BATCH-3.4A-LOCAL-VERIFICATION.md); no
 *   privilege is granted to the application role.
 * - Fails loudly if the effective value is anything else, so the races never run silently
 *   under the 1 s default.
 */
export async function connectForRaces(url = process.env.DATABASE_URL): Promise<pg.Client> {
  assertSafeTestDatabase({ ...process.env, DATABASE_URL: url });
  const client = await connect(url);
  const show = async () =>
    (await client.query<{ deadlock_timeout: string }>('SHOW deadlock_timeout')).rows[0]
      ?.deadlock_timeout;
  if ((await show()) !== TEST_DEADLOCK_TIMEOUT) {
    try {
      await client.query(`SET deadlock_timeout = '${TEST_DEADLOCK_TIMEOUT}'`);
    } catch (error) {
      await client.end();
      throw new Error(
        `deadlock_timeout must be ${TEST_DEADLOCK_TIMEOUT} for the concurrency races. This role ` +
          'cannot set it per session, so configure the disposable test container instead ' +
          `(ALTER SYSTEM SET deadlock_timeout = '${TEST_DEADLOCK_TIMEOUT}').`,
        { cause: error },
      );
    }
  }
  const effective = await show();
  if (effective !== TEST_DEADLOCK_TIMEOUT) {
    await client.end();
    throw new Error(`deadlock_timeout is ${effective}, expected ${TEST_DEADLOCK_TIMEOUT}`);
  }
  return client;
}

/** Record the current working copy as its revision snapshot. */
async function snapshot(c: pg.Client, id: string, reason: string): Promise<void> {
  await c.query(
    `INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
       program_id, position_id, work_location_id, template_id, origin, local_date,
       local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags, label,
       detached, status, self_prepared, change_reason)
     SELECT id, revision, assignment_id, person_id, program_id, position_id, work_location_id,
            template_id, origin, local_date, local_start_time, local_end_time, end_day_offset,
            start_at, end_at, dst_flags, label, detached, status, self_prepared,
            $2::schedule_change_reason
     FROM shift_occurrences WHERE id = $1`,
    [id, reason],
  );
}

/** Insert a draft one-off duty in slot `h` (revision 1 with its snapshot). */
export async function insertDuty(c: pg.Client, k: Keys, h: number): Promise<string> {
  const id = randomUUID();
  const s = slot(h);
  await c.query(
    `INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id, origin,
       local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'ONE_OFF', $6, $7, $8, $9, $10, now())`,
    [id, k.assignment, k.person, k.program, k.position, DAY, s.from, s.to, s.start, s.end],
  );
  await snapshot(c, id, 'CREATED');
  return id;
}

/** Insert a draft TEMPLATE duty for `template` on {@link DAY} in slot `h`. */
export async function insertTemplateDuty(
  c: pg.Client,
  k: Keys,
  template: string,
  h: number,
): Promise<string> {
  const id = randomUUID();
  const s = slot(h);
  await c.query(
    `INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id, origin,
       template_id, occurrence_date, local_date, local_start_time, local_end_time, start_at,
       end_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'TEMPLATE', $6, $7, $7, $8, $9, $10, $11, now())`,
    [
      id,
      k.assignment,
      k.person,
      k.program,
      k.position,
      template,
      DAY,
      s.from,
      s.to,
      s.start,
      s.end,
    ],
  );
  await snapshot(c, id, 'CREATED');
  return id;
}

/** Move a duty's working copy to slot `h` (a new revision). */
export async function moveDuty(c: pg.Client, id: string, h: number): Promise<void> {
  const s = slot(h);
  await c.query(
    `UPDATE shift_occurrences SET start_at = $2, end_at = $3, local_start_time = $4,
       local_end_time = $5, revision = revision + 1, version = version + 1, updated_at = now()
     WHERE id = $1`,
    [id, s.start, s.end, s.from, s.to],
  );
  await snapshot(c, id, 'EDITED');
}

/** Cancel a duty's working copy (a new revision; a published revision stays live until
 * republished, Batch 3.2). */
export async function cancelDuty(c: pg.Client, id: string): Promise<void> {
  await c.query(
    `UPDATE shift_occurrences SET status = 'CANCELLED', revision = revision + 1,
       version = version + 1, updated_at = now()
     WHERE id = $1`,
    [id],
  );
  await snapshot(c, id, 'CANCELLED');
}

/**
 * Publish the working copy (what Batch 3.2 will do): a new PUBLISHED revision whose interval
 * becomes the published one. Used here only to exercise I2 at the database level.
 */
export async function publishDuty(c: pg.Client, id: string): Promise<void> {
  await c.query(
    `UPDATE shift_occurrences SET status = 'PUBLISHED', revision = revision + 1,
       published_revision = revision + 1, published_start_at = start_at,
       published_end_at = end_at, published_live = true, version = version + 1,
       updated_at = now()
     WHERE id = $1`,
    [id],
  );
  await snapshot(c, id, 'PUBLISHED');
  await c.query(PUBLICATION_SQL, ['OCCURRENCE', id]);
}

/**
 * The publication row and item backing a directly-set published revision (Batch 3.2: the
 * database refuses a published revision no publication item names). `$1` is the subject type
 * (`OCCURRENCE` | `SLOT`), `$2` its id; the publisher is the first user.
 */
export const PUBLICATION_SQL = `
  WITH subject AS (
    SELECT id, program_id, local_date, published_revision AS rev, status FROM shift_occurrences
    WHERE $1 = 'OCCURRENCE' AND id = $2::uuid
    UNION ALL
    SELECT id, program_id, local_date, published_revision, status FROM responsibility_slots
    WHERE $1 = 'SLOT' AND id = $2::uuid
  ), publication AS (
    INSERT INTO schedule_publications (id, kind, program_id, range_start, range_end, item_count,
      published_by_id)
    SELECT gen_random_uuid(), 'MANUAL', program_id, local_date, local_date, 1,
           (SELECT id FROM users ORDER BY created_at, id LIMIT 1)
    FROM subject RETURNING id
  )
  INSERT INTO schedule_publication_items (publication_id, subject_type, subject_id,
    subject_revision, program_id, change)
  SELECT p.id, $1::schedule_publication_subject, s.id, s.rev, s.program_id,
         (CASE WHEN s.status = 'CANCELLED' THEN 'CANCELLED' ELSE 'ADDED' END)::schedule_publication_change
  FROM subject s, publication p`;

/** PostgreSQL error code of a failure (or `null`). */
export function pgCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

/** Run `work` in a transaction on `c` and report the outcome (never throws). */
export async function attempt(
  c: pg.Client,
  work: (c: pg.Client) => Promise<void>,
  beforeCommit?: () => Promise<void>,
): Promise<{ ok: true } | { ok: false; code: string | null; message: string }> {
  try {
    await c.query('BEGIN');
    await work(c);
    if (beforeCommit) await beforeCommit();
    await c.query('COMMIT');
    return { ok: true };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    return { ok: false, code: pgCode(error), message: String(error) };
  }
}

/**
 * A barrier: resolves for everyone once `n` parties arrived, or after `timeoutMs` (a party
 * blocked on a row lock held by another must not stall that other's commit forever).
 */
export function barrier(n: number, timeoutMs = 200): () => Promise<void> {
  let arrived = 0;
  let release: () => void = () => undefined;
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= n) release();
    await Promise.race([all, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
  };
}

export const jitter = (max = 3) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.floor(Math.random() * max)));

/** Batch 3.1B: insert a draft responsibility slot in slot `h` of {@link DAY} (with revision). */
export async function insertSlot(
  c: pg.Client,
  programId: string,
  seriesKey: string,
  h: number,
  mode: 'SINGLE' | 'JOINT' = 'SINGLE',
  hours = 1,
): Promise<string> {
  const id = randomUUID();
  const s = slot(h);
  const end = slot(h + hours - 1);
  await c.query(
    `INSERT INTO responsibility_slots (id, program_id, series_key, local_date, local_start_time,
       local_end_time, start_at, end_at, holder_mode, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::slot_holder_mode, now())`,
    [id, programId, seriesKey, DAY, s.from, end.to, s.start, end.end, mode],
  );
  await c.query(
    `INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
       congregation_key, local_date, local_start_time, local_end_time, end_day_offset, start_at,
       end_at, dst_flags, work_location_id, holder_mode, status, change_reason)
     SELECT id, revision, program_id, series_key, congregation_key, local_date, local_start_time,
            local_end_time, end_day_offset, start_at, end_at, dst_flags, work_location_id,
            holder_mode, status, 'CREATED'
     FROM responsibility_slots WHERE id = $1`,
    [id],
  );
  return id;
}

/** Batch 3.1B: insert a draft holder duty for `k` in `slotId`, over the slot's interval. */
export async function insertSlotDuty(c: pg.Client, k: Keys, slotId: string): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
       slot_id, origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
     SELECT $1, $2, $3, $4, $5, s.id, 'ONE_OFF', s.local_date, s.local_start_time,
            s.local_end_time, s.start_at, s.end_at, now()
     FROM responsibility_slots s WHERE s.id = $6`,
    [id, k.assignment, k.person, k.program, k.position, slotId],
  );
  await c.query(
    `INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
       program_id, position_id, work_location_id, template_id, slot_id, succeeds_occurrence_id,
       origin, local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
       dst_flags, label, detached, status, self_prepared, change_reason)
     SELECT id, revision, assignment_id, person_id, program_id, position_id, work_location_id,
            template_id, slot_id, succeeds_occurrence_id, origin, local_date, local_start_time,
            local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached, status,
            self_prepared, 'CREATED'
     FROM shift_occurrences WHERE id = $1`,
    [id],
  );
  return id;
}
