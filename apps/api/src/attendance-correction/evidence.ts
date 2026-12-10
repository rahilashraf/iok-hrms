import { raiseException } from '../attendance/attendance-exceptions.js';
import { datesBetween } from '../attendance/policy-resolution.js';
import { AppException } from '../common/errors/app-exception.js';
import { localDate } from '../common/local-date.js';
import type { Prisma } from '../generated/prisma/client.js';
import { uuid7 } from '../scheduling/uuid7.js';

type Tx = Prisma.TransactionClient;

/**
 * Batch 4.6-min B: effective evidence and session reconstruction (BATCH-4.6MIN-B-DESIGN §2–§3,
 * §5.3, §12.4, §13.5, §14.3).
 *
 * A **root** is a physical clock or break event; its **chain** is the root plus the CORRECTION
 * and VOID events that supersede it in turn. The **effective value** of a root is the replay of
 * its chain (a CORRECTION pushes an instant, a VOID `LAST_CORRECTION` pops one, a VOID `EVENT`
 * voids it). Sessions reference roots and carry their effective instants. A CLOSED or UNRESOLVED
 * session whose evidence changes is never edited: it becomes VOID with its cause, and exactly one
 * RECONSTRUCTED replacement is inserted from the effective evidence (or none, when its CLOCK_IN is
 * voided). Every function here runs inside the caller's transaction, after the shared access
 * lock and the Person row lock (`FOR NO KEY UPDATE`), at READ COMMITTED. The database re-checks
 * every structural rule, at row level and at commit; the checks here come first so that a
 * refusal is a clean `409` with nothing written.
 */

export const PHYSICAL_TYPES = ['CLOCK_IN', 'CLOCK_OUT', 'BREAK_START', 'BREAK_END'] as const;
export type PhysicalType = (typeof PHYSICAL_TYPES)[number];

/** Decision B-15: a corrected instant stays within 24 hours of the original evidence. */
export const MAX_CORRECTION_MS = 24 * 60 * 60_000;

const iso = (d: Date) => d.toISOString();
export const dateOf = (d: Date) => d.toISOString().slice(0, 10);

/** A root's chain, replayed (ARCHITECTURE §3.2a as amended by B-17 / A25). */
export interface Chain {
  readonly rootId: string;
  readonly rootType: string;
  readonly personId: string;
  /** The root's own instant (corrections stay within 24 hours of it). */
  readonly originalAt: Date;
  readonly headId: string;
  readonly voided: boolean;
  /** The top of the replay stack (the effective instant). */
  readonly effectiveAt: Date;
  /** The replay stack: `[original, correction 1, …]` after reverts. */
  readonly stack: readonly Date[];
}

interface ChainRow {
  id: string;
  type: string;
  person_id: string;
  occurred_at: Date;
  corrected_occurred_at: Date | null;
  void_scope: string | null;
  n: number;
}

/** The chain an event belongs to (any event of it), replayed; null when the event is unknown. */
export async function loadChain(tx: Tx, eventId: string): Promise<Chain | null> {
  const rows = await tx.$queryRaw<ChainRow[]>`
    WITH RECURSIVE down(id, n) AS (
      SELECT attendance_event_root(${eventId}::uuid), 0
      UNION ALL
      SELECT e.id, d.n + 1 FROM attendance_events e JOIN down d ON e.supersedes_event_id = d.id
      WHERE e.type IN ('CORRECTION', 'VOID'))
    SELECT e.id, e.type::text AS type, e.person_id, e.occurred_at, e.corrected_occurred_at,
           e.void_scope::text AS void_scope, d.n
    FROM down d JOIN attendance_events e ON e.id = d.id
    ORDER BY d.n`;
  const root = rows[0];
  if (!root) return null;
  let stack: Date[] = [root.occurred_at];
  let voided = false;
  let head = root.id;
  for (const r of rows.slice(1)) {
    head = r.id;
    if (r.type === 'CORRECTION' && r.corrected_occurred_at) {
      voided = false;
      stack = [...stack, r.corrected_occurred_at];
    } else if (r.void_scope === 'EVENT') {
      voided = true;
    } else {
      stack = stack.slice(0, -1);
      voided = false;
    }
  }
  return {
    rootId: root.id,
    rootType: root.type,
    personId: root.person_id,
    originalAt: root.occurred_at,
    headId: head,
    voided,
    effectiveAt: stack[stack.length - 1] ?? root.occurred_at,
    stack,
  };
}

