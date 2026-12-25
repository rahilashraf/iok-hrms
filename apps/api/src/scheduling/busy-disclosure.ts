import type { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type ScheduleAccess, scheduleVisibleSql } from './scheduling-access.js';

type Reader = Prisma.TransactionClient | PrismaService;

/**
 * Read audit of cross-program BUSY disclosures (Phase 3 D-5; P33-14 pre-production item 2).
 *
 * A scheduling response can tell its caller that a Person is busy at a time without saying
 * where: a `BUSY` overlap side (S29, O3), a coverage conflict interval (I7, "busy times
 * only"), or a move preview's `OVERLAP_*` held reason on a moved duty (D-2). When such a response carries at least one busy interval taken from a duty or
 * coverage the caller cannot read (`schedules.read` over its assignment with its frozen
 * program, and age protection), ONE audit event is written for the request:
 * `schedule.busy.disclosed`, with identifiers and counts only — never times, names, labels,
 * locations or the hidden records' ids or programs.
 *
 * Not a disclosure (no event): counts and dates of the changed assignment's OWN duties, and of
 * the coverage it provides, in assignment-change responses (BATCH-3.8D-REVIEWS F9; the Owner's
 * D-5 scope decision of 2026-12-25).
 *
 * **Fail closed** (the precedent of `workforce.person.protected_viewed`): the event is written
 * before the response is released, in the request's transaction where there is one; if it
 * cannot be written, the request fails and nothing is returned (or committed).
 */
export const BUSY_DISCLOSED_ACTION = 'schedule.busy.disclosed';

/** Which response disclosed the busy time. */
export type BusyDisclosureView =
  | 'overlaps'
  | 'overlap_revoke'
  | 'coverage_candidates'
  | 'coverage_request'
  | 'coverage_assignment'
  /** `GET /schedules/assignments/:id/move-future-duties/preview`: OVERLAP_* held reasons. */
  | 'move_preview';

/** Person ids listed in one event; more are counted in `personIdsOmitted` (bounded details). */
export const BUSY_DISCLOSURE_MAX_PERSON_IDS = 25;

/** Accumulates, per Person, the busy intervals a response discloses from hidden records. */
export class BusyTally {
  private readonly byPerson = new Map<string, number>();

  add(personId: string, hiddenIntervals: number): void {
    if (hiddenIntervals <= 0) return;
    this.byPerson.set(personId, (this.byPerson.get(personId) ?? 0) + hiddenIntervals);
  }

  get empty(): boolean {
    return this.byPerson.size === 0;
  }

  get persons(): string[] {
    return [...this.byPerson.keys()].sort();
  }

  get intervals(): number {
    let n = 0;
    for (const v of this.byPerson.values()) n += v;
    return n;
  }
}

/** A commitment returned as a busy interval: a duty or a coverage (internal ids). */
export interface BusyCommitment {
  readonly kind: 'OCCURRENCE' | 'COVERAGE';
  readonly id: string;
}

/**
 * The commitments in `items` the caller cannot read: a duty through its assignment and frozen
 * program; a coverage through the substitute assignment and the coverage's program. Anything
 * not found is treated as hidden (fail towards auditing).
 */
export async function hiddenCommitments(
  reader: Reader,
  acc: ScheduleAccess,
  today: string,
  items: readonly BusyCommitment[],
): Promise<Set<string>> {
  const occ = [...new Set(items.filter((i) => i.kind === 'OCCURRENCE').map((i) => i.id))];
  const cov = [...new Set(items.filter((i) => i.kind === 'COVERAGE').map((i) => i.id))];
  if (occ.length === 0 && cov.length === 0) return new Set();
  const rows = await reader.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM shift_occurrences o JOIN assignments a ON a.id = o.assignment_id
    WHERE o.id = ANY(${occ}::uuid[])
      AND ${scheduleVisibleSql(acc, 'a', today, 'o.program_id')} IS TRUE
    UNION ALL
    SELECT c.id FROM coverage_assignments c JOIN assignments a ON a.id = c.substitute_assignment_id
    WHERE c.id = ANY(${cov}::uuid[])
      AND ${scheduleVisibleSql(acc, 'a', today, 'c.program_id')} IS TRUE`;
  const visible = new Set(rows.map((r) => r.id));
  return new Set([...occ, ...cov].filter((id) => !visible.has(id)));
}

/** Builds the event (exported for unit tests). Identifiers and counts only. */
export function busyDisclosureEvent(
  auth: AuthContext,
  view: BusyDisclosureView,
  tally: BusyTally,
  context: Readonly<Record<string, string>> = {},
) {
  const persons = tally.persons;
  const listed = persons.slice(0, BUSY_DISCLOSURE_MAX_PERSON_IDS);
  return {
    action: BUSY_DISCLOSED_ACTION,
    outcome: 'SUCCESS' as const,
    actor: { type: 'USER' as const, userId: auth.user.id },
    ...(persons.length === 1 && listed[0] ? { subject: { type: 'person', id: listed[0] } } : {}),
    details: {
      view,
      ...context,
      persons: persons.length,
      busyIntervals: tally.intervals,
      personIds: listed,
      personIdsOmitted: persons.length - listed.length,
    },
  };
}

/** Writes the one event of a request, if it disclosed anything (fail closed: errors propagate). */
export async function recordBusyDisclosure(
  audit: AuditService,
  auth: AuthContext,
  view: BusyDisclosureView,
  tally: BusyTally,
  context: Readonly<Record<string, string>> = {},
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (tally.empty) return;
  await audit.record(busyDisclosureEvent(auth, view, tally, context), tx);
}
