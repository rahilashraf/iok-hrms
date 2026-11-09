import type { ScheduleImpact } from '@iok/contracts';
import { AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import { scheduleAccess, scheduleVisibleSql } from './scheduling-access.js';

type Tx = Prisma.TransactionClient;

/**
 * A Phase 2 assignment change that may affect schedules (Phase 3, Batch 3.1A; approved choice
 * P3, invariant I6, ARCHITECTURE §9):
 * - `END`: the assignment (or its engagement) ends on `date`; duties after it are stranded;
 * - `START_LATER`: the assignment now starts on `date`; duties before it are stranded;
 * - `CANCEL`: the assignment is cancelled; every live duty is stranded;
 * - `TRANSFER`: the assignment moves to another program; a duty's program is frozen at
 *   creation (S17), so every live duty is stranded. (Batch 3.2 adds history-aware transfers.)
 * Draft and active templates count too: their dates must stay within the assignment.
 */
export interface ScheduleChange {
  readonly assignmentId: string;
  readonly change: ScheduleImpact['change'];
  readonly date?: string;
}

/**
 * Counts what the changes would strand (refusal only: Batch 3.1A never resolves anything;
 * the resolutions are Batch 3.2, C2). Call it with the assignment rows already locked
 * `FOR UPDATE` (every Phase 2 path does), so no duty can be added concurrently: a schedule
 * write needs the same rows. With no schedules it finds nothing and changes nothing.
 */
export async function scheduleImpact(
  tx: Tx,
  changes: readonly ScheduleChange[],
): Promise<ScheduleImpact | null> {
  let occurrences = 0;
  let templates = 0;
  let earliest: string | null = null;
  let kind: ScheduleImpact['change'] | null = null;
  for (const c of changes) {
    const duty =
      c.change === 'END'
        ? Prisma.sql`o.local_date > ${c.date}::date`
        : c.change === 'START_LATER'
          ? Prisma.sql`o.local_date < ${c.date}::date`
          : Prisma.sql`TRUE`;
    const template =
      c.change === 'END'
        ? Prisma.sql`(t.end_date IS NULL OR t.end_date > ${c.date}::date)`
        : c.change === 'START_LATER'
          ? Prisma.sql`t.start_date < ${c.date}::date`
          : Prisma.sql`TRUE`;
    const rows = await tx.$queryRaw<{ duties: bigint; first: Date | null; templates: bigint }[]>`
      SELECT (SELECT count(*) FROM shift_occurrences o
              WHERE o.assignment_id = ${c.assignmentId}::uuid
                AND (o.status <> 'CANCELLED' OR o.published_live) AND ${duty}) AS duties,
             (SELECT min(o.local_date) FROM shift_occurrences o
              WHERE o.assignment_id = ${c.assignmentId}::uuid
                AND (o.status <> 'CANCELLED' OR o.published_live) AND ${duty}) AS first,
             (SELECT count(*) FROM schedule_templates t
              WHERE t.assignment_id = ${c.assignmentId}::uuid
                AND t.status IN ('DRAFT', 'ACTIVE') AND ${template}) AS templates`;
    const r = rows[0];
    const d = Number(r?.duties ?? 0n);
    const t = Number(r?.templates ?? 0n);
    if (d + t === 0) continue;
    kind ??= c.change;
    occurrences += d;
    templates += t;
    const first = r?.first ? fromDbDate(r.first) : null;
    if (first !== null && (earliest === null || first < earliest)) earliest = first;
  }
  if (kind === null) return null;
  return { change: kind, occurrences, templates, earliestDate: earliest };
}

/** Who is asking: the impact summary is schedule data, shown only to schedule readers. */
export interface ScheduleImpactViewer {
  readonly auth: AuthContext;
  readonly grants: readonly EffectiveGrant[];
  readonly today: string;
}

/**
 * Refuses (409 SCHEDULE_IMPACT) when the changes would strand schedules. Owner decision I1
 * (2026-11-09): the counts and earliest date are schedule-derived, so they are included only
 * when the caller's `schedules.read` covers EVERY affected assignment (the same predicate as
 * schedule reads, age protection included). Anyone else gets the refusal without details.
 */
export async function assertNoScheduleImpact(
  tx: Tx,
  changes: readonly ScheduleChange[],
  viewer: ScheduleImpactViewer,
): Promise<void> {
  const impact = await scheduleImpact(tx, changes);
  if (!impact) return;
  const ids = [...new Set(changes.map((c) => c.assignmentId))];
  const acc = await scheduleAccess(tx, viewer.auth, viewer.grants);
  const visible = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM assignments a
    WHERE a.id = ANY(${ids}::uuid[]) AND ${scheduleVisibleSql(acc, 'a', viewer.today)}`;
  const detailed = Number(visible[0]?.n ?? 0n) === ids.length;
  if (!detailed) {
    throw new AccessRefusal(
      'SCHEDULE_IMPACT',
      'This change would affect scheduled duties or schedule templates. Ask a schedule manager to end or cancel them first.',
    );
  }
  const parts = [
    ...(impact.occurrences > 0 ? [`${impact.occurrences} scheduled duty(ies)`] : []),
    ...(impact.templates > 0 ? [`${impact.templates} schedule template(s)`] : []),
  ];
  throw new AccessRefusal(
    'SCHEDULE_IMPACT',
    `This change would leave ${parts.join(' and ')} outside the assignment${
      impact.earliestDate ? ` (from ${impact.earliestDate})` : ''
    }. End or cancel those templates and duties first.`,
    undefined,
    { schedule: { scheduleImpact: impact } },
  );
}