/** The effective value of several roots, read with the database's own replay function. */
export async function effectiveOf(
  tx: Tx,
  roots: readonly string[],
): Promise<Map<string, { voided: boolean; at: Date; headId: string }>> {
  const ids = [...new Set(roots)];
  if (ids.length === 0) return new Map();
  const rows = await tx.$queryRaw<
    { root: string; head_id: string; voided: boolean; effective_at: Date }[]
  >`
    SELECT r AS root, eff.head_id, eff.voided, eff.effective_at
    FROM unnest(${ids}::uuid[]) r, LATERAL attendance_event_effective(r) eff`;
  return new Map(
    rows.map((r) => [r.root, { voided: r.voided, at: r.effective_at, headId: r.head_id }]),
  );
}

/**
 * Decision B-8: the latest effective instant of the Person's live clock and break evidence, the
 * bound for forward-only manual entry. A corrected instant stays within 24 hours of its root
 * (B-15), so only roots recorded within 48 hours of the latest raw instant can hold the maximum,
 * unless every one of them is voided or moved back by more than a day; then all roots are read.
 */
export async function latestEffectiveInstant(tx: Tx, personId: string): Promise<Date | null> {
  const raw = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT max(occurred_at) AS at FROM attendance_events
    WHERE person_id = ${personId}::uuid AND type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[])`;
  const rawMax = raw[0]?.at ?? null;
  if (rawMax === null) return null;
  const from = new Date(rawMax.getTime() - 2 * MAX_CORRECTION_MS);
  const near = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT max(eff.effective_at) AS at
    FROM attendance_events e, LATERAL attendance_event_effective(e.id) eff
    WHERE e.person_id = ${personId}::uuid AND e.occurred_at >= ${from}::timestamptz
      AND e.type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[]) AND NOT eff.voided`;
  const nearMax = near[0]?.at ?? null;
  if (nearMax !== null && nearMax.getTime() >= rawMax.getTime() - MAX_CORRECTION_MS) return nearMax;
  const all = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT max(eff.effective_at) AS at
    FROM attendance_events e, LATERAL attendance_event_effective(e.id) eff
    WHERE e.person_id = ${personId}::uuid
      AND e.type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[]) AND NOT eff.voided`;
  return all[0]?.at ?? null;
}

export interface SessionRow {
  readonly id: string;
  readonly person_id: string;
  readonly status: 'OPEN' | 'CLOSED' | 'UNRESOLVED';
  readonly origin: string;
  readonly local_date: Date;
  readonly start_event_id: string;
  readonly end_event_id: string | null;
  readonly unresolved_event_id: string | null;
  readonly start_at: Date;
  readonly end_at: Date | null;
  readonly horizon_at: Date;
  readonly session_rules_revision_id: string;
  readonly max_session_minutes: number;
  readonly long_session_minutes: number | null;
  readonly policy_revision_ids: string[];
  readonly version: number;
}

export interface BreakRow {
  readonly id: string;
  readonly start_event_id: string;
  readonly end_event_id: string | null;
  readonly start_at: Date;
  readonly end_at: Date | null;
  readonly auto_closed: boolean;
}

const SESSION_COLUMNS = `id, person_id, status::text AS status, origin, local_date, start_event_id,
  end_event_id, unresolved_event_id, start_at, end_at, horizon_at, session_rules_revision_id,
  max_session_minutes, long_session_minutes, policy_revision_ids::text[] AS policy_revision_ids,
  version`;

/** The live session that references a root (start, end or a break's start or end), locked. */
export async function liveSessionOfRoot(tx: Tx, rootId: string): Promise<SessionRow | null> {
  const rows = await tx.$queryRawUnsafe<SessionRow[]>(
    `SELECT ${SESSION_COLUMNS} FROM timed_sessions t
     WHERE t.status <> 'VOID' AND (t.start_event_id = $1::uuid OR t.end_event_id = $1::uuid
       OR EXISTS (SELECT 1 FROM session_breaks b WHERE b.session_id = t.id
                    AND (b.start_event_id = $1::uuid OR b.end_event_id = $1::uuid)))
     ORDER BY t.id FOR UPDATE`,
    rootId,
  );
  return rows[0] ?? null;
}

export async function lockSession(tx: Tx, id: string): Promise<SessionRow | null> {
  const rows = await tx.$queryRawUnsafe<SessionRow[]>(
    `SELECT ${SESSION_COLUMNS} FROM timed_sessions WHERE id = $1::uuid FOR UPDATE`,
    id,
  );
  return rows[0] ?? null;
}

export async function breaksOf(tx: Tx, sessionId: string): Promise<BreakRow[]> {
  return tx.$queryRaw<BreakRow[]>`
    SELECT id, start_event_id, end_event_id, start_at, end_at, auto_closed
    FROM session_breaks WHERE session_id = ${sessionId}::uuid ORDER BY start_at, id`;
}

/** The instant of a session's UNRESOLVED marker (markers are never corrected, B-11). */
async function markerAt(tx: Tx, id: string): Promise<Date> {
  const rows = await tx.$queryRaw<{ occurred_at: Date }[]>`
    SELECT occurred_at FROM attendance_events WHERE id = ${id}::uuid`;
  const at = rows[0]?.occurred_at;
  if (!at) throw new Error('unresolved marker missing');
  return at;
}

/** A planned break of a replacement or recovered session. */
export interface PlannedBreak {
  readonly startEventId: string;
  readonly endEventId: string | null;
  readonly startAt: Date;
  readonly endAt: Date | null;
  readonly autoClosed: boolean;
}

/** A planned RECONSTRUCTED session (§3.2–§3.4). */
export interface Plan {
  readonly status: 'CLOSED' | 'UNRESOLVED';
  readonly localDate: string;
  readonly startEventId: string;
  readonly endEventId: string | null;
  readonly unresolvedEventId: string | null;
  readonly startAt: Date;
  readonly endAt: Date | null;
  readonly horizonAt: Date;
  readonly rulesRevisionId: string;
  readonly maxMinutes: number;
  readonly longMinutes: number | null;
  readonly policyRevisionIds: readonly string[];
  readonly breaks: readonly PlannedBreak[];
}

export const chronology = (detail: string) => new AppException('ATTENDANCE_CHRONOLOGY', { detail });

/**
 * Build the replacement of `s` from the effective evidence after the change (§3.2, §3.3), and
 * validate its shape. `after` gives the effective value of every root once the change is applied
 * (`voided` roots are dropped with their break, §2.4); `closeBreak` is the missing-punch
 * BREAK_END substitution (§3.6).
 */
export async function planReplacement(
  tx: Tx,
  s: SessionRow,
  breaks: readonly BreakRow[],
  after: ReadonlyMap<string, { voided: boolean; at: Date }>,
  tz: string,
  closeBreak?: { readonly breakId: string; readonly eventId: string; readonly at: Date },
): Promise<Plan> {
  const value = (root: string) => {
    const v = after.get(root);
    if (!v) throw new Error(`no effective value for ${root}`);
    return v;
  };
  const start = value(s.start_event_id);
  if (start.voided) throw new Error('a voided start has no replacement');
  if (localDate(start.at, tz) !== dateOf(s.local_date)) {
    throw new AppException('ATTENDANCE_DATE_CHANGE', {
      detail: 'A correction cannot move a session’s start to another date.',
    });
  }
  const maxMs = s.max_session_minutes * 60_000;
  let endAt: Date | null = null;
  let horizonAt: Date;
  if (s.status === 'CLOSED') {
    if (!s.end_event_id) throw new Error('a CLOSED session has an end');
    const end = value(s.end_event_id);
    if (end.voided) throw new Error('a session end is never voided (B-3)');
    endAt = end.at;
    if (endAt.getTime() <= start.at.getTime()) {
      throw chronology('The session would end at or before its start.');
    }
    if (endAt.getTime() - start.at.getTime() > maxMs) {
      throw new AppException('SESSION_MAX_EXCEEDED', {
        detail: 'The session would be longer than its maximum length.',
      });
    }
    horizonAt = new Date(start.at.getTime() + maxMs);
  } else {
    if (!s.unresolved_event_id) throw new Error('an UNRESOLVED session has a marker');
    const marker = await markerAt(tx, s.unresolved_event_id);
    // The capture rule (4.3-Q7) from the effective start (review N5).
    horizonAt = new Date(Math.min(marker.getTime(), start.at.getTime() + maxMs));
    if (marker.getTime() < start.at.getTime() || horizonAt.getTime() <= start.at.getTime()) {
      throw chronology('The session would start after it became unresolved.');
    }
  }
  const cover = endAt ?? horizonAt;
  const planned: PlannedBreak[] = [];
  for (const b of breaks) {
    const bs = value(b.start_event_id);
    if (bs.voided) continue; // a voided break start drops its pair (§2.4)
    let endEventId = b.end_event_id;
    let bEnd: Date | null = null;
    let autoClosed = b.auto_closed;
    if (closeBreak && closeBreak.breakId === b.id) {
      endEventId = closeBreak.eventId;
      bEnd = closeBreak.at;
      autoClosed = false;
    } else if (b.auto_closed) {
      bEnd = endAt; // the auto-closing CLOCK_OUT is the session's own end
    } else if (b.end_event_id !== null) {
      const be = value(b.end_event_id);
      if (be.voided) throw chronology('A break would have no end.');
      bEnd = be.at;
    }
    planned.push({
      startEventId: b.start_event_id,
      endEventId,
      startAt: bs.at,
      endAt: bEnd,
      autoClosed,
    });
  }
  planned.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  let previousEnd: Date | null = start.at;
  for (const [i, b] of planned.entries()) {
    if (b.startAt.getTime() < start.at.getTime() || b.startAt.getTime() >= horizonAt.getTime()) {
      throw chronology('A break would fall outside its session.');
    }
    if (b.endAt === null) {
      if (s.status !== 'UNRESOLVED' || i !== planned.length - 1) {
        throw chronology('A break would have no end.');
      }
    } else if (b.endAt.getTime() < b.startAt.getTime() || b.endAt.getTime() > cover.getTime()) {
      throw chronology('A break would end before it starts or after its session.');
    }
    if (previousEnd === null || b.startAt.getTime() < previousEnd.getTime()) {
      throw chronology('Breaks would overlap.');
    }
    previousEnd = b.endAt;
  }
  return {
    status: s.status === 'CLOSED' ? 'CLOSED' : 'UNRESOLVED',
    localDate: dateOf(s.local_date),
    startEventId: s.start_event_id,
    endEventId: s.end_event_id,
    unresolvedEventId: s.status === 'UNRESOLVED' ? s.unresolved_event_id : null,
    startAt: start.at,
    endAt,
    horizonAt,
    rulesRevisionId: s.session_rules_revision_id,
    maxMinutes: s.max_session_minutes,
    longMinutes: s.long_session_minutes,
    policyRevisionIds: s.policy_revision_ids,
    breaks: planned,
  };
}

/** The roots a plan is built from (they are not "other evidence" inside it). */
export function planRoots(p: Plan): string[] {
  const ids = [p.startEventId];
  if (p.endEventId) ids.push(p.endEventId);
  for (const b of p.breaks) {
    ids.push(b.startEventId);
    if (b.endEventId) ids.push(b.endEventId);
  }
  return ids;
}

/**
 * §3.3: the planned interval overlaps no other live session of the Person (AI3,
 * `409 ATTENDANCE_OVERLAP`) and absorbs no other live clock or break evidence, including orphans
 * (`409 ATTENDANCE_CHRONOLOGY`). `exclude` names sessions the change voids; `ignore` names roots
 * the change voids (a break pair). Refusals carry only the code, never the other evidence.
 */
export async function assertFits(
  tx: Tx,
  personId: string,
  p: Plan,
  exclude: readonly string[],
  ignore: readonly string[],
): Promise<void> {
  const cover = p.endAt ?? p.horizonAt;
  const overlap = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM timed_sessions
    WHERE person_id = ${personId}::uuid AND status <> 'VOID'
      AND NOT (id = ANY(${[...exclude]}::uuid[]))
      AND tstzrange(start_at, coalesce(end_at, horizon_at), '[)')
          && tstzrange(${p.startAt}::timestamptz, ${cover}::timestamptz, '[)')
    LIMIT 1`;
  if (overlap.length > 0) {
    throw new AppException('ATTENDANCE_OVERLAP', {
      detail: 'The result would overlap other attendance of this Person.',
    });
  }
  const members = [...planRoots(p), ...ignore];
  const lo = new Date(p.startAt.getTime() - MAX_CORRECTION_MS);
  const hi = new Date(cover.getTime() + MAX_CORRECTION_MS);
  const absorbed = await tx.$queryRaw<{ id: string }[]>`
    SELECT x.id FROM attendance_events x, LATERAL attendance_event_effective(x.id) eff
    WHERE x.person_id = ${personId}::uuid AND x.supersedes_event_id IS NULL
      AND x.type = ANY(${[...PHYSICAL_TYPES]}::attendance_event_type[])
      AND x.occurred_at BETWEEN ${lo}::timestamptz AND ${hi}::timestamptz
      AND NOT (x.id = ANY(${members}::uuid[]))
      AND NOT eff.voided
      AND eff.effective_at BETWEEN ${p.startAt}::timestamptz AND ${cover}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM timed_sessions t
        WHERE t.status <> 'VOID' AND NOT (t.id = ANY(${[...exclude]}::uuid[]))
          AND ((t.end_event_id = x.id AND t.end_at = ${p.startAt}::timestamptz)
            OR (t.start_event_id = x.id AND t.start_at = ${cover}::timestamptz)))
    LIMIT 1`;
  if (absorbed.length > 0) {
    throw chronology('The result would include other recorded attendance of this Person.');
  }
}

/** Every local date from a session's start to its end (or horizon). */
export function sessionDates(
  s: { readonly localDate: string; readonly endAt: Date | null; readonly horizonAt: Date },
  tz: string,
): string[] {
  return [...datesBetween(s.localDate, localDate(s.endAt ?? s.horizonAt, tz))];
}

export function rowDates(s: SessionRow, tz: string): string[] {
  return sessionDates(
    { localDate: dateOf(s.local_date), endAt: s.end_at, horizonAt: s.horizon_at },
    tz,
  );
}

/**
 * Mark this transaction as the reconstruction (§3): the guards accept only this transaction's
 * own id as the flag value (review R6), so it can be neither inherited nor forged.
 */
export async function enterReconstruction(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT set_config('iok.attendance_reconstruction', pg_current_xact_id()::text, true)`;
}

export interface ChainEventInput {
  readonly personId: string;
  readonly supersedesId: string;
  readonly type: 'CORRECTION' | 'VOID';
  readonly correctedAt?: Date;
  readonly voidScope?: 'EVENT' | 'LAST_CORRECTION';
  readonly actorUserId: string;
  readonly reason: string;
  readonly now: Date;
}

/**
 * Append a CORRECTION or VOID (MANUAL, the actor and reason). The database stamps
 * `occurred_at = received_at` and `local_date` from its own clock after the Person lock (K-T);
 * the values sent here are placeholders. Returns the id and the recording instant and date.
 */
export async function appendChainEvent(
  tx: Tx,
  input: ChainEventInput,
): Promise<{ id: string; recordedAt: Date; recordedDate: string }> {
  const id = uuid7(input.now.getTime());
  const rows = await tx.$queryRaw<{ occurred_at: Date; local_date: Date }[]>`
    INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date,
      actor_user_id, reason, supersedes_event_id, corrected_occurred_at, void_scope)
    VALUES (${id}::uuid, ${input.personId}::uuid, ${input.type}::attendance_event_type, 'MANUAL',
            ${input.now}::timestamptz, ${input.now}::timestamptz, ${dateOf(input.now)}::date,
            ${input.actorUserId}::uuid, ${input.reason}, ${input.supersedesId}::uuid,
            ${input.correctedAt ?? null}::timestamptz,
            ${input.voidScope ?? null}::attendance_void_scope)
    RETURNING occurred_at, local_date`;
  const row = rows[0];
  if (!row) throw new Error('chain event not recorded');
  return { id, recordedAt: row.occurred_at, recordedDate: dateOf(row.local_date) };
}

/** `S` → VOID with its cause (AI24). Nothing else in the row changes. */
export async function voidSession(
  tx: Tx,
  sessionId: string,
  reason: 'EVIDENCE_CORRECTED' | 'EVIDENCE_VOIDED',
  causeEventId: string,
  now: Date,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE timed_sessions SET status = 'VOID', void_reason = ${reason},
           voided_by_event_id = ${causeEventId}::uuid, voided_at = ${now}::timestamptz,
           version = version + 1, updated_at = ${now}::timestamptz
    WHERE id = ${sessionId}::uuid`;
}

/** Insert a RECONSTRUCTED session and its breaks (AI23, AI25, AI26). Returns the ids. */
export async function insertReconstructed(
  tx: Tx,
  personId: string,
  p: Plan,
  replaces: string | null,
  now: Date,
): Promise<{ sessionId: string; breakIds: string[] }> {
  const sessionId = uuid7(now.getTime());
  await tx.$executeRaw`
    INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, status, end_at,
      end_event_id, unresolved_event_id, horizon_at, session_rules_revision_id, max_session_minutes,
      long_session_minutes, policy_revision_ids, origin, replaces_session_id, created_at, updated_at)
    VALUES (${sessionId}::uuid, ${personId}::uuid, ${p.localDate}::date, ${p.startEventId}::uuid,
            ${p.startAt}::timestamptz, ${p.status}::timed_session_status, ${p.endAt}::timestamptz,
            ${p.endEventId}::uuid, ${p.unresolvedEventId}::uuid, ${p.horizonAt}::timestamptz,
            ${p.rulesRevisionId}::uuid, ${p.maxMinutes}, ${p.longMinutes},
            ${[...p.policyRevisionIds]}::uuid[], 'RECONSTRUCTED', ${replaces}::uuid,
            ${now}::timestamptz, ${now}::timestamptz)`;
  const breakIds: string[] = [];
  for (const b of p.breaks) {
    const id = uuid7(now.getTime());
    await tx.$executeRaw`
      INSERT INTO session_breaks (id, session_id, person_id, start_event_id, start_at, end_event_id,
        end_at, auto_closed, created_at, updated_at)
      VALUES (${id}::uuid, ${sessionId}::uuid, ${personId}::uuid, ${b.startEventId}::uuid,
              ${b.startAt}::timestamptz, ${b.endEventId}::uuid, ${b.endAt}::timestamptz,
              ${b.autoClosed}, ${now}::timestamptz, ${now}::timestamptz)`;
    breakIds.push(id);
  }
  return { sessionId, breakIds };
}

/**
 * §5.3 / AI27: supersede the OPEN capture-state exceptions of a session voided by this
 * transaction (MISSING_CLOCK_OUT, BREAK_END_MISSING, LONG_SESSION). Security and capture-fact
 * exceptions are never touched; RESOLVED and DISMISSED rows stay as history. Returns the ids.
 */
export async function supersedeSessionExceptions(
  tx: Tx,
  sessionId: string,
  reason: 'EVIDENCE_CORRECTED' | 'EVIDENCE_VOIDED',
  now: Date,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE attendance_exceptions x
    SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz, superseded_reason = ${reason},
        version = x.version + 1, updated_at = ${now}::timestamptz
    WHERE x.status = 'OPEN' AND x.type IN ('MISSING_CLOCK_OUT', 'BREAK_END_MISSING', 'LONG_SESSION')
      AND (x.session_id = ${sessionId}::uuid
           OR x.break_id IN (SELECT b.id FROM session_breaks b WHERE b.session_id = ${sessionId}::uuid))
    RETURNING x.id`;
  return rows.map((r) => r.id).sort();
}

/** Supersede the OPEN MISSING_CLOCK_IN of a clock-out (voided, moved to another date, or paired). */
export async function supersedeMissingClockIn(
  tx: Tx,
  eventId: string,
  reason: 'EVIDENCE_CORRECTED' | 'EVIDENCE_VOIDED',
  now: Date,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE attendance_exceptions x
    SET status = 'SUPERSEDED', superseded_at = ${now}::timestamptz, superseded_reason = ${reason},
        version = x.version + 1, updated_at = ${now}::timestamptz
    WHERE x.status = 'OPEN' AND x.type = 'MISSING_CLOCK_IN' AND x.event_id = ${eventId}::uuid
    RETURNING x.id`;
  return rows.map((r) => r.id);
}

/** The id of a newly raised exception, found by its dedupe key. */
async function raisedId(tx: Tx, dedupe: string): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM attendance_exceptions
    WHERE dedupe_key = ${dedupe} AND status IN ('OPEN', 'RESOLVED', 'DISMISSED')`;
  const id = rows[0]?.id;
  if (!id) throw new Error('exception not raised');
  return id;
}

/**
 * AI31 / B-7 / B-21 / D-17: raise again, on the reconstructed session, every capture condition
 * that still holds — MISSING_CLOCK_OUT (UNRESOLVED), LONG_SESSION (over its threshold) and
 * BREAK_END_MISSING (each break without its own end) — under new keys, so an earlier review
 * decision about different evidence never suppresses it. Returns the raised ids.
 */
export async function raiseReplacementExceptions(
  tx: Tx,
  personId: string,
  p: Plan,
  ids: { readonly sessionId: string; readonly breakIds: readonly string[] },
  cause: string,
  now: Date,
): Promise<string[]> {
  const raised: string[] = [];
  const raise = async (input: Parameters<typeof raiseException>[1]) => {
    if (!(await raiseException(tx, input))) throw new Error('re-raised exception collided');
    raised.push(await raisedId(tx, input.dedupe));
  };
  if (p.status === 'UNRESOLVED' && p.unresolvedEventId) {
    await raise({
      personId,
      type: 'MISSING_CLOCK_OUT',
      localDate: p.localDate,
      sessionId: ids.sessionId,
      eventId: p.unresolvedEventId,
      dedupe: `MISSING_CLOCK_OUT:${ids.sessionId}:${iso(p.horizonAt)}`,
      details: { cause },
      now,
    });
  }
  if (p.status === 'CLOSED' && p.endAt && p.longMinutes !== null) {
    const minutes = Math.floor((p.endAt.getTime() - p.startAt.getTime()) / 60_000);
    if (minutes > p.longMinutes) {
      await raise({
        personId,
        type: 'LONG_SESSION',
        localDate: p.localDate,
        sessionId: ids.sessionId,
        ...(p.endEventId ? { eventId: p.endEventId } : {}),
        dedupe: `LONG_SESSION:${ids.sessionId}`,
        details: { durationMinutes: minutes, thresholdMinutes: p.longMinutes, cause },
        now,
      });
    }
  }
  for (const [i, b] of p.breaks.entries()) {
    const breakId = ids.breakIds[i];
    if (!breakId || !(b.autoClosed || b.endAt === null)) continue;
    const eventId = b.autoClosed ? p.endEventId : p.unresolvedEventId;
    await raise({
      personId,
      type: 'BREAK_END_MISSING',
      localDate: p.localDate,
      sessionId: ids.sessionId,
      breakId,
      ...(eventId ? { eventId } : {}),
      dedupe: `BREAK_END_MISSING:${breakId}`,
      details: { cause },
      now,
    });
  }
  return raised;
}

/**
 * Raise MISSING_CLOCK_IN for a clock-out that is an orphan after this transaction, on the date of
 * its effective instant. `keyHead` makes the identity new whenever the evidence changed (B-21,
 * D-18 ii: `MISSING_CLOCK_IN:<root>:<head>`).
 */
export async function raiseMissingClockIn(
  tx: Tx,
  personId: string,
  rootId: string,
  keyHead: string,
  effectiveAt: Date,
  tz: string,
  cause: string,
  now: Date,
): Promise<string> {
  const dedupe = `MISSING_CLOCK_IN:${rootId}:${keyHead}`;
  if (
    !(await raiseException(tx, {
      personId,
      type: 'MISSING_CLOCK_IN',
      localDate: localDate(effectiveAt, tz),
      eventId: rootId,
      dedupe,
      details: { cause },
      now,
    }))
  ) {
    throw new Error('MISSING_CLOCK_IN collided');
  }
  return raisedId(tx, dedupe);
}
